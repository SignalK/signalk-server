/**
 * Starts the install or update of a store entry. Side-loaded packages are
 * updated from their own source, everything else from npm.
 */
export interface InstallableApp {
  name: string
  version?: string
  sideloaded?: unknown
}

export async function installApp(
  app: InstallableApp,
  version: string | undefined = app.version
): Promise<void> {
  const route = app.sideloaded
    ? `sideload/update/${app.name}`
    : `install/${app.name}/${version}`
  const response = await fetch(
    `${window.serverRoutesPrefix}/appstore/${route}`,
    { method: 'POST', credentials: 'include' }
  )
  // npm installs report their failures in the store list; a side-load can
  // already fail while downloading, which only this response tells
  if (app.sideloaded && !response.ok) {
    const { error } = await response.json()
    alert(`Unable to update ${app.name}: ${error}`)
  }
}
