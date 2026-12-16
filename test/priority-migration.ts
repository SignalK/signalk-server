import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  loadPrioritiesIntoSettings,
  migratePrioritiesIntoSeparateFile
} from '../src/config/priorities-file'

describe('source priority migration', () => {
  for (const key of ['priorityOverrides', 'sourcePriorities']) {
    it(`keeps ${key} active on the first start and after restart`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-priorities-'))
      try {
        const overrides = {
          'navigation.position': [
            { sourceRef: 'primary.GN', timeout: 0 },
            { sourceRef: 'backup.GN', timeout: 5000 }
          ]
        }
        const settings = { port: 3000, [key]: overrides }
        const app = { config: { configPath: dir, settings } }
        const stripped = migratePrioritiesIntoSeparateFile(app)
        expect(settings).to.deep.equal({
          port: 3000,
          priorityOverrides: overrides
        })
        expect(stripped).to.deep.equal({ port: 3000 })

        const restarted = {
          config: { configPath: dir, settings: { port: 3000 } }
        }
        loadPrioritiesIntoSettings(restarted)
        expect(restarted.config.settings).to.deep.equal(settings)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})
