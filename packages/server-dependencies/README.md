# @signalk/server-dependencies

The Signal K libraries the server runs, at the server's own ranges.

Plugins are installed in the server's config directory (`~/.signalk`), a
separate npm project from the server. The server installs this package
there at its own version on the first start after a server update, so the
copies of these libraries that plugins use move along with the server.
Plugins that need one of them should list it in `peerDependencies`.

The install runs on a start after plugins have loaded, so plugins use the
moved copies from the next restart on. If it fails, for example offline, a
later start tries again. Going back to an earlier server version that has
this package puts that version back the same way. A server from before this
package leaves it and the shared copies it moved in `~/.signalk`. They are
within the ranges the plugins declare, which says nothing about whether a
plugin works with that older server's API.

Its version follows the server's.
