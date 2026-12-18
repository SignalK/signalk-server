import { expect } from 'chai'
import { execFileSync } from 'child_process'
import path from 'path'
import { startServer } from './ts-servertestutilities'

// A fresh process, because modules stay loaded for the whole mocha run.
// The server routes keep handles open, so the script exits explicitly.
const SWAGGER_UI_LOADED_CHECK = `
require('./dist/serverroutes')
const bundle = require.resolve('swagger-ui-dist/swagger-ui-bundle.js')
process.stdout.write('loaded=' + (require.cache[bundle] !== undefined))
process.exit()
`

describe('API docs page', function () {
  let stop: () => Promise<void>
  let host: string

  before(async function () {
    const s = await startServer()
    stop = s.stop
    host = s.host
  })

  after(async function () {
    await stop()
  })

  it('does not load Swagger UI with the server routes', function () {
    const output = execFileSync(
      process.execPath,
      ['-e', SWAGGER_UI_LOADED_CHECK],
      { cwd: path.join(__dirname, '..') }
    ).toString()
    expect(output).to.match(/loaded=false$/)
  })

  it('serves the docs page with the list of APIs', async function () {
    const page = await fetch(`${host}/doc/openapi/`)
    expect(page.status).to.equal(200)
    expect(await page.text()).to.include('swagger-ui')

    const init = await fetch(`${host}/doc/openapi/swagger-ui-init.js`)
    expect(init.status).to.equal(200)
    expect(await init.text()).to.include('/skServer/openapi/course')
  })
})
