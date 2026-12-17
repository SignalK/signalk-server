import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  buildLocalAssetUrl,
  buildLocalAssetUrls,
  getInstalledServedRoot,
  packageNameIs
} from '../../dist/appstore/local-assets'
import { WEB_MOUNT_KEYWORDS } from '../../dist/interfaces/webapps'

// buildLocalAssetUrl stats the filesystem when a served root is known,
// so the existence-dependent cases need real files on disk.
let tmpRoot: string

function makeFile(relative: string): void {
  const full = path.join(tmpRoot, relative)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, 'x')
}

describe('appstore/local-assets', () => {
  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-local-assets-'))
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  describe('buildLocalAssetUrl', () => {
    it('builds a URL under the package mount', async () => {
      expect(await buildLocalAssetUrl('pkg', 'icon.png', undefined)).to.equal(
        '/pkg/icon.png'
      )
    })

    it('strips a leading ./', async () => {
      expect(
        await buildLocalAssetUrl('pkg', './docs/icon.png', undefined)
      ).to.equal('/pkg/docs/icon.png')
    })

    it('passes absolute http(s) URLs through untouched', async () => {
      expect(
        await buildLocalAssetUrl('pkg', 'https://example.com/i.png', undefined)
      ).to.equal('https://example.com/i.png')
      expect(
        await buildLocalAssetUrl('pkg', '//example.com/i.png', undefined)
      ).to.equal('//example.com/i.png')
    })

    it('passes data: URLs through untouched', async () => {
      expect(
        await buildLocalAssetUrl('pkg', 'data:image/png;base64,AAAA', undefined)
      ).to.equal('data:image/png;base64,AAAA')
      expect(
        await buildLocalAssetUrl('pkg', 'DATA:image/png;base64,AAAA', undefined)
      ).to.equal('DATA:image/png;base64,AAAA')
    })

    it('returns undefined for empty or non-string paths', async () => {
      expect(await buildLocalAssetUrl('pkg', '', undefined)).to.be.undefined
      expect(await buildLocalAssetUrl('pkg', undefined, undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', 42, undefined)).to.be.undefined
    })

    // A hostile or buggy plugin controls declaredPath via its own
    // package.json, so escaping the mount must not be possible.
    it('rejects a server-absolute path', async () => {
      expect(await buildLocalAssetUrl('pkg', '/admin', undefined)).to.be
        .undefined
    })

    it('rejects parent-directory traversal', async () => {
      expect(await buildLocalAssetUrl('pkg', '../foo.png', undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', './../foo.png', undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', 'a/../../foo.png', undefined)).to
        .be.undefined
    })

    it('rejects percent-encoded traversal', async () => {
      expect(await buildLocalAssetUrl('pkg', '%2e%2e/admin', undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', '%2e%2e%2fadmin', undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', '%2fadmin', undefined)).to.be
        .undefined
    })

    // path.join resolves "..\" as traversal on Windows, so a backslash
    // path would stat outside servedRoot during the existence check.
    it('rejects backslash paths', async () => {
      expect(await buildLocalAssetUrl('pkg', '..\\secret.png', undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrl('pkg', 'a\\..\\b.png', undefined)).to.be
        .undefined
    })

    it('rejects percent-encoded backslash paths', async () => {
      expect(await buildLocalAssetUrl('pkg', '..%5csecret.png', undefined)).to
        .be.undefined
      expect(await buildLocalAssetUrl('pkg', '%2e%2e%5csecret.png', undefined))
        .to.be.undefined
    })

    it('rejects malformed percent-encoding', async () => {
      expect(await buildLocalAssetUrl('pkg', '%E0%A4%A.png', undefined)).to.be
        .undefined
    })

    it('allows ".." inside a path segment name', async () => {
      expect(
        await buildLocalAssetUrl('pkg', 'a..b/icon.png', undefined)
      ).to.equal('/pkg/a..b/icon.png')
    })

    it('drops paths whose target is missing under the served root', async () => {
      expect(await buildLocalAssetUrl('pkg', 'missing.png', tmpRoot)).to.be
        .undefined
    })

    it('keeps paths whose target exists under the served root', async () => {
      makeFile('icon.png')
      expect(await buildLocalAssetUrl('pkg', 'icon.png', tmpRoot)).to.equal(
        '/pkg/icon.png'
      )
    })
  })

  describe('getInstalledServedRoot', () => {
    it('returns undefined without a package location', async () => {
      expect(await getInstalledServedRoot('pkg', undefined)).to.be.undefined
    })

    it('prefers public/ when it exists', async () => {
      makeFile('pkg/public/index.html')
      expect(await getInstalledServedRoot('pkg', tmpRoot)).to.equal(
        path.join(tmpRoot, 'pkg', 'public')
      )
    })

    it('falls back to the package root without public/', async () => {
      makeFile('pkg/index.html')
      expect(await getInstalledServedRoot('pkg', tmpRoot)).to.equal(
        path.join(tmpRoot, 'pkg')
      )
    })

    // The webapps mount tests `<pkg>/public/`, which a regular file named
    // public fails, so the served root stays at the package root.
    it('ignores a regular file named public', async () => {
      makeFile('pkg/public')
      expect(await getInstalledServedRoot('pkg', tmpRoot)).to.equal(
        path.join(tmpRoot, 'pkg')
      )
    })
  })

  describe('buildLocalAssetUrls', () => {
    const keywords = ['signalk-webapp']

    it('returns undefined when the package declares no signalk block', async () => {
      expect(await buildLocalAssetUrls('pkg', { keywords }, undefined)).to.be
        .undefined
      expect(await buildLocalAssetUrls('pkg', undefined, undefined)).to.be
        .undefined
    })

    it('returns undefined when nothing usable is declared', async () => {
      expect(
        await buildLocalAssetUrls('pkg', { keywords, signalk: {} }, undefined)
      ).to.be.undefined
    })

    it('returns undefined for a plugin the server does not mount', async () => {
      makeFile('pkg/icon.svg')
      expect(
        await buildLocalAssetUrls(
          'pkg',
          {
            keywords: ['signalk-node-server-plugin'],
            signalk: { appIcon: './icon.svg' }
          },
          tmpRoot
        )
      ).to.be.undefined
      expect(
        await buildLocalAssetUrls(
          'pkg',
          { signalk: { appIcon: './icon.svg' } },
          tmpRoot
        )
      ).to.be.undefined
    })

    it('builds URLs for every mounted package kind', async () => {
      for (const keyword of Object.values(WEB_MOUNT_KEYWORDS)) {
        const result = await buildLocalAssetUrls(
          'pkg',
          {
            keywords: ['signalk-node-server-plugin', keyword],
            signalk: { appIcon: 'icon.png' }
          },
          undefined
        )
        expect(result?.appIcon, keyword).to.equal('/pkg/icon.png')
      }
    })

    it('builds the appIcon URL', async () => {
      const result = await buildLocalAssetUrls(
        'pkg',
        { keywords, signalk: { appIcon: './icon.png' } },
        undefined
      )
      expect(result?.appIcon).to.equal('/pkg/icon.png')
    })

    it('ignores an absolute appIcon but keeps absolute screenshots', async () => {
      for (const appIcon of [
        'https://example.com/icon.png',
        '//example.com/icon.png',
        'data:image/svg+xml,<svg/>',
        'DATA:image/svg+xml,<svg/>'
      ]) {
        const result = await buildLocalAssetUrls(
          'pkg',
          {
            keywords,
            signalk: { appIcon, screenshots: ['https://example.com/s.png'] }
          },
          undefined
        )
        expect(result?.appIcon, appIcon).to.equal(undefined)
        expect(result?.screenshots, appIcon).to.deep.equal([
          'https://example.com/s.png'
        ])
      }
    })

    it('builds screenshot URLs and drops unusable entries', async () => {
      const result = await buildLocalAssetUrls(
        'pkg',
        {
          keywords,
          signalk: { screenshots: ['a.png', '../escape.png', '', 7] }
        },
        undefined
      )
      expect(result?.screenshots).to.deep.equal(['/pkg/a.png'])
    })

    it('resolves against the installed public/ directory', async () => {
      makeFile('pkg/public/icon.png')
      const result = await buildLocalAssetUrls(
        'pkg',
        {
          keywords,
          signalk: { appIcon: 'icon.png', screenshots: ['nope.png'] }
        },
        tmpRoot
      )
      expect(result?.appIcon).to.equal('/pkg/icon.png')
      expect(result?.screenshots).to.deep.equal([])
    })
  })

  describe('packageNameIs', () => {
    it('matches by package name', async () => {
      const entries = [{ package: { name: 'a' } }, { package: { name: 'b' } }]
      expect(entries.find(packageNameIs('b'))).to.equal(entries[1])
      expect(entries.find(packageNameIs('missing'))).to.be.undefined
    })
  })
})
