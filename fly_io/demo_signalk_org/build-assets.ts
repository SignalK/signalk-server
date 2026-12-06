// Builds what the demo image needs and git does not keep: the demo plugins'
// JavaScript, and the large demo assets: the Waddenzee ENC
// as vector MBTiles and in the provider's ENC store, a coastline clipped to
// the area, the land, buoys and beacons of the ENC cells for the radar emulator,
// a grid of their charted depths for the demo boat's sounder, and the Wadden
// Sea tidal streams (Rijkswaterstaat/Deltares DCSM-FM, CC BY 4.0). They land
// in ./assets, laid out like the server's config directory, for the
// Dockerfile to copy.
//
// The ENC conversion runs charts-provider-simple, whose converter is GDAL
// compiled to WebAssembly, in a throwaway Signal K server on this machine,
// so the Fly machine needs no converter. The land, buoys, beacons and depths
// are read from the GeoJSON the conversion keeps of each cell, and the
// restricted areas are cut with the plugin's WebAssembly GDAL: no containers.
//
// Usage: node build-assets.ts [signalk-server version, default latest]
// Needs Node 22.18 or newer, which runs this TypeScript file directly and
// has node:module stripTypeScriptTypes; the release job uses Node 24.

import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const HERE = import.meta.dirname
const BUILD = join(HERE, '.build')
const ASSETS = join(HERE, 'assets')
const PORT = 3999
const BASE = `http://127.0.0.1:${PORT}`
const PLUGIN = `${BASE}/plugins/signalk-charts-provider-simple`

const ENC_SET = 'Waddenzee'
const ENC_STORE = join(
  ASSETS,
  'plugin-config-data',
  'signalk-charts-provider-simple',
  'enc-store'
)
// where charts-provider-simple keeps each converted cell
const ENC_CELL_CACHE = join(
  BUILD,
  'config',
  'plugin-config-data',
  'signalk-charts-provider-simple',
  'chart-set-cache',
  ENC_SET,
  'cells'
)
const ENC_CELLS = Array.from(
  { length: 13 },
  (_, i) => `1R7WAD${String(i + 1).padStart(2, '0')}`
)
const COASTLINE_URL =
  'https://github.com/macjl/signalk-distance-to-shore-world-coastline/releases/download/v2026.06.03-1/world-display-z0-z11-runtime-z12.mbtiles.zip'
const COASTLINE_ZIP_ENTRY = 'world-display-z0-z11-runtime-z12.mbtiles'
const COASTLINE_MAX_ZOOM = 12
const TIDAL_SOURCE = 'utcef_wadden_dcsm_hd'
// west, south, east, north
const AREA = [4.6, 52.8, 5.95, 53.6] as const
// The restricted areas are cut to a wider box than the chart, so zooming
// out still shows the zones around the Wadden Sea
const RESTRICTED_AREAS_BOX = [3.5, 52.5, 7.5, 54.0] as const
const RESTRICTED_AREAS_RELEASES =
  'https://github.com/dirkwa/restricted-areas-data/releases'
const RESTRICTED_AREAS_REGION = 'north-europe'

const CONVERSION_TIMEOUT_MS = 60 * 60 * 1000
const POLL_MS = 10_000
// Bounds each request, its body included, well under every waitFor timeout:
// fetch's own timeouts are minutes, and a trickling body has none
const REQUEST_TIMEOUT_MS = 30_000

const skVersion = process.argv[2]?.replace(/^v/, '') ?? 'latest'

