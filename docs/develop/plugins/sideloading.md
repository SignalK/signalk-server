---
title: Side-loading Plugins and WebApps
---

# Side-loading Plugins and WebApps

Side-loading installs a plugin or webapp from the latest release of a public GitHub repository, without publishing it to npm. It suits personal, experimental and boat-specific code that does not belong in the AppStore.

> [!WARNING]
> A plugin runs inside the server process with all of its rights. Whoever can publish a release in the repository can run code on your boat once you install or update from it. Only side-load from repositories you trust.

## Installing

Side-loading is for administrators and needs [security](../../security.md) to be enabled on the server.

1. In the Admin UI open the AppStore and click **Side-load**.
1. Enable side-loading. It is off by default.
1. Enter the repository as `owner/repo` and click **Install**.
1. Restart the server.

If a package of the same name is already installed from somewhere else, remove it first. The server itself and the packages that come with it cannot be replaced.

Side-loaded packages are marked with their repository in the AppStore and in the server log. The AppStore does not update or replace them from npm, and you can remove them like any other plugin, also without Internet access.

## Updating

The server regularly looks at the latest release of each side-loaded package. A newer version appears under **Updates** in the AppStore, and you install it there. Drafts and pre-releases are ignored. The new version takes effect after a restart.

## Publishing a release that can be side-loaded

The latest release of the repository must have **exactly one** `.tgz` asset, the output of `npm pack`. Its `package.json` needs:

- a valid npm package `name`, which must stay the same in later releases
- a semver `version`, raised for each release, because it decides whether an update is offered
- at least one of the keywords `signalk-node-server-plugin`, `signalk-wasm-plugin`, `signalk-webapp` or `signalk-embeddable-webapp`

The server installs with `--ignore-scripts`, so the package must already be built: no `postinstall` or `prepare` step runs on the boat. Runtime dependencies are downloaded from npm while installing, unless you bundle them with [`bundleDependencies`](https://docs.npmjs.com/cli/configuring-npm/package-json#bundledependencies).

To build and attach the archive by hand:

```shell
npm ci
npm run build
npm pack
gh release create v1.0.0 ./*.tgz
```

The repository is public and so is everything in the archive. Never commit or pack passwords, tokens or other secrets; let the user enter them in the plugin configuration.

## Backup and restore

The archives are kept in the `sideloaded` directory of the server's [configuration directory](../../setup/configuration.md), and the configuration's `package.json` refers to them. A backup includes that directory. When restoring, restore `sideloaded` together with `package.json`: with an archive missing, later plugin installations fail until the package is removed in the AppStore.
