import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { freeport } from './ts-servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startServerP } = require('./servertestutilities')

const POLL_INTERVAL_MS = 100
const POLL_ATTEMPTS = 200

// The npm stub records its command and whether the restored archive was
// already there when it ran.
function writeNpmStub(binDir: string, archive: string, seen: string) {
  fs.mkdirSync(binDir, { recursive: true })
  const stub = path.join(binDir, 'npm')
  fs.writeFileSync(
    stub,
    `#!/bin/sh
if [ "$1" = "--save" ]; then
  if [ -f ${JSON.stringify(archive)} ]; then state=present; else state=missing; fi
  echo "$3 $state" > ${JSON.stringify(seen)}
fi
echo "0.0.0-npm-stub"
`
  )
  fs.chmodSync(stub, 0o755)
}

describe('restore', function () {
  this.timeout(60000)

  let server: { stop: () => Promise<unknown> } | undefined
  let configDir: string
  let binDir: string
  let originalPath: string | undefined

  before(function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restore-'))
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restore-bin-'))
    originalPath = process.env.PATH
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`
  })

  after(async function () {
    if (server) await server.stop()
    if (originalPath !== undefined) process.env.PATH = originalPath
    for (const dir of [configDir, binDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs npm install once the restored files are in place', async function () {
    const archive = path.join(configDir, 'plugin-archives', 'plugin.tgz')
    const seen = path.join(binDir, 'seen')
    writeNpmStub(binDir, archive, seen)
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, 'archive')

    const port = await freeport()
    const host = `http://localhost:${port}`
    server = await startServerP(port, false, {}, undefined, configDir)

    const backup = await fetch(`${host}/skServer/backup`)
    const form = new FormData()
    form.append(
      'file',
      new Blob([await backup.arrayBuffer()]),
      'signalk-test.backup'
    )
    fs.rmSync(path.dirname(archive), { recursive: true })
    const validated = await fetch(`${host}/skServer/validateBackup`, {
      method: 'POST',
      body: form
    })
    expect(validated.status).to.equal(200)

    const res = await fetch(`${host}/skServer/restore`, {
      method: 'POST',
      headers: {
        Cookie: validated.headers.get('set-cookie')!.split(';')[0],
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ 'plugin-archives/': true })
    })
    expect(res.status).to.equal(202)

    for (let i = 0; i < POLL_ATTEMPTS && !fs.existsSync(seen); i++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    expect(fs.readFileSync(seen, 'utf8').trim()).to.equal('install present')
  })
})
