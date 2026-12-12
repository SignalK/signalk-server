import type { MetaData } from '../../store'
import type { LoginStatus } from '../../store/types'

const NOTIFICATIONS_PREFIX = 'notifications.'

// notifications.tanks.freshWater.2.currentLevel -> tanks.freshWater.2.currentLevel
export function notificationDataPath(path: string): string | undefined {
  return path.startsWith(NOTIFICATIONS_PREFIX)
    ? path.slice(NOTIFICATIONS_PREFIX.length)
    : undefined
}

export interface ResolvedDisplayName {
  name: string
  metaPath: string
}

// A blank displayName counts as none, as it does for the label suggestions.
const isName = (name: unknown): name is string =>
  typeof name === 'string' && name.trim() !== ''

// A row shows exactly the displayName stored at its own path — no
// ancestor inheritance, so what is displayed is always literally what is
// in the metadata. The single mapping rule: a notifications.<dataPath>
// row mirrors the name of the data path it notifies about.
export function resolveDisplayName(
  contextMeta: Record<string, MetaData> | undefined,
  path: string
): ResolvedDisplayName | null {
  if (!contextMeta || !path) return null
  const own = contextMeta[path]?.displayName
  if (isName(own)) {
    return { name: own, metaPath: path }
  }
  const dataPath = notificationDataPath(path)
  if (dataPath) {
    const mapped = contextMeta[dataPath]?.displayName
    if (isName(mapped)) {
      return { name: mapped, metaPath: dataPath }
    }
  }
  return null
}

// meta.displayName is written with an admin-only PUT.
export function canWriteDisplayName(loginStatus: LoginStatus): boolean {
  return (
    !loginStatus.authenticationRequired ||
    (loginStatus.status === 'loggedIn' && loginStatus.userLevel === 'admin')
  )
}
