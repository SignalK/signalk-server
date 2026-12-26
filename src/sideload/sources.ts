/**
 * Where side-loaded packages come from. A source resolves a reference to
 * the package archive it currently offers and downloads it.
 *
 * When adding a source type:
 * 1. Add its reference to SourceRef
 * 2. Implement PackageSource and register it in `sources`
 * 3. Add its input to the Admin UI side-load dialog
 */

// Limits silence, not the whole transfer: a boat's link can be slow
const IDLE_TIMEOUT_MS = 60_000
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024

export interface GithubSourceRef {
  type: 'github'
  repo: string
}

export type SourceRef = GithubSourceRef

export interface Release {
  /** Changes whenever the source offers different bytes */
  assetId: string
  url: string
}

export interface PackageSource<Ref extends SourceRef> {
  latestRelease(ref: Ref): Promise<Release>
  download(release: Release): Promise<Buffer>
}

// "owner/repo": GitHub owners are alphanumerics and hyphens, repository
// names also allow dots and underscores.
// Input: "octocat/signalk-anchor.watch"
const GITHUB_REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

export function parseSourceRef(repo: unknown): SourceRef {
  if (typeof repo !== 'string' || !GITHUB_REPO_PATTERN.test(repo)) {
    throw new Error('Expected a GitHub repository as owner/repo')
  }
  return { type: 'github', repo }
}

interface GithubReleaseResponse {
  assets?: Array<{
    id: number
    name: string
    browser_download_url: string
  }>
}

async function fetchOk(
  url: string,
  accept: string,
  signal: AbortSignal = AbortSignal.timeout(IDLE_TIMEOUT_MS)
): Promise<Response> {
  const response = await fetch(url, { headers: { Accept: accept }, signal })
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`)
  }
  return response
}

async function readCapped(
  response: Response,
  onProgress: () => void
): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body!.getReader()
  for (;;) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    onProgress()
    size += chunk.length
    if (size > MAX_ARCHIVE_BYTES) {
      await reader.cancel()
      throw new Error(`Package is larger than ${MAX_ARCHIVE_BYTES} bytes`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const github: PackageSource<GithubSourceRef> = {
  // releases/latest never returns drafts or pre-releases
  async latestRelease({ repo }) {
    const response = await fetchOk(
      `https://api.github.com/repos/${repo}/releases/latest`,
      'application/vnd.github+json'
    )
    const { assets = [] } = (await response.json()) as GithubReleaseResponse
    const archives = assets.filter((asset) => asset.name.endsWith('.tgz'))
    if (archives.length !== 1) {
      throw new Error(
        `The latest release of ${repo} must have exactly one .tgz asset, found ${archives.length}`
      )
    }
    return {
      assetId: String(archives[0].id),
      url: archives[0].browser_download_url
    }
  },

  async download({ url }) {
    const controller = new AbortController()
    const idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    try {
      const response = await fetchOk(
        url,
        'application/octet-stream',
        controller.signal
      )
      return await readCapped(response, () => idle.refresh())
    } finally {
      clearTimeout(idle)
    }
  }
}

export const sources: {
  [T in SourceRef['type']]: PackageSource<Extract<SourceRef, { type: T }>>
} = { github }
