import { expect } from 'chai'
import { ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import semver from 'semver'
import { Config } from '../src/config/config'
import { installServerDependencies } from '../src/modules'
import {
  bundledServerDependenciesVersion,
  hasInstalledApps,
  serverDependenciesInPlace
} from '../src/plugin-dependencies'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const childProcess = require('child_process')

type SpawnMock = (
  command: string,
  args: string[],
  opts: { cwd?: string }
) => ChildProcess

const repoRoot = path.join(__dirname, '..')

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf-8'))
}

describe('@signalk/server-dependencies', () => {
  const serverPackage = readJson(path.join(repoRoot, 'package.json'))
  const dependenciesPackage = readJson(
    path.join(repoRoot, 'packages/server-dependencies/package.json')
  )

  it('follows the server version', () => {
    expect(dependenciesPackage.version).to.equal(serverPackage.version)
    expect(serverPackage.dependencies['@signalk/server-dependencies']).to.equal(
      serverPackage.version
    )
  })

  // Where the server takes each shared library's range from: its own
  // dependencies, then the workspace or library that pulls the library in.
  const rangeSources = [
    serverPackage,
    readJson(path.join(repoRoot, 'packages/streams/package.json')),
    readJson(
      path.join(repoRoot, 'node_modules/@canboat/canboatjs/package.json')
    )
  ]

  it('declares the server’s own range for each library', () => {
    for (const [name, range] of Object.entries(
      dependenciesPackage.dependencies
    )) {
      const source = rangeSources.find((pkg) => pkg.dependencies?.[name])
      expect(source, `no range source for ${name}`).to.not.equal(undefined)
      expect(range, name).to.equal(source.dependencies[name])
    }
  })

  it('admits the version of each library the server runs', () => {
    for (const [name, range] of Object.entries<string>(
      dependenciesPackage.dependencies
    )) {
      const installed = readJson(
        path.join(repoRoot, 'node_modules', name, 'package.json')
      ).version
      expect(semver.satisfies(installed, range), `${name}@${installed}`).to.be
        .true
    }
  })

  it('is the version the server ships with', () => {
    expect(bundledServerDependenciesVersion()).to.equal(
      dependenciesPackage.version
    )
  })
})

describe('server dependencies in the config directory', () => {
  let configPath: string

  beforeEach(() => {
    configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'server-deps-'))
  })

  afterEach(() => {
    fs.rmSync(configPath, { recursive: true, force: true })
  })

  const writeConfigPackage = (dependencies: Record<string, string>) =>
    fs.writeFileSync(
      path.join(configPath, 'package.json'),
      JSON.stringify({ name: 'signalk-server-config', dependencies })
    )

  const writeModule = (dir: string, pkg: object) => {
    fs.mkdirSync(path.join(configPath, 'node_modules', dir), {
      recursive: true
    })
    fs.writeFileSync(
      path.join(configPath, 'node_modules', dir, 'package.json'),
      JSON.stringify(pkg)
    )
  }

  it('takes the server dependencies as in place only with every library they list', () => {
    expect(serverDependenciesInPlace(configPath, '2.38.0')).to.equal(false)
    writeModule('@signalk/server-dependencies', {
      version: '2.38.0',
      dependencies: {
        '@signalk/path-metadata': '^1.2.0',
        '@signalk/server-api': '^2.38.0'
      }
    })
    // A wrapper whose install was cut short before its libraries
    expect(serverDependenciesInPlace(configPath, '2.38.0')).to.equal(false)
    writeModule('@signalk/path-metadata', { version: '1.1.0' })
    writeModule(
      '@signalk/server-dependencies/node_modules/@signalk/path-metadata',
      { version: '1.2.1' }
    )
    writeModule('@signalk/server-api', { version: '2.37.0' })
    expect(serverDependenciesInPlace(configPath, '2.38.0')).to.equal(false)
    writeModule('@signalk/server-api', { version: '2.38.2' })
    expect(serverDependenciesInPlace(configPath, '2.38.0')).to.equal(true)
    expect(serverDependenciesInPlace(configPath, '2.39.0')).to.equal(false)
  })

  it('counts installed plugins and webapps, not server-dependencies', () => {
    expect(hasInstalledApps(configPath)).to.equal(false)
    writeConfigPackage({ '@signalk/server-dependencies': '2.38.0' })
    expect(hasInstalledApps(configPath)).to.equal(false)
    writeConfigPackage({
      '@signalk/server-dependencies': '2.38.0',
      'some-plugin': '^1.0.0'
    })
    expect(hasInstalledApps(configPath)).to.equal(true)
  })
})

describe('installServerDependencies', () => {
  const config = {
    configPath: '/tmp/sk-config',
    name: 'signalk-server'
  } as Config

  const run = (
    version: string,
    on: (event: string, cb: (arg: unknown) => void) => void = (event, cb) => {
      if (event === 'close') cb(0)
    }
  ) => {
    const originalSpawn: SpawnMock = childProcess.spawn
    const result = {
      args: undefined as string[] | undefined,
      cwd: undefined as string | undefined,
      errors: [] as Error[],
      codes: [] as number[]
    }
    const spawnMock: SpawnMock = (_cmd, args, opts) => {
      result.args = args
      result.cwd = opts.cwd
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on
      } as unknown as ChildProcess
    }
    childProcess.spawn = spawnMock
    try {
      installServerDependencies(
        config,
        version,
        () => {},
        (err) => result.errors.push(err),
        (code) => result.codes.push(code)
      )
    } finally {
      childProcess.spawn = originalSpawn
    }
    return result
  }

  it('installs the given version exactly in the config directory', () => {
    const result = run('2.38.0')
    expect(result.cwd).to.equal('/tmp/sk-config')
    expect(result.args).to.deep.equal([
      'install',
      '--save',
      '--save-exact',
      '--ignore-scripts',
      '--',
      '@signalk/server-dependencies@2.38.0'
    ])
    expect(result.codes).to.deep.equal([0])
  })

  it('refuses something that is not a version', () => {
    const result = run('latest --global')
    expect(result.args).to.equal(undefined)
    expect(result.errors[0].message).to.contain('latest --global')
    expect(result.codes).to.deep.equal([-1])
  })

  it('completes once when npm cannot be spawned', () => {
    const result = run('2.38.0', (event, cb) => {
      if (event === 'error') cb(new Error('spawn npm ENOENT'))
      if (event === 'close') cb(-2)
    })
    expect(result.codes).to.have.length(1)
  })
})
