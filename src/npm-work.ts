// The npm work of each config directory: the job running, the jobs waiting
// for it, the App Store operations since startup with their logs, and a
// counter of changes to that install state. A reload replaces the App Store
// while npm may still run for the previous one, so this outlives the App
// Store: only one npm process at a time writes to a config directory, and the
// replacement sees the operations a job of the previous App Store records.
// Each queued job runs through the App Store that queued it. The offline copy
// of the store list is written only from a list assembled with no operation
// running and none since the counter was read, so it never shows one that has
// finished.

export interface NpmJob {
  name?: string
  version?: string
  isRemove?: boolean
  run: () => void
}

export interface NpmWork {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  running: any
  queue: NpmJob[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  operations: Record<string, any>
  stateVersion: number
  // Settles once the server dependencies are installed or have failed to
  // install; plugins started by a reload wait for it
  serverDependencies: Promise<void> | undefined
}

const npmWorkByConfigPath = new Map<string, NpmWork>()

export function npmWorkFor(configPath: string): NpmWork {
  let work = npmWorkByConfigPath.get(configPath)
  if (!work) {
    work = {
      running: undefined,
      queue: [],
      operations: {},
      stateVersion: 0,
      serverDependencies: undefined
    }
    npmWorkByConfigPath.set(configPath, work)
  }
  return work
}

export function startNextQueued(work: NpmWork): void {
  const next = work.queue.shift()
  if (next) {
    next.run()
  }
}

/**
 * Run a job that is not an App Store operation, such as a restore, once the
 * npm work before it has finished
 */
export function queueNpmJob(
  configPath: string,
  job: () => Promise<void>
): { queued: boolean } {
  const work = npmWorkFor(configPath)
  const run = () => {
    work.running = { output: [] }
    job()
      .catch(() => undefined)
      .finally(() => {
        work.running = undefined
        startNextQueued(work)
      })
  }
  if (work.running) {
    work.queue.push({ run })
    return { queued: true }
  }
  run()
  return { queued: false }
}
