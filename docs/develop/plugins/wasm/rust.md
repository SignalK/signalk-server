---
title: Rust Plugins
---

# Creating Rust Plugins

Rust is excellent for WASM plugins due to its zero-cost abstractions, memory safety, and mature WASM tooling. Signal K Rust plugins use **buffer-based FFI** for string passing, which differs from AssemblyScript's automatic string handling.

## Rust vs AssemblyScript: Key Differences

| Aspect            | AssemblyScript          | Rust                            |
| ----------------- | ----------------------- | ------------------------------- |
| String passing    | Automatic via AS loader | Manual buffer-based FFI         |
| Memory management | AS runtime handles      | `allocate`/`deallocate` exports |
| Binary size       | 3-10 KB                 | 50-200 KB                       |
| Target            | `wasm32` (AS compiler)  | `wasm32-wasip1`                 |

## Step 1: Project Structure

Create a new Rust library project:

```bash
cargo new --lib example-anchor-watch-rust
cd example-anchor-watch-rust
```

## Step 2: Configure Cargo.toml

```toml
[package]
name = "my_rust_plugin"
version = "0.1.0"
edition = "2021"        # the code below does not compile with edition 2024 as is

[lib]
crate-type = ["cdylib"]

[dependencies]
serde = { version = "1.0", features = ["derive"] }
serde_json = "1.0"

[profile.release]
opt-level = "z"     # Optimize for size
lto = true          # Link-time optimization
strip = true        # Strip symbols
```

> **Edition 2024**: the code in Step 3 is written for edition 2021. Edition 2024 rejects it with `extern blocks must be unsafe` and `unsafe attribute used without unsafe`. To use 2024, write `unsafe extern "C" {` for the import block and `#[unsafe(no_mangle)]` instead of `#[no_mangle]`; both forms also compile with 2021 on Rust 1.82 or newer.

## Step 3: Implement Plugin (src/lib.rs)

```rust
use std::cell::RefCell;
use serde::{Deserialize, Serialize};

// =============================================================================
// FFI Imports - These MUST match what the Signal K runtime provides in "env"
// =============================================================================

#[link(wasm_import_module = "env")]
extern "C" {
    fn sk_debug(ptr: *const u8, len: usize);
    fn sk_set_status(ptr: *const u8, len: usize);
    fn sk_set_error(ptr: *const u8, len: usize);
    fn sk_handle_message(ptr: *const u8, len: usize);
    fn sk_register_put_handler(
        context_ptr: *const u8, context_len: usize,
        path_ptr: *const u8, path_len: usize
    ) -> i32;
}

// =============================================================================
// Helper wrappers for FFI functions
// =============================================================================

fn debug(msg: &str) {
    unsafe { sk_debug(msg.as_ptr(), msg.len()); }
}

fn set_status(msg: &str) {
    unsafe { sk_set_status(msg.as_ptr(), msg.len()); }
}

fn set_error(msg: &str) {
    unsafe { sk_set_error(msg.as_ptr(), msg.len()); }
}

fn handle_message(msg: &str) {
    unsafe { sk_handle_message(msg.as_ptr(), msg.len()); }
}

fn register_put_handler(context: &str, path: &str) -> i32 {
    unsafe {
        sk_register_put_handler(
            context.as_ptr(), context.len(),
            path.as_ptr(), path.len()
        )
    }
}

// =============================================================================
// Memory Allocation - REQUIRED for buffer-based string passing
// =============================================================================

/// Allocate memory for string passing from host
#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    let mut buf = Vec::with_capacity(size);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Deallocate memory
#[no_mangle]
pub extern "C" fn deallocate(ptr: *mut u8, size: usize) {
    unsafe {
        let _ = Vec::from_raw_parts(ptr, 0, size);
    }
}

// =============================================================================
// Plugin State
// =============================================================================

thread_local! {
    static STATE: RefCell<PluginState> = RefCell::new(PluginState::default());
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PluginConfig {
    #[serde(default)]
    max_radius: f64,
}

#[derive(Debug, Default)]
struct PluginState {
    config: PluginConfig,
    is_running: bool,
}

// =============================================================================
// Plugin Exports - Core plugin interface
// =============================================================================

static PLUGIN_ID: &str = "my-rust-plugin";
static PLUGIN_NAME: &str = "My Rust Plugin";
static PLUGIN_SCHEMA: &str = r#"{
    "type": "object",
    "properties": {
        "maxRadius": {
            "type": "number",
            "title": "Max Radius",
            "default": 50
        }
    }
}"#;

/// Return the plugin ID (buffer-based)
#[no_mangle]
pub extern "C" fn plugin_id(out_ptr: *mut u8, out_max_len: usize) -> i32 {
    write_string(PLUGIN_ID, out_ptr, out_max_len)
}

/// Return the plugin name (buffer-based)
#[no_mangle]
pub extern "C" fn plugin_name(out_ptr: *mut u8, out_max_len: usize) -> i32 {
    write_string(PLUGIN_NAME, out_ptr, out_max_len)
}

/// Return the plugin JSON schema (buffer-based)
#[no_mangle]
pub extern "C" fn plugin_schema(out_ptr: *mut u8, out_max_len: usize) -> i32 {
    write_string(PLUGIN_SCHEMA, out_ptr, out_max_len)
}

/// Start the plugin with configuration
#[no_mangle]
pub extern "C" fn plugin_start(config_ptr: *const u8, config_len: usize) -> i32 {
    // Read config from buffer
    let config_json = unsafe {
        let slice = std::slice::from_raw_parts(config_ptr, config_len);
        String::from_utf8_lossy(slice).to_string()
    };

    // Parse configuration
    let parsed_config: PluginConfig = match serde_json::from_str(&config_json) {
        Ok(c) => c,
        Err(e) => {
            set_error(&format!("Failed to parse config: {}", e));
            return 1;
        }
    };

    // Update state
    STATE.with(|state| {
        let mut s = state.borrow_mut();
        s.config = parsed_config;
        s.is_running = true;
    });

    debug("Plugin started successfully");
    set_status("Running");

    0 // Success
}

/// Stop the plugin
#[no_mangle]
pub extern "C" fn plugin_stop() -> i32 {
    STATE.with(|state| {
        state.borrow_mut().is_running = false;
    });

    debug("Plugin stopped");
    set_status("Stopped");

    0 // Success
}

// =============================================================================
// Helper Functions
// =============================================================================

/// Write string to output buffer and return bytes written, or the negated
/// size needed when it does not fit (see Output Buffers below)
fn write_string(s: &str, ptr: *mut u8, max_len: usize) -> i32 {
    let bytes = s.as_bytes();
    if bytes.len() > max_len {
        return -(bytes.len() as i32);
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    bytes.len() as i32
}
```

