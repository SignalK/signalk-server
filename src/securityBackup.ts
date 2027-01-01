import fs from 'fs'
import { WithConfig } from './app'
import { Config } from './config/config'
import { pathForSecurityConfig } from './security'

type Settings = Config['settings']

// A rollback that fails must still let the caller answer the request.
function renameLoggingFailure(from: string, to: string) {
  try {
    fs.renameSync(from, to)
  } catch (err) {
    console.error(err)
  }
}

export type SettingsWriter = (
  settings: Settings,
  cb: (err?: Error | null) => void
) => void

export function pathForSecurityBackup(app: WithConfig) {
  return pathForSecurityConfig(app) + '.disabled'
}

// Where a restore keeps the security.json it replaces until the restore
// has succeeded, so that a failure can put it back.
export function pathForReplacedSecurityConfig(app: WithConfig) {
  return pathForSecurityConfig(app) + '.replaced'
}

// A restore interrupted after it moved security.json aside but before the
// backup took its place leaves the server with no security.json at all.
export function recoverReplacedSecurityConfig(app: WithConfig) {
  const replacedPath = pathForReplacedSecurityConfig(app)
  const securityConfigPath = pathForSecurityConfig(app)
  if (fs.existsSync(replacedPath) && !fs.existsSync(securityConfigPath)) {
    console.log(`Recovering ${securityConfigPath} from ${replacedPath}`)
    fs.renameSync(replacedPath, securityConfigPath)
  }
}

// settings.json is written before security.json is replaced: a crash
// between the two then leaves a strategy with the users-less configuration,
// which the server treats as first run, instead of a restored
// configuration that no strategy uses.
export function restoreSecurityBackup(
  app: WithConfig,
  strategy: string,
  writeSettings: SettingsWriter,
  cb: (err?: Error) => void
) {
  const securityConfigPath = pathForSecurityConfig(app)
  const backupPath = pathForSecurityBackup(app)
  const replacedPath = pathForReplacedSecurityConfig(app)
  const originalSettings = app.config.settings
  const updatedSettings = structuredClone(originalSettings)
  updatedSettings.security = { strategy }

  writeSettings(updatedSettings, (writeErr) => {
    if (writeErr) {
      cb(writeErr)
      return
    }
    let movedAside = false
    try {
      if (fs.existsSync(securityConfigPath)) {
        fs.renameSync(securityConfigPath, replacedPath)
        movedAside = true
      }
      fs.renameSync(backupPath, securityConfigPath)
    } catch (err) {
      if (movedAside) {
        renameLoggingFailure(replacedPath, securityConfigPath)
      }
      writeSettings(originalSettings, (revertErr) => {
        if (revertErr) {
          console.error(revertErr)
        }
        cb(err as Error)
      })
      return
    }
    app.config.settings = updatedSettings
    if (movedAside) {
      try {
        fs.rmSync(replacedPath, { force: true })
      } catch (err) {
        console.error(err)
      }
    }
    cb()
  })
}

export function disableSecurityToBackup(
  app: WithConfig,
  writeSettings: SettingsWriter,
  cb: (err?: Error) => void
) {
  const securityConfigPath = pathForSecurityConfig(app)
  const backupPath = pathForSecurityBackup(app)
  const updatedSettings = structuredClone(app.config.settings)
  delete updatedSettings.security

  let movedToBackup = false
  const undoMove = () => {
    if (movedToBackup) {
      renameLoggingFailure(backupPath, securityConfigPath)
    }
  }
  try {
    if (fs.existsSync(securityConfigPath)) {
      fs.renameSync(securityConfigPath, backupPath)
      movedToBackup = true
    }
    writeSettings(updatedSettings, (err) => {
      if (err) {
        undoMove()
        cb(err)
        return
      }
      app.config.settings = updatedSettings
      cb()
    })
  } catch (err) {
    undoMove()
    cb(err as Error)
  }
}
