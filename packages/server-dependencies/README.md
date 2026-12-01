# @signalk/server-dependencies

The Signal K libraries the server runs, at the server's own ranges.

Plugins are installed in the server's config directory (`~/.signalk`), a
separate npm project from the server. The server installs this package
there at its own version on the first start after a server update, so the
copies of these libraries that plugins use move along with the server.
Plugins that need one of them should list it in `peerDependencies`.

Its version follows the server's.