## Step 4: Create package.json

```json
{
  "name": "my-rust-wasm-plugin",
  "version": "0.1.0",
  "description": "My Rust WASM plugin for Signal K",
  "keywords": ["signalk-node-server-plugin", "signalk-wasm-plugin"],
  "wasmManifest": "plugin.wasm",
  "wasmCapabilities": {
    "network": false,
    "storage": "vfs-only",
    "dataRead": true,
    "dataWrite": true,
    "putHandlers": true
  },
  "author": "Your Name",
  "license": "Apache-2.0"
}
```

> **Note**: The package name can be anything - there's no requirement for `@signalk/` scope. The `wasmManifest` field is what identifies this as a WASM plugin. [What Makes a WASM Plugin?](README.md#what-makes-a-wasm-plugin) explains the fields and keywords, and [example-anchor-watch-rust](https://github.com/SignalK/signalk-server/blob/master/examples/wasm-plugins/example-anchor-watch-rust/package.json) has a complete manifest.

## Step 5: Build

```bash
# Build with WASI Preview 1 target (required for Signal K)
cargo build --release --target wasm32-wasip1

# Copy to plugin.wasm, next to package.json
cp target/wasm32-wasip1/release/my_rust_plugin.wasm plugin.wasm
```

Cargo names the file after the `name` in `Cargo.toml`, with `-` turned into `_`. `plugin.wasm` is not a required name: the server loads whatever file `wasmManifest` in `package.json` names, relative to the directory that holds `package.json`. During development you can skip the copy and point it at the build output instead:

```json
"wasmManifest": "target/wasm32-wasip1/release/my_rust_plugin.wasm"
```

A published package must include that file, so list it in `files` or copy it to a path outside `target/` before `npm pack`.

> **Important**: Use `wasm32-wasip1` target, NOT `wasm32-wasi`. Signal K requires WASI Preview 1.

## Step 6: Install

The server finds plugins in the `node_modules` directory of its configuration directory (`~/.signalk` by default). Each plugin is a directory there that holds its `package.json` and the file `wasmManifest` names.

**Option 1: Symlink (Recommended for Development)**

```bash
# /path/to/your/my-rust-wasm-plugin is the directory that holds package.json
mkdir -p ~/.signalk/node_modules
cd ~/.signalk/node_modules
ln -s /path/to/your/my-rust-wasm-plugin my-rust-wasm-plugin
```

The link must resolve where the server runs. A server in a container sees only the directories mounted into it, usually `~/.signalk` alone, so a link to a project elsewhere in your home directory points nowhere inside the container, and the server skips the plugin without a message. Keep the project inside `~/.signalk` and use a relative link, which works on the host and in the container alike:

```bash
mkdir -p ~/.signalk/dev
mv /path/to/your/my-rust-wasm-plugin ~/.signalk/dev/
cd ~/.signalk/node_modules
ln -sfn ../dev/my-rust-wasm-plugin my-rust-wasm-plugin  # replaces an existing link
```

After a rebuild, disable and re-enable the plugin in **Plugin Config** to load the new `plugin.wasm`; the server keeps running.

