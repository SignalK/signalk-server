import { useMemo } from 'react'
import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import { useShallow } from 'zustand/react/shallow'

import { createAppSlice, isAdminStatus, type AppSlice } from './slices/appSlice'
import { createWsSlice, type WsSlice } from './slices/wsSlice'
import { createDataSlice, type DataSlice } from './slices/dataSlice'
import {
  createPrioritiesSlice,
  type PrioritiesSlice
} from './slices/prioritiesSlice'
import {
  createUnitPreferencesSlice,
  type UnitPreferencesSlice
} from './slices/unitPreferencesSlice'
import {
  createGnssPositionSlice,
  type GnssPositionSlice
} from './slices/gnssPositionSlice'
import {
  createDepthSensorsSlice,
  type DepthSensorsSlice
} from './slices/depthSensorsSlice'
import {
  createWebappSortSlice,
  type WebappSortSlice
} from './slices/webappSortSlice'
import { createBleSlice, type BleSlice } from './slices/bleSlice'
import {
  conflictKey,
  detectInstanceConflicts,
  extractN2kDevices
} from '../utils/sourceLabels'

export type { AppSlice } from './slices/appSlice'
export type {
  WsSlice,
  WebSocketStatus,
  DeltaMessageHandler
} from './slices/wsSlice'
export type { DataSlice, PathData, MetaData } from './slices/dataSlice'
export type { PrioritiesSlice } from './slices/prioritiesSlice'
export type { UnitPreferencesSlice } from './slices/unitPreferencesSlice'
export type { GnssPositionSlice } from './slices/gnssPositionSlice'
export type { DepthSensorsSlice } from './slices/depthSensorsSlice'
export type { WebappSortSlice } from './slices/webappSortSlice'
export type { BleSlice } from './slices/bleSlice'

export type SignalKStore = AppSlice &
  WsSlice &
  DataSlice &
  PrioritiesSlice &
  UnitPreferencesSlice &
  GnssPositionSlice &
  DepthSensorsSlice &
  WebappSortSlice &
  BleSlice

export const useStore = create<SignalKStore>()(
  subscribeWithSelector((...args) => ({
    ...createAppSlice(...args),
    ...createWsSlice(...args),
    ...createDataSlice(...args),
    ...createPrioritiesSlice(...args),
    ...createUnitPreferencesSlice(...args),
    ...createGnssPositionSlice(...args),
    ...createDepthSensorsSlice(...args),
    ...createWebappSortSlice(...args),
    ...createBleSlice(...args)
  }))
)

// Keep activeConflictCount up to date globally so the sidebar badge
// reflects bus-level instance conflicts regardless of which view is
// mounted. The badge subscribes outside the SourceDiscovery component
// tree so navigating away does not freeze the count.
useStore.subscribe(
  (s) => ({
    sourcesData: s.sourcesData,
    pgnDataInstances: s.pgnDataInstances,
    pgnSourceKeys: s.pgnSourceKeys,
    ignoredInstanceConflicts: s.ignoredInstanceConflicts,
    n2kDeviceStatusLoaded: s.n2kDeviceStatusLoaded
  }),
  ({
    sourcesData,
    pgnDataInstances,
    pgnSourceKeys,
    ignoredInstanceConflicts,
    n2kDeviceStatusLoaded
  }) => {
    // Skip until the bootstrap response has been processed — pre-load
    // the count would briefly read 0 against an empty pgnSourceKeys
    // and make the badge flicker on every full reload.
    if (!n2kDeviceStatusLoaded) return
    const devices = sourcesData ? extractN2kDevices(sourcesData) : []
    const conflicts = detectInstanceConflicts(
      devices,
      pgnDataInstances,
      pgnSourceKeys
    )
    const active = conflicts.filter(
      (c) =>
        !ignoredInstanceConflicts[
          conflictKey(c.deviceA.sourceRef, c.deviceB.sourceRef)
        ]
    ).length
    if (useStore.getState().activeConflictCount !== active) {
      useStore.getState().setActiveConflictCount(active)
    }
  },
  {
    equalityFn: (a, b) =>
      a.sourcesData === b.sourcesData &&
      a.pgnDataInstances === b.pgnDataInstances &&
      a.pgnSourceKeys === b.pgnSourceKeys &&
      a.ignoredInstanceConflicts === b.ignoredInstanceConflicts &&
      a.n2kDeviceStatusLoaded === b.n2kDeviceStatusLoaded
  }
)

export { useShallow }

export function useWsStatus() {
  return useStore((s) => s.wsStatus)
}

export function useWsConnection() {
  return useStore(
    useShallow((s) => ({
      status: s.wsStatus,
      skSelf: s.skSelf,
      ws: s.ws,
      isConnected: s.wsStatus === 'open'
    }))
  )
}

