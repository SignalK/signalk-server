import { expect } from 'chai'
import {
  badgesToIndicators,
  RegistryIndexSchema,
  RegistryPluginDetailSchema
} from '../../dist/appstore/registry.js'
import { Value } from '@sinclair/typebox/value'

describe('appstore/registry schema', () => {
  it('accepts a realistic index document', () => {
    const idx = {
      generated: '2026-04-23T04:46:43.384Z',
      server_version: '2.24.0',
      plugin_count: 2,
      plugins: [
        {
          name: '@signalk/freeboard-sk',
          version: '2.21.0',
          composite_stable: 100,
          badges_stable: ['compatible', 'loads', 'activates', 'tested'],
          test_status: 'passing',
          last_tested: '2026-04-20T04:48:56.389Z',
          installs: true,
          loads: true,
          activates: true,
          providers: []
        },
        {
          name: 'signalk-minimal',
          composite_stable: 50
        }
      ]
    }
    expect(Value.Check(RegistryIndexSchema, idx)).to.equal(true)
  })

  it('accepts a plugin detail document', () => {
    const detail = {
      name: 'advancedwind',
      versions: {
        '2.6.3': {
          'server@stable': {
            installs: true,
            loads: true,
            activates: true,
            composite: 75,
            badges: ['compatible', 'loads', 'activates', 'npm-audit-ok'],
            test_status: 'none'
          }
        }
      }
    }
    expect(Value.Check(RegistryPluginDetailSchema, detail)).to.equal(true)
  })
})

describe('appstore/registry badgesToIndicators', () => {
  it('marks compatible/loads/activates as ok when present', () => {
    const r = badgesToIndicators(
      ['compatible', 'loads', 'activates', 'tested', 'npm-audit-ok'],
      100
    )
    expect(r.score).to.equal(100)
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]))
    expect(byId.compatible.status).to.equal('ok')
    expect(byId.loads.status).to.equal('ok')
    expect(byId.activates.status).to.equal('ok')
    expect(byId.tested.status).to.equal('ok')
    expect(byId.audit.status).to.equal('ok')
  })

  it('replaces loads/activates with an ok webapp check for a webapp', () => {
    const r = badgesToIndicators(['compatible', 'webapp', 'npm-audit-ok'], 75)
    const ids = r.checks.map((c) => c.id)
    expect(ids).to.not.include('loads')
    expect(ids).to.not.include('activates')
    const webapp = r.checks.find((c) => c.id === 'webapp')
    expect(webapp?.status).to.equal('ok')
  })

  it('marks tested as fail when tests-failing badge present', () => {
    const r = badgesToIndicators(['compatible', 'tests-failing'], 50)
    const tested = r.checks.find((c) => c.id === 'tested')
    expect(tested?.status).to.equal('fail')
  })

  it('marks tested as warn when no test badges present', () => {
    const r = badgesToIndicators(['compatible', 'loads', 'activates'], 50)
    const tested = r.checks.find((c) => c.id === 'tested')
    expect(tested?.status).to.equal('warn')
  })

  it('marks audit as fail when audit-critical', () => {
    const r = badgesToIndicators(['compatible', 'audit-critical'], 60)
    const audit = r.checks.find((c) => c.id === 'audit')
    expect(audit?.status).to.equal('fail')
  })

  it('marks audit as warn for moderate/high', () => {
    expect(
      badgesToIndicators(['audit-moderate'], 50).checks.find(
        (c) => c.id === 'audit'
      )?.status
    ).to.equal('warn')
    expect(
      badgesToIndicators(['audit-high'], 50).checks.find(
        (c) => c.id === 'audit'
      )?.status
    ).to.equal('warn')
  })

  it('keeps critical severity when paired with less-severe audit badges', () => {
    // The registry can publish multiple audit-* badges at once. Make
    // sure a plugin carrying both audit-moderate and audit-critical
    // doesn't get its critical finding downgraded to warn by the
    // less-severe branch firing first.
    expect(
      badgesToIndicators(['audit-moderate', 'audit-critical'], 0).checks.find(
        (c) => c.id === 'audit'
      )?.status
    ).to.equal('fail')
    expect(
      badgesToIndicators(
        ['audit-high', 'audit-moderate', 'audit-critical'],
        0
      ).checks.find((c) => c.id === 'audit')?.status
    ).to.equal('fail')
  })

  it('includes has-providers as an ok check when present', () => {
    const r = badgesToIndicators(['compatible', 'has-providers'], 30)
    expect(r.checks.find((c) => c.id === 'has-providers')?.status).to.equal(
      'ok'
    )
  })

  describe('checks that lower the score', () => {
    const clean = [
      'compatible',
      'loads',
      'activates',
      'tested',
      'npm-audit-ok',
      'has-changelog',
      'has-screenshots'
    ]
    const notOk = (badges: string[], lastTested = '2026-12-28T09:11:00.785Z') =>
      badgesToIndicators(badges, 60, lastTested)
        .checks.filter((c) => c.status !== 'ok')
        .map(({ id, status }) => ({ id, status }))

    it('adds nothing when no penalty applies', () => {
      expect(notOk(clean)).to.deep.equal([])
    })

    for (const id of ['changelog', 'screenshots']) {
      it(`warns when has-${id} is absent`, () => {
        const badges = clean.filter((b) => b !== `has-${id}`)
        expect(notOk(badges)).to.deep.equal([{ id, status: 'warn' }])
      })
    }

    for (const [id, status] of [
      ['no-plugin-ci', 'warn'],
      ['legacy-baconjs', 'warn'],
      ['legacy-react', 'warn'],
      ['bundles-plugins', 'warn'],
      ['holds-back-core-deps', 'fail'],
      ['missing-plotter-keyword', 'warn'],
      ['invalid-plotter-manifest', 'warn']
    ]) {
      it(`shows ${id} as ${status}`, () => {
        expect(notOk([...clean, id])).to.deep.equal([{ id, status }])
      })
    }

    it('explains the score of a plugin whose other checks are all green', () => {
      const r = badgesToIndicators(
        [...clean, 'has-providers', 'bundles-plugins', 'no-plugin-ci'],
        60,
        '2026-12-28T09:11:00.785Z'
      )
      expect(r.checks.filter((c) => c.status !== 'ok')).to.deep.equal([
        {
          id: 'no-plugin-ci',
          status: 'warn',
          title: 'Plugin CI',
          subtitle: 'No plugin-ci results found for the published version'
        },
        {
          id: 'bundles-plugins',
          status: 'warn',
          title: 'Bundled plugins',
          subtitle:
            'Installs another App Store plugin or webapp as its own dependency'
        }
      ])
    })

    it('reports a missing changelog and screenshots for a webapp', () => {
      expect(
        notOk(['compatible', 'webapp', 'tested', 'npm-audit-ok'])
      ).to.deep.equal([
        { id: 'changelog', status: 'warn' },
        { id: 'screenshots', status: 'warn' }
      ])
    })

    it('does not report a missing changelog or screenshots for results older than those checks', () => {
      const badges = clean.filter((b) => !b.startsWith('has-'))
      expect(notOk(badges, '2026-03-30T22:12:37.489Z')).to.deep.equal([])
    })

    it('does not report a missing changelog or screenshots when the plugin failed to install', () => {
      const ids = notOk(['broken']).map((c) => c.id)
      expect(ids).to.include('compatible')
      expect(ids).to.not.include('changelog')
      expect(ids).to.not.include('screenshots')
    })
  })

  it('defaults score to 0 when composite is missing', () => {
    const r = badgesToIndicators(['compatible'], undefined)
    expect(r.score).to.equal(0)
  })

  it('handles undefined badges gracefully', () => {
    const r = badgesToIndicators(undefined, 10)
    expect(r.score).to.equal(10)
    expect(r.checks).to.have.length.greaterThan(0)
  })
})

