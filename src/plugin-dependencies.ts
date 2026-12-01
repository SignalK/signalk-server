import fs from 'fs'
import path from 'path'

export const SERVER_DEPENDENCIES = '@signalk/server-dependencies'

function readVersion(packageJsonPath: string): string | undefined {
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')).version
  } catch {
    return undefined
  }
}

// The version the server ships with, which is the one plugins should share.
export function bundledServerDependenciesVersion(): string | undefined {
  try {
    return readVersion(require.resolve(`${SERVER_DEPENDENCIES}/package.json`))
  } catch {
    return undefined
  }
}

export function installedServerDependenciesVersion(
  configPath: string
): string | undefined {
  return readVersion(
    path.join(configPath, 'node_modules', SERVER_DEPENDENCIES, 'package.json')
  )
}

// Without a plugin or webapp in the config directory there is nothing to
// share the libraries with.
export function hasInstalledApps(configPath: string): boolean {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(configPath, 'package.json'), 'utf-8')
    )
    return Object.keys(pkg.dependencies ?? {}).some(
      (name) => name !== SERVER_DEPENDENCIES
    )
  } catch {
    return false
  }
}