export function useLoginStatus() {
  return useStore((s) => s.loginStatus)
}

export function useIsAdmin(): boolean {
  return useStore((s) => isAdminStatus(s.loginStatus))
}

export function useAppStore() {
  return useStore((s) => s.appStore)
}

export function useAppstoreFilter() {
  return useStore(
    useShallow((s) => ({
      view: s.appstoreView,
      search: s.appstoreSearch,
      category: s.appstoreCategory,
      setView: s.setAppstoreView,
      setSearch: s.setAppstoreSearch,
      setCategory: s.setAppstoreCategory
    }))
  )
}

export function useServerStats() {
  return useStore((s) => s.serverStatistics)
}

export function useWebsocketClients() {
  return useStore((s) => s.websocketClients)
}

export function useLogEntries() {
  return useStore((s) => s.log)
}

export function useClearLogEntries() {
  return useStore((s) => s.clearLogEntries)
}

export function usePathData(context: string, path$SourceKey: string) {
  return useStore((s) => s.signalkData[context]?.[path$SourceKey])
}

export function useMetaData(context: string, path: string) {
  return useStore((s) => s.signalkMeta[context]?.[path])
}

export function useDataVersion() {
  return useStore((s) => s.dataVersion)
}

export function useSourcePriorities() {
  return useStore((s) => s.sourcePrioritiesData)
}

export function usePriorityGroups() {
  return useStore((s) => s.priorityGroupsData)
}

export function usePriorityDefaults() {
  return useStore((s) => s.priorityDefaultsData)
}

export function usePriorityOverrides() {
  return useStore((s) => s.priorityOverridesData)
}

export function useWebapps() {
  return useStore((s) => s.webapps)
}

export function useAddons() {
  return useStore((s) => s.addons)
}

export function useWebappSortMode() {
  return useStore((s) => s.webappSortMode)
}

export function useWebappCustomOrder() {
  return useStore((s) => s.webappCustomOrder)
}

export function useWebappLastUsed() {
  return useStore((s) => s.webappLastUsed)
}

export function usePlugins() {
  return useStore((s) => s.plugins)
}

export function useAccessRequests() {
  return useStore((s) => s.accessRequests)
}

export function useDevices() {
  return useStore((s) => s.devices)
}

export function useVesselInfo() {
  return useStore((s) => s.vesselInfo)
}

export function useServerSpecification() {
  return useStore((s) => s.serverSpecification)
}

export function useRestarting() {
  return useStore((s) => s.restarting)
}

export function useRestartRequired() {
  return useStore((s) => s.restartRequired)
}

export function useNodeInfo() {
  return useStore((s) => s.nodeInfo)
}

export function useBackpressureWarning() {
  return useStore((s) => s.backpressureWarning)
}

export function useActivePreset() {
  return useStore((s) => s.activePreset)
}

export function useServerDefaultPreset() {
  return useStore((s) => s.serverDefaultPreset)
}

export function usePresets() {
  return useStore((s) => s.presets)
}

export function usePresetDetails() {
  return useStore((s) => s.presetDetails)
}

export function useUnitDefinitions() {
  return useStore((s) => s.unitDefinitions)
}

export function useDefaultCategories() {
  return useStore((s) => s.defaultCategories)
}

export function useUnitPrefsLoaded() {
  return useStore((s) => s.unitPrefsLoaded)
}

export function useUnitCategories() {
  return useStore((s) => s.categories)
}

export function useSourcesData() {
  return useStore((s) => s.sourcesData)
}

export function useSourceAliasesData() {
  return useStore((s) => s.sourceAliases)
}

export function useIgnoredInstanceConflicts() {
  return useStore((s) => s.ignoredInstanceConflicts)
}

export function useActiveConflictCount() {
  return useStore((s) => s.activeConflictCount)
}

export function usePgnDataInstances() {
  return useStore((s) => s.pgnDataInstances)
}

export function usePgnSourceKeys() {
  return useStore((s) => s.pgnSourceKeys)
}

export function useDiscoveredAddresses() {
  return useStore((s) => s.discoveredAddresses)
}

export function useN2kOutAvailable() {
  return useStore((s) => s.n2kOutAvailable)
}

export function useN2kDeviceStatusLoaded() {
  return useStore((s) => s.n2kDeviceStatusLoaded)
}

export function useMultiSourcePaths() {
  return useStore((s) => s.multiSourcePaths)
}

export function useReconciledGroups() {
  return useStore((s) => s.reconciledGroups)
}

export function useSourcePrioritiesLoaded() {
  return useStore((s) => s.sourcePrioritiesLoaded)
}

export function useLivePreferredSources() {
  return useStore((s) => s.livePreferredSources)
}

