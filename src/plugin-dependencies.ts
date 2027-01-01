import fs from 'fs'
import path from 'path'
import semver from 'semver'

export const SERVER_DEPENDENCIES = '@signalk/server-dependencies'

function readPackage(
  packageJsonPath: string
): { version?: string; dependencies?: Record<string, string> } | undefined {
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'))
  } catch {
    return undefined
  }
}

function readVersion(packageJsonPath: string): string | undefined {
  return readPackage(packageJsonPath)?.version
}

// The version the server ships with, which is the one plugins should share.
export function bundledServerDependenciesVersion(): string | undefined {
  try {
    return readVersion(require.resolve(`${SERVER_DEPENDENCIES}/package.json`))
  } catch {
    return undefined
  }
}

// The version npm left there proves nothing about an install that was cut
// short, so every library it lists must be in place at a version it admits,
// nested under it or hoisted beside it.
export function serverDependenciesInPlace(
  configPath: string,
  version: string
): boolean {
  const modules = path.join(configPath, 'node_modules')
  const wrapperDir = path.join(modules, SERVER_DEPENDENCIES)
  const wrapper = readPackage(path.join(wrapperDir, 'package.json'))
  if (wrapper?.version !== version) {
    return false
  }
  return Object.entries(wrapper.dependencies ?? {}).every(([name, range]) => {
    const installed =
      readVersion(
        path.join(wrapperDir, 'node_modules', name, 'package.json')
      ) ?? readVersion(path.join(modules, name, 'package.json'))
    return installed !== undefined && semver.satisfies(installed, range)
  })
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