**Option 2: Direct Copy**

```bash
mkdir -p ~/.signalk/node_modules/my-rust-wasm-plugin
cp plugin.wasm package.json ~/.signalk/node_modules/my-rust-wasm-plugin/
```

This copies `plugin.wasm`, so keep the copy from Step 5 and `"wasmManifest": "plugin.wasm"`. A `wasmManifest` that points into `target/` only suits the symlink, which brings the whole project along.

**Option 3: NPM Package Install**

```bash
npm pack
cd ~/.signalk
npm install /path/to/your/my-rust-wasm-plugin/my-rust-wasm-plugin-0.1.0.tgz
```

The server does not look in the global `node_modules`, so `npm install -g` does not install a plugin.

## Step 7: Enable in Admin UI

1. Navigate to **Server** → **Plugin Config**
2. Find "My Rust Plugin" (the name `plugin_name` returns). If it is missing after a restart, check the server log: a missing WASM file is logged as `Failed to register WASM plugin`, while a plugin whose `package.json` the server cannot read is skipped without a message
3. Click **Enable**
4. Configure settings
5. Click **Submit**

## Rust FFI Interface Reference

Signal K provides these FFI imports in the `env` module:

| Function                  | Parameters                                                             | Description                                                                  |
| ------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `sk_debug`                | `(ptr, len)`                                                           | Log debug message                                                            |
| `sk_set_status`           | `(ptr, len)`                                                           | Set plugin status                                                            |
| `sk_set_error`            | `(ptr, len)`                                                           | Set error message                                                            |
| `sk_handle_message`       | `(ptr, len)`                                                           | Emit delta message                                                           |
| `sk_register_put_handler` | `(ctx_ptr, ctx_len, path_ptr, path_len)`                               | Register PUT handler                                                         |
| `sk_sse_send`             | `(channel_ptr, channel_len, event_ptr, event_len, data_ptr, data_len)` | Push a Server-Sent Event ([details](./http_endpoints.md#server-sent-events)) |

> **IMPORTANT: Use Exact Function Names**
>
> You MUST use the exact function names listed above. Common mistakes:
>
> - `sk_log_debug`, `sk_log_info`, `sk_log_warn` → Use `sk_debug` for all logging
> - `sk_emit_delta` → Use `sk_handle_message`
> - `sk_udp_recv_from` → Use `sk_udp_recv`
>
> There is only one logging function (`sk_debug`). If you need log levels, prefix your message:
>
> ```rust
> debug("[INFO] Starting radar scan");
> debug("[WARN] Connection timeout");
> ```

## Required Plugin Exports

Your plugin MUST export:

| Export          | Signature                            | Description        |
| --------------- | ------------------------------------ | ------------------ |
| `plugin_id`     | `(out_ptr, max_len) -> len`          | Return plugin ID   |
| `plugin_name`   | `(out_ptr, max_len) -> len`          | Return plugin name |
| `plugin_schema` | `(out_ptr, max_len) -> len`          | Return JSON schema |
| `plugin_start`  | `(config_ptr, config_len) -> status` | Start plugin       |
| `plugin_stop`   | `() -> status`                       | Stop plugin        |
| `allocate`      | `(size) -> ptr`                      | Allocate memory    |
| `deallocate`    | `(ptr, size)`                        | Free memory        |

### Output Buffers

Exports that return a string share one convention: the server allocates an output buffer in plugin memory, passes `(out_ptr, max_len)` (after the request's `(ptr, len)` where there is one), and the export returns the number of bytes it wrote. HTTP handlers and provider calls start with a larger buffer than plugin metadata, `http_endpoints` and PUT handlers.

When the output does not fit, the export returns the number of bytes it needs, negated, without writing anything. The server allocates a buffer of that size and calls the export once more with the same request, so such an export must produce the same output on the second call. Growth is bounded: a request above the server's limit, or a second negative return, fails the call. The initial sizes and the limit are defined in `src/wasm/utils/buffer-abi.ts`.

## Optional Plugin Exports

Your plugin MAY export:

| Export           | Signature                | Description                                                                                                                                          |
| ---------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `poll`           | `() -> status`           | Called every 1 second while plugin is running. Useful for polling hardware, sockets, or external systems. Return 0 for success, non-zero for errors. |
| `http_endpoints` | `() -> json`             | Return JSON array of HTTP endpoint definitions                                                                                                       |
| `delta_handler`  | `(delta_ptr, delta_len)` | Receives Signal K deltas as JSON strings. Called for every delta emitted by the server.                                                              |
| `ble_handler`    | `(event_ptr, event_len)` | Receives BLE events as JSON strings. See [Bluetooth (BLE) API](capabilities.md#bluetooth-ble-api).                                                   |

## Additional Resources

See the example-anchor-watch-rust plugin in `examples/wasm-plugins/example-anchor-watch-rust/` for a complete working plugin with PUT handlers.