describe('appstore/registry plugin_ci passthrough', () => {
  it('accepts an index entry with plugin_ci status=ok', () => {
    const entry = {
      name: '@signalk/app-dock',
      version: '0.3.2',
      composite_stable: 100,
      plugin_ci: {
        status: 'ok',
        head_sha: '9d951dd54c4bb4d9299ca8c3f4504db7e942f814',
        commit_url:
          'https://github.com/SignalK/app-dock/commit/9d951dd54c4bb4d9299ca8c3f4504db7e942f814',
        workflow_run_url:
          'https://github.com/SignalK/app-dock/actions/runs/24909301821',
        tested_at: '2026-04-24T20:03:53Z',
        workflow_ref: 'refs/heads/master',
        jobs: [
          { platform: 'linux-x64', node: 22, conclusion: 'success' },
          { platform: 'armv7-cerbo', node: 20, conclusion: 'success' }
        ]
      }
    }
    expect(Value.Check(RegistryIndexSchema, { plugins: [entry] })).to.equal(
      true
    )
  })

  it('accepts an index entry with plugin_ci status=no-githead', () => {
    const entry = {
      name: 'p',
      composite_stable: 50,
      plugin_ci: { status: 'no-githead' }
    }
    expect(Value.Check(RegistryIndexSchema, { plugins: [entry] })).to.equal(
      true
    )
  })

  it('accepts plugin_ci status=in-progress with optional tested_at', () => {
    const entry = {
      name: 'p',
      composite_stable: 0,
      plugin_ci: {
        status: 'in-progress',
        head_sha: 'abc',
        workflow_run_url: 'https://github.com/o/r/actions/runs/1'
      }
    }
    expect(Value.Check(RegistryIndexSchema, { plugins: [entry] })).to.equal(
      true
    )
  })

  it('rejects an index entry with an unknown plugin_ci status', () => {
    const entry = {
      name: 'p',
      composite_stable: 50,
      plugin_ci: { status: 'banana' }
    }
    expect(Value.Check(RegistryIndexSchema, { plugins: [entry] })).to.equal(
      false
    )
  })

  it('rejects plugin_ci ok when required fields are missing', () => {
    const entry = {
      name: 'p',
      composite_stable: 50,
      plugin_ci: {
        status: 'ok',
        head_sha: 'x'
        // missing commit_url, workflow_run_url, tested_at, workflow_ref, jobs
      }
    }
    expect(Value.Check(RegistryIndexSchema, { plugins: [entry] })).to.equal(
      false
    )
  })
})
