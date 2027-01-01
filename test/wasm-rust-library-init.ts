import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { loadStandardPlugin } from '../src/wasm/loaders/standard-loader'
import type { WasmCapabilities } from '../src/wasm/types'

/**
 * The smallest module the loader treats as a Rust library plugin
 * (plugin_id + allocate, plus the plugin_start and plugin_stop every plugin
 * needs). Its _initialize traps when called a second time,
 * as the _initialize of a wasi-libc reactor does.
 *
 * (module
 *   (memory (export "memory") 1)
 *   (global $initialized (mut i32) (i32.const 0))
 *   (global $calls (mut i32) (i32.const 0))
 *   (func (export "_initialize")
 *     (if (global.get $initialized) (then unreachable))
 *     (global.set $initialized (i32.const 1))
 *     (global.set $calls (i32.add (global.get $calls) (i32.const 1))))
 *   (func (export "plugin_id") (export "plugin_start") (param i32 i32)
 *     (result i32) (i32.const 0))
 *   (func (export "allocate") (param i32) (result i32) (i32.const 1024))
 *   (func (export "initialize_calls") (export "plugin_stop") (result i32)
 *     (global.get $calls)))
 */
// prettier-ignore
const RUST_LIBRARY_REACTOR = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // type section
  0x01, 0x13, 0x04, 0x60, 0x00, 0x00, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60,
  0x01, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x01, 0x7f,
  // function section
  0x03, 0x05, 0x04, 0x00, 0x01, 0x02, 0x03,
  // memory section
  0x05, 0x03, 0x01, 0x00, 0x01,
  // global section
  0x06, 0x0b, 0x02, 0x7f, 0x01, 0x41, 0x00, 0x0b, 0x7f, 0x01, 0x41, 0x00, 0x0b,
  // export section
  0x07, 0x5f, 0x07,
  0x06, ...Buffer.from('memory'), 0x02, 0x00,
  0x0b, ...Buffer.from('_initialize'), 0x00, 0x00,
  0x09, ...Buffer.from('plugin_id'), 0x00, 0x01,
  0x08, ...Buffer.from('allocate'), 0x00, 0x02,
  0x10, ...Buffer.from('initialize_calls'), 0x00, 0x03,
  0x0c, ...Buffer.from('plugin_start'), 0x00, 0x01,
  0x0b, ...Buffer.from('plugin_stop'), 0x00, 0x03,
  // code section
  0x0a, 0x25, 0x04,
  0x13, 0x00, 0x23, 0x00, 0x04, 0x40, 0x00, 0x0b, 0x41, 0x01, 0x24, 0x00, 0x23,
  0x01, 0x41, 0x01, 0x6a, 0x24, 0x01, 0x0b,
  0x04, 0x00, 0x41, 0x00, 0x0b,
  0x05, 0x00, 0x41, 0x80, 0x08, 0x0b,
  0x04, 0x00, 0x23, 0x01, 0x0b
])

const capabilities: WasmCapabilities = {
  network: false,
  storage: 'vfs-only',
  dataRead: false,
  dataWrite: false,
  serialPorts: false,
  putHandlers: false
}

describe('WASM Rust library plugin initialization', () => {
  let vfsRoot: string

  beforeEach(() => {
    vfsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-rust-init-'))
  })

  afterEach(() => {
    fs.rmSync(vfsRoot, { recursive: true, force: true })
  })

  it('runs the _initialize export exactly once', async () => {
    const plugin = await loadStandardPlugin(
      'rust-reactor-test',
      'rust-reactor-test.wasm',
      RUST_LIBRARY_REACTOR,
      vfsRoot,
      capabilities
    )
    const initializeCalls = plugin.instance.exports
      .initialize_calls as () => number
    expect(initializeCalls()).to.equal(1)
  })
})
