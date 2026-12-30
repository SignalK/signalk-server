# @signalk/server-dependencies

The Signal K libraries the server runs, at the server's own ranges.

Plugins are installed in the server's config directory (`~/.signalk`), a
separate npm project from the server. The server installs this package
there at its own version on the first start after a server update, so the
copies of these libraries that plugins use move along with the server.
Plugins that need one of them should list it in `peerDependencies`.

A server that installs this package puts its own version in place on its
next start, also after going back to an earlier server version. A server
from before this package leaves it and the shared copies it moved in
`~/.signalk`; the plugins' ranges admit them, so they keep working.

Its version follows the server's.