function run(cmd: string, args: string[], cwd = BUILD): void {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function request<T>(
  method: string,
  url: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(url, {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers:
      body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  if (!res.ok)
    throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

function pinnedVersion(name: string): string {
  const pkg = JSON.parse(
    readFileSync(join(HERE, 'config', 'package.json'), 'utf8')
  ) as {
    dependencies: Record<string, string>
  }
  const version = pkg.dependencies[name]
  if (!version) throw new Error(`${name} is not pinned in config/package.json`)
  return version
}

function tileX(lon: number, z: number): number {
  return Math.floor(((lon + 180) / 360) * 2 ** z)
}

function tileY(lat: number, z: number): number {
  const r = (lat * Math.PI) / 180
  return Math.floor(
    ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z
  )
}

async function buildCoastline(): Promise<void> {
  const zip = join(BUILD, 'coastline.zip')
  // about 2 GB: give up when it stalls for a minute or takes half an hour
  run('curl', [
    '-fsSL',
    '--speed-limit',
    '100000',
    '--speed-time',
    '60',
    '--max-time',
    '1800',
    '-o',
    zip,
    COASTLINE_URL
  ])
  run('unzip', ['-o', zip, COASTLINE_ZIP_ENTRY])

  const out = join(ASSETS, 'charts-simple', 'wadden-coastline.mbtiles')
  rmSync(out, { force: true })
  const [west, south, east, north] = AREA
  const db = new DatabaseSync(out)
  db.exec(`ATTACH DATABASE '${join(BUILD, COASTLINE_ZIP_ENTRY)}' AS world`)
  db.exec('CREATE TABLE metadata (name TEXT, value TEXT)')
  db.exec(
    'CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)'
  )
  db.exec(
    'CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row)'
  )
  db.exec('INSERT INTO metadata SELECT name, value FROM world.metadata')
  const setMeta = db.prepare('UPDATE metadata SET value = ? WHERE name = ?')
  setMeta.run(`${west},${south},${east},${north}`, 'bounds')
  setMeta.run(`${(west + east) / 2},${(south + north) / 2},10`, 'center')
  setMeta.run('Distance To Shore Coastline - Wadden Sea', 'name')
  const copy = db.prepare(
    `INSERT INTO tiles SELECT zoom_level, tile_column, tile_row, tile_data FROM world.tiles
     WHERE zoom_level = ? AND tile_column BETWEEN ? AND ? AND tile_row BETWEEN ? AND ?`
  )
  for (let z = 0; z <= COASTLINE_MAX_ZOOM; z++) {
    const last = 2 ** z - 1
    // MBTiles rows count from the south (TMS)
    copy.run(
      z,
      tileX(west, z),
      tileX(east, z),
      last - tileY(south, z),
      last - tileY(north, z)
    )
  }
  db.close()
  rmSync(join(BUILD, COASTLINE_ZIP_ENTRY))
  rmSync(zip)
}

function prepareServer(): string {
  const serverDir = join(BUILD, 'server')
  const configDir = join(BUILD, 'config')
  mkdirSync(serverDir, { recursive: true })
  mkdirSync(join(configDir, 'plugin-config-data'), { recursive: true })
  // Without a package.json of its own npm would install into the repository's
  // package.json and node_modules instead of this directory
  writeFileSync(
    join(serverDir, 'package.json'),
    JSON.stringify({ name: 'demo-asset-server', private: true })
  )
  run(
    'npm',
    ['install', '--no-audit', '--no-fund', `signalk-server@${skVersion}`],
    serverDir
  )
  writeFileSync(
    join(configDir, 'package.json'),
    JSON.stringify({
      name: 'demo-asset-builder',
      private: true,
      dependencies: {
        'signalk-charts-provider-simple': pinnedVersion(
          'signalk-charts-provider-simple'
        ),
        'signalk-tidal-currents': pinnedVersion('signalk-tidal-currents')
      }
    })
  )
  run('npm', ['install', '--no-audit', '--no-fund'], configDir)
  for (const id of [
    'signalk-charts-provider-simple',
    'signalk-tidal-currents'
  ]) {
    writeFileSync(
      join(configDir, 'plugin-config-data', `${id}.json`),
      JSON.stringify({ enabled: true, configuration: {} })
    )
  }
  return configDir
}

let serverExited = false

function startServer(configDir: string): ChildProcess {
  const server = spawn(
    join(BUILD, 'server', 'node_modules', '.bin', 'signalk-server'),
    ['-c', configDir],
    {
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'inherit', 'inherit']
    }
  )
  server.on('exit', (code) => {
    serverExited = true
    if (code !== null && code !== 0)
      console.error(`signalk-server exited with ${code}`)
  })
  return server
}

/** A failure that waiting longer cannot cure */
class BuildFailure extends Error {}

async function waitFor(
  what: string,
  done: () => Promise<boolean>,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (serverExited)
      throw new BuildFailure(`signalk-server exited while waiting for ${what}`)
    try {
      if (await done()) return
    } catch (error) {
      if (error instanceof BuildFailure) throw error
      // not up yet
    }
    await sleep(POLL_MS)
  }
  throw new Error(`timed out waiting for ${what}`)
}

interface CatalogStatus {
  busy: boolean
  status: string
  detail?: { phase: string; sectionLabel?: string }
}

async function convertEnc(configDir: string): Promise<void> {
  const { id } = await request<{ id: string }>(
    'POST',
    `${PLUGIN}/custom-catalogs`,
    { name: ENC_SET }
  )
  await request('PUT', `${PLUGIN}/custom-catalogs/${id}`, {
    selectedUnitIds: ENC_CELLS
  })
  await request('POST', `${PLUGIN}/custom-catalogs/${id}/download-convert`)
  await waitFor(
    'the ENC conversion',
    async () => {
      const s = await request<CatalogStatus>(
        'GET',
        `${PLUGIN}/custom-catalogs/${id}/status`
      )
      console.log(
        `ENC: ${s.detail?.phase ?? s.status} ${s.detail?.sectionLabel ?? ''}`
      )
      if (s.detail?.phase === 'failed')
        throw new BuildFailure('ENC conversion failed')
      return !s.busy && s.status === 'converted'
    },
    CONVERSION_TIMEOUT_MS
  )

  cpSync(
    join(configDir, 'charts-simple', `${ENC_SET}.mbtiles`),
    join(ASSETS, 'charts-simple', `${ENC_SET}.mbtiles`)
  )
  // The provider's ENC store, with its collection records, is where
  // signalk-underkeel reads the cells from
  cpSync(
    join(
      configDir,
      'plugin-config-data',
      'signalk-charts-provider-simple',
      'enc-store'
    ),
    ENC_STORE,
    { recursive: true }
  )
}

type Position = number[]
type Geometry =
  | { type: 'Point'; coordinates: Position }
  | { type: 'MultiPoint'; coordinates: Position[] }
  | { type: 'LineString'; coordinates: Position[] }
  | { type: 'MultiLineString'; coordinates: Position[][] }
  | { type: 'Polygon'; coordinates: Position[][] }
  | { type: 'MultiPolygon'; coordinates: Position[][][] }

interface Feature {
  type: 'Feature'
  geometry: Geometry | null
  properties: Record<string, unknown>
}

// The provider keeps the GeoJSON its WebAssembly GDAL made of each cell's
// layers, `<LAYER>__<cell>.geojson.gz`; soundings come split into points,
// each with its DEPTH. A cell without such objects has no file for them.
function encFeatures(layer: string): Feature[] {
  const features: Feature[] = []
  for (const cell of readdirSync(ENC_CELL_CACHE).sort()) {
    const file = join(
      ENC_CELL_CACHE,
      cell,
      'geojson',
      `${layer}__${cell}.geojson.gz`
    )
    if (!existsSync(file)) continue
    const collection = JSON.parse(
      gunzipSync(readFileSync(file)).toString('utf8')
    ) as { features: Feature[] }
    for (const feature of collection.features) {
      if (feature.geometry) features.push(feature)
    }
  }
  return features
}

function promoteToMulti(geometry: Geometry): Geometry {
  switch (geometry.type) {
    case 'Point':
      return { type: 'MultiPoint', coordinates: [geometry.coordinates] }
    case 'LineString':
      return { type: 'MultiLineString', coordinates: [geometry.coordinates] }
    case 'Polygon':
      return { type: 'MultiPolygon', coordinates: [geometry.coordinates] }
    default:
      return geometry
  }
}

function writeMayaraAsset(name: string, features: Feature[]): void {
  mkdirSync(join(ASSETS, 'mayara'), { recursive: true })
  writeFileSync(
    join(ASSETS, 'mayara', name),
    JSON.stringify({ type: 'FeatureCollection', features })
  )
}

// The radar emulator paints the coast from the land areas (LNDARE) of the
// same ENC cells the chart shows, so its picture matches the chart.
function extractLand(): void {
  const features = encFeatures('LNDARE').map((land): Feature => ({
    type: 'Feature',
    geometry: land.geometry && promoteToMulti(land.geometry),
    properties: { OBJNAM: land.properties.OBJNAM ?? null }
  }))
  if (features.length === 0) throw new BuildFailure('the ENC holds no land')
  writeMayaraAsset('land.geojson', features)
}

interface RestrictedAreasManifest {
  datasetDate: string
  regions: { region: string; assets: { name: string; sha256: string }[] }[]
}

// One tag for the manifest and the dataset, so a release published between
// the two downloads cannot mix them
async function latestRestrictedAreasTag(): Promise<string> {
  const url = `${RESTRICTED_AREAS_RELEASES}/latest`
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(60 * 1000)
  })
  const tag = res.headers
    .get('location')
    ?.match(/\/releases\/tag\/([^/]+)$/)?.[1]
  if (!tag) throw new BuildFailure(`GET ${url}: no release tag (${res.status})`)
  return tag
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) })
  if (!res.ok) throw new BuildFailure(`GET ${url}: ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

interface GdalJs {
  open(file: string): Promise<{ datasets: unknown[] }>
  ogr2ogr(dataset: unknown, options: string[]): Promise<{ local: string }>
  getFileBytes(file: { local: string }): Promise<Uint8Array>
}

// GDAL compiled to WebAssembly, the copy charts-provider-simple brings along
async function loadGdal(): Promise<GdalJs> {
  const require = createRequire(join(BUILD, 'config', 'package.json'))
  const initGdalJs = require('gdal3.js/node.js') as (options: {
    path: string
    useWorker: boolean
  }) => Promise<GdalJs>
  const dist = dirname(require.resolve('gdal3.js/dist/package/gdal3.node.js'))
  return initGdalJs({ path: relative(process.cwd(), dist), useWorker: false })
}

// The whole North Europe dataset takes 400 MB of memory in the plugin; cut
// to the sailing area it is a few MB. The plugin serves the files it finds
// in its data directory when its auto-update is off.
async function extractRestrictedAreas(): Promise<void> {
  const release = `${RESTRICTED_AREAS_RELEASES}/download/${await latestRestrictedAreasTag()}`
  const manifestBytes = await download(`${release}/manifest.json`)
  const manifest = JSON.parse(
    manifestBytes.toString('utf8')
  ) as RestrictedAreasManifest
  const name = `${RESTRICTED_AREAS_REGION}.display.fgb`
  const asset = manifest.regions
    .find((r) => r.region === RESTRICTED_AREAS_REGION)
    ?.assets.find((a) => a.name === name)
  if (!asset)
    throw new BuildFailure(`the restricted areas release has no ${name}`)
  const full = await download(`${release}/${name}`)
  if (createHash('sha256').update(full).digest('hex') !== asset.sha256)
    throw new BuildFailure(`${name} does not match its manifest`)
  writeFileSync(join(BUILD, name), full)
  const target = join(
    ASSETS,
    'plugin-config-data',
    'signalk-restricted-areas',
    'restricted-areas'
  )
  mkdirSync(target, { recursive: true })
  const gdal = await loadGdal()
  const { datasets } = await gdal.open(join(BUILD, name))
  const cut = await gdal.ogr2ogr(datasets[0], [
    '-f',
    'FlatGeobuf',
    '-spat',
    ...RESTRICTED_AREAS_BOX.map(String)
  ])
  writeFileSync(join(target, name), await gdal.getFileBytes(cut))
  // the dataset date shows in the plugin's status and configuration
  writeFileSync(join(target, 'manifest.json'), manifestBytes)
}

const BUOYS = ['BOYLAT', 'BOYCAR', 'BOYSPP', 'BOYISD', 'BOYSAW']
const BEACONS = ['BCNLAT', 'BCNCAR', 'BCNSPP', 'BCNISD', 'BCNSAW']
// S-57 BCNSHP: a stake or pole, and a withy, return little of the radar
const SLENDER_BEACON_SHAPES = new Set([1, 2])

// The emulator echoes the buoys and beacons of the ENC cells; a buoy or a
// solid beacon returns strongly, a stake or withy weakly.
function extractMarks(): void {
  const features: Feature[] = []
  for (const layer of BUOYS) {
    for (const buoy of encFeatures(layer)) {
      features.push({ ...buoy, properties: {} })
    }
  }
  for (const layer of BEACONS) {
    for (const beacon of encFeatures(layer)) {
      const slender = SLENDER_BEACON_SHAPES.has(
        Number(beacon.properties.BCNSHP)
      )
      features.push({ ...beacon, properties: slender ? { echo: 'weak' } : {} })
    }
  }
  if (features.length === 0) throw new BuildFailure('the ENC holds no marks')
  writeMayaraAsset('marks.geojson', features)
}

// The demo boat sounds the chart (demo-director/depth.ts): a grid of
// charted depths over the area, about 50 m a cell. Each cell takes the
// soundings around it, kept within the depth area (DEPARE, DRGARE) it lies
// in, so the depth follows the chart's own bands between soundings.
const DEPTH_GRID_SIZE = { width: 1800, height: 1600 }
const DEPTH_GRID_STEP = {
  lon: (AREA[2] - AREA[0]) / DEPTH_GRID_SIZE.width,
  lat: (AREA[3] - AREA[1]) / DEPTH_GRID_SIZE.height
}
// soundings within about 300 m count towards a cell, the nearest 8 of them
const SOUNDING_RADIUS_DEG = 0.004
const SOUNDINGS_PER_CELL = 8
const NO_DATA = -9999
const NO_DEPTH = -32768

function cellCentre(col: number, row: number): [number, number] {
  return [
    AREA[0] + (col + 0.5) * DEPTH_GRID_STEP.lon,
    AREA[3] - (row + 0.5) * DEPTH_GRID_STEP.lat
  ]
}

// Sets every grid cell whose centre lies inside the polygon (even-odd, so
// holes stay out); a later polygon overwrites an earlier one.
function burnPolygon(grid: Float32Array, rings: Position[][], value: number) {
  const lats = rings.flat().map((p) => p[1])
  const firstRow = Math.max(
    0,
    Math.floor((AREA[3] - Math.max(...lats)) / DEPTH_GRID_STEP.lat - 0.5)
  )
  const lastRow = Math.min(
    DEPTH_GRID_SIZE.height - 1,
    Math.ceil((AREA[3] - Math.min(...lats)) / DEPTH_GRID_STEP.lat - 0.5)
  )
  for (let row = firstRow; row <= lastRow; row++) {
    const lat = cellCentre(0, row)[1]
    const crossings: number[] = []
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [x1, y1] = ring[j]
        const [x2, y2] = ring[i]
        if (y1 > lat !== y2 > lat) {
          crossings.push(x1 + ((lat - y1) / (y2 - y1)) * (x2 - x1))
        }
      }
    }
    crossings.sort((a, b) => a - b)
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = Math.max(
        0,
        Math.ceil((crossings[k] - AREA[0]) / DEPTH_GRID_STEP.lon - 0.5)
      )
      const to = Math.min(
        DEPTH_GRID_SIZE.width - 1,
        Math.floor((crossings[k + 1] - AREA[0]) / DEPTH_GRID_STEP.lon - 0.5)
      )
      for (let col = from; col <= to; col++) {
        grid[row * DEPTH_GRID_SIZE.width + col] = value
      }
    }
  }
}

function polygons(geometry: Geometry): Position[][][] {
  if (geometry.type === 'Polygon') return [geometry.coordinates]
  if (geometry.type === 'MultiPolygon') return geometry.coordinates
  return []
}

function depthValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : NO_DATA
}

// Inverse distance weighting (power 2) of the nearest soundings within the
// radius at each cell centre, NO_DATA where none is that close
function gridSoundings(soundings: Feature[]): Float32Array {
  const buckets = new Map<string, [number, number, number][]>()
  const bucket = (lon: number, lat: number) =>
    `${Math.floor(lon / SOUNDING_RADIUS_DEG)},${Math.floor(lat / SOUNDING_RADIUS_DEG)}`
  for (const sounding of soundings) {
    if (sounding.geometry?.type !== 'Point') continue
    const [lon, lat] = sounding.geometry.coordinates
    const depth = depthValue(sounding.properties.DEPTH)
    if (depth === NO_DATA) continue
    const key = bucket(lon, lat)
    const list = buckets.get(key) ?? []
    list.push([lon, lat, depth])
    buckets.set(key, list)
  }
  const grid = new Float32Array(DEPTH_GRID_SIZE.width * DEPTH_GRID_SIZE.height)
  const near: [number, number][] = []
  for (let row = 0; row < DEPTH_GRID_SIZE.height; row++) {
    for (let col = 0; col < DEPTH_GRID_SIZE.width; col++) {
      const [lon, lat] = cellCentre(col, row)
      const bx = Math.floor(lon / SOUNDING_RADIUS_DEG)
      const by = Math.floor(lat / SOUNDING_RADIUS_DEG)
      near.length = 0
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const [slon, slat, depth] of buckets.get(
            `${bx + dx},${by + dy}`
          ) ?? []) {
            const d2 = (slon - lon) ** 2 + (slat - lat) ** 2
            if (d2 <= SOUNDING_RADIUS_DEG ** 2) near.push([d2, depth])
          }
        }
      }
      let value = NO_DATA
      if (near.length > 0) {
        near.sort((a, b) => a[0] - b[0])
        if (near[0][0] === 0) {
          value = near[0][1]
        } else {
          let weighted = 0
          let weights = 0
          for (const [d2, depth] of near.slice(0, SOUNDINGS_PER_CELL)) {
            weighted += depth / d2
            weights += 1 / d2
          }
          value = weighted / weights
        }
      }
      grid[row * DEPTH_GRID_SIZE.width + col] = value
    }
  }
  return grid
}

// Charted depth of one cell in cm, or NO_DEPTH outside every depth area.
// A depth area without a deeper bound (DRVAL2) only sets the shallowest depth.
function cellDepth(low: number, high: number, sounded: number): number {
  if (low === NO_DATA) return NO_DEPTH
  const bounded = high !== NO_DATA && high >= low
  let depth = sounded === NO_DATA ? (bounded ? (low + high) / 2 : low) : sounded
  depth = Math.max(low, bounded ? Math.min(high, depth) : depth)
  return Math.round(depth * 100)
}

function extractDepths(): void {
  const cells = DEPTH_GRID_SIZE.width * DEPTH_GRID_SIZE.height
  const low = new Float32Array(cells).fill(NO_DATA)
  const high = new Float32Array(cells).fill(NO_DATA)
  for (const area of [...encFeatures('DEPARE'), ...encFeatures('DRGARE')]) {
    if (!area.geometry) continue
    for (const rings of polygons(area.geometry)) {
      burnPolygon(low, rings, depthValue(area.properties.DRVAL1))
      burnPolygon(high, rings, depthValue(area.properties.DRVAL2))
    }
  }
  const sounded = gridSoundings(encFeatures('SOUNDG'))
  const cm = Buffer.alloc(cells * 2)
  let water = 0
  for (let i = 0; i < cells; i++) {
    const depth = cellDepth(low[i], high[i], sounded[i])
    if (depth !== NO_DEPTH) water++
    cm.writeInt16LE(depth, i * 2)
  }
  if (water === 0) throw new BuildFailure('the ENC holds no depth areas')
  const target = join(ASSETS, 'plugin-config-data', 'signalk-demo-director')
  mkdirSync(target, { recursive: true })
  writeFileSync(
    join(target, 'depth-grid.json'),
    JSON.stringify({
      west: AREA[0],
      north: AREA[3],
      dLon: DEPTH_GRID_STEP.lon,
      dLat: DEPTH_GRID_STEP.lat,
      ...DEPTH_GRID_SIZE
    })
  )
  writeFileSync(join(target, 'depth-grid.bin.gz'), gzipSync(cm, { level: 9 }))
}

interface DownloadJob {
  state: 'queued' | 'active' | 'done' | 'error'
  error?: string
}

async function downloadTidalCurrents(configDir: string): Promise<void> {
  const dataDir = join(
    configDir,
    'plugin-config-data',
    'signalk-tidal-currents'
  )
  const downloads = `${BASE}/plugins/signalk-tidal-currents/downloads`
  const { id } = await request<{ id: string }>('POST', downloads, {
    sourceId: TIDAL_SOURCE
  })
  await waitFor(
    'the tidal current dataset',
    async () => {
      const job = await request<DownloadJob>('GET', `${downloads}/${id}`)
      if (job.state === 'error')
        throw new BuildFailure(`tidal current download failed: ${job.error}`)
      return job.state === 'done'
    },
    5 * 60 * 1000
  )
  const target = join(ASSETS, 'plugin-config-data', 'signalk-tidal-currents')
  cpSync(join(dataDir, 'utcef'), join(target, 'utcef'), { recursive: true })
  cpSync(
    join(dataDir, 'install-manifest.json'),
    join(target, 'install-manifest.json')
  )
}

// The server loads plugins from node_modules, where Node does not strip types
function buildPlugin(name: string): void {
  const dir = join(HERE, name)
  for (const file of readdirSync(dir)) {
    if (
      !file.endsWith('.ts') ||
      file.endsWith('.d.ts') ||
      file.endsWith('.test.ts')
    )
      continue
    const source = readFileSync(join(dir, file), 'utf8')
    writeFileSync(
      join(dir, file.replace(/\.ts$/, '.js')),
      stripTypeScriptTypes(source).replace(/(from '\.\/[\w-]+)\.ts'/g, "$1.js'")
    )
  }
}

buildPlugin('demo-director')
buildPlugin('boat-systems')
rmSync(BUILD, { recursive: true, force: true })
rmSync(ASSETS, { recursive: true, force: true })
mkdirSync(BUILD, { recursive: true })
mkdirSync(join(ASSETS, 'charts-simple'), { recursive: true })

await buildCoastline()
const configDir = prepareServer()
const server = startServer(configDir)
try {
  await waitFor(
    'signalk-server',
    async () =>
      (
        await fetch(`${BASE}/signalk`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
      ).ok,
    5 * 60 * 1000
  )
  await waitFor(
    'charts-provider-simple',
    async () =>
      (
        await fetch(`${PLUGIN}/custom-catalogs`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
      ).ok,
    5 * 60 * 1000
  )
  await convertEnc(configDir)
  await downloadTidalCurrents(configDir)
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve))
    server.kill('SIGINT')
    await exited
  }
}
// Runs synchronously for a while, blocking the event loop, so it runs once
// the server has stopped: a blocked loop misses the server closing an idle
// keep-alive socket, and the next request would fail on it
extractLand()
extractMarks()
extractDepths()
await extractRestrictedAreas()
rmSync(BUILD, { recursive: true, force: true })
console.log(`assets ready in ${ASSETS}`)