export function useLivePreferredSourcesLoaded() {
  return useStore((s) => s.livePreferredSourcesLoaded)
}

export function useSourceStatus() {
  return useStore((s) => s.sourceStatus)
}

export function useSourceStatusLoaded() {
  return useStore((s) => s.sourceStatusLoaded)
}

export function useHistoryProviders() {
  return useStore((s) => s.historyProviders)
}

export function useHistoryProviderUnavailable() {
  return useStore((s) => {
    const providers = s.historyProviders
    return (
      providers !== null &&
      providers.configuredId !== undefined &&
      !providers.configuredAvailable
    )
  })
}

export function useConfiguredPriorityPaths(): Set<string> {
  // Select a primitive string so zustand can compare by ===.
  // useShallow doesn't work with Set (Object.keys returns [] for Sets).
  const joined = useStore((s) => {
    const result: string[] = []
    for (const pp of s.sourcePrioritiesData.sourcePriorities) {
      if (pp.path) result.push(pp.path)
    }
    return result.sort().join('\0')
  })
  return useMemo(() => new Set(joined ? joined.split('\0') : []), [joined])
}

/**
 * Returns a Map from path → Set of configured sourceRefs for that path,
 * as configured via path-level source priorities.
 */
export function useConfiguredSourcesByPath(): Map<string, Set<string>> {
  const serialized = useStore((s) => {
    const entries: string[] = []
    for (const pp of s.sourcePrioritiesData.sourcePriorities) {
      if (pp.path) {
        const pathRefs = pp.priorities.map((p) => p.sourceRef)
        // \x1F (ASCII unit separator) keeps path and refs apart even if a
        // sourceRef ever contains a tab; \0 still separates entries.
        entries.push(`${pp.path}\x1F${pathRefs.join(',')}`)
      }
    }
    return entries.sort().join('\0')
  })
  return useMemo(() => {
    const map = new Map<string, Set<string>>()
    if (!serialized) return map
    for (const entry of serialized.split('\0')) {
      const [path, refs] = entry.split('\x1F')
      map.set(path, new Set(refs ? refs.split(',').filter(Boolean) : []))
    }
    return map
  }, [serialized])
}

/**
 * Returns a Map from path → preferred (first) sourceRef for that path.
 */
export function usePreferredSourceByPath(): Map<string, string> {
  const serialized = useStore((s) => {
    const entries: string[] = []
    for (const pp of s.sourcePrioritiesData.sourcePriorities) {
      if (pp.path && pp.priorities.length > 0 && pp.priorities[0].sourceRef) {
        entries.push(`${pp.path}\x1F${pp.priorities[0].sourceRef}`)
      }
    }
    return entries.sort().join('\0')
  })
  return useMemo(() => {
    const map = new Map<string, string>()
    if (!serialized) return map
    for (const entry of serialized.split('\0')) {
      const [path, ref] = entry.split('\x1F')
      if (path && ref) map.set(path, ref)
    }
    return map
  }, [serialized])
}

export function useGnssSensorsData() {
  return useStore((s) => s.gnssSensorsData)
}

export function usePositionSources() {
  return useStore((s) => s.positionSources)
}

// Detected navigation.position sources that have no sensor row yet.
// The shared definition of "configured" — a row exists for the source,
// regardless of whether its offsets are filled in (the corrector skips
// rows with null offsets) — used by both the Preferences page rows and
// the sidebar warning badge so the two cannot drift.
export function useUnconfiguredGnssSources(): string[] {
  const gnssSensorsData = useGnssSensorsData()
  const positionSources = usePositionSources()
  return useMemo(() => {
    const configuredRefs = new Set(
      gnssSensorsData.sensors.filter((s) => s.$source).map((s) => s.$source)
    )
    // *.ccrp sources are the corrector's own output in 'both' mode —
    // offering them as configurable antennas would invite correcting
    // already-corrected data.
    return positionSources.filter(
      (ref) => !configuredRefs.has(ref) && !ref.endsWith('.ccrp')
    )
  }, [gnssSensorsData, positionSources])
}

export function useDepthSensorsData() {
  return useStore((s) => s.depthSensorsData)
}

export function useDepthSources() {
  return useStore((s) => s.depthSources)
}

// Detected depth sources that have no transducer row yet.
export function useUnconfiguredDepthSources(): string[] {
  const depthSensorsData = useDepthSensorsData()
  const depthSources = useDepthSources()
  return useMemo(() => {
    const configuredRefs = new Set(
      depthSensorsData.sensors.filter((s) => s.$source).map((s) => s.$source)
    )
    return depthSources.filter((ref) => !configuredRefs.has(ref))
  }, [depthSensorsData, depthSources])
}

export * from './types'
