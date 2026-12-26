/** Under /appstore/ so that its admin check covers these routes */
import { Express, Request, Response } from 'express'
import { SERVERROUTESPREFIX } from '../constants'
import { writeSettingsFile, ConfigApp } from '../config/config'
import { SecurityStrategy } from '../security'
import { SideloadError, Sideloader, StagedPackage, parseSourceRef } from '.'

const PREFIX = `${SERVERROUTESPREFIX}/appstore/sideload`

type App = Express & ConfigApp & { securityStrategy: SecurityStrategy }

interface AppStoreQueue {
  sideloader: Sideloader
  isBusy: (name: string) => boolean
  install: (staged: StagedPackage) => void
  checkForUpdates: () => Promise<void>
}

export function registerSideloadRoutes(app: App, queue: AppStoreQueue) {
  const { sideloader } = queue

  // Without security anyone on the network could run code on the server
  const available = () => !app.securityStrategy.isDummy()

  const handle =
    (handler: (req: Request, res: Response) => Promise<void> | void) =>
    async (req: Request, res: Response) => {
      try {
        if (!available()) {
          throw new SideloadError('Side-loading requires security', 403)
        }
        await handler(req, res)
      } catch (err) {
        const known = err instanceof SideloadError ? err : undefined
        console.warn(`Side-load failed: ${(err as Error).message}`)
        res.status(known?.status ?? 400).json({ error: (err as Error).message })
      }
    }

  const requireEnabled = () => {
    if (!app.config.settings.sideloadEnabled) {
      throw new SideloadError('Side-loading is not enabled', 403)
    }
  }

  const installStaged = (
    staged: StagedPackage,
    res: Response,
    update = false
  ) => {
    const { name, version } = staged.manifest
    try {
      // The download takes long enough for this to have changed
      requireEnabled()
      if (queue.isBusy(name)) {
        throw new SideloadError(`${name} is already being changed`, 409)
      }
      if (update && !sideloader.installed().has(name)) {
        throw new SideloadError(`${name} is no longer side-loaded`, 409)
      }
    } catch (err) {
      sideloader.discard(name, staged.record.file)
      throw err
    }
    queue.install(staged)
    res.json({ name, version })
  }

  app.get(PREFIX, (_req: Request, res: Response) => {
    res.json({
      available: available(),
      enabled: available() && !!app.config.settings.sideloadEnabled
    })
  })

  app.put(
    `${PREFIX}/settings`,
    handle((req, res) => {
      const { enabled } = req.body ?? {}
      if (typeof enabled !== 'boolean') {
        throw new SideloadError('enabled must be true or false')
      }
      const settings = { ...app.config.settings, sideloadEnabled: enabled }
      return new Promise<void>((resolve, reject) => {
        writeSettingsFile(app, settings, (err: Error | null | undefined) => {
          if (err) {
            reject(err)
            return
          }
          app.config.settings = settings
          res.json({ enabled })
          resolve()
          if (enabled) {
            queue
              .checkForUpdates()
              .catch((e) => console.error(`Update check failed: ${e.message}`))
          }
        })
      })
    })
  )

  app.post(
    `${PREFIX}/install`,
    handle(async (req, res) => {
      requireEnabled()
      const staged = await sideloader.stage(parseSourceRef(req.body?.repo))
      installStaged(staged, res)
    })
  )

  app.post(
    [`${PREFIX}/update/:name`, `${PREFIX}/update/:org/:name`],
    handle(async (req, res) => {
      requireEnabled()
      const name = req.params.org
        ? `${req.params.org}/${req.params.name}`
        : req.params.name
      const record = sideloader.installed().get(name)
      if (!record) {
        throw new SideloadError(`${name} is not side-loaded`, 404)
      }
      const staged = await sideloader.stage(record.source, name)
      installStaged(staged, res, true)
    })
  )
}
