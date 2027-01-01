import { expect } from 'chai'
import { findOrCreateOIDCUser } from '../../src/oidc/oidc-auth'
import { assertSameOIDCIdentity } from '../../src/oidc/user-info'
import {
  ExternalUser,
  ExternalUserService,
  OIDCConfig,
  OIDCError
} from '../../src/oidc/types'

const ISSUER = 'https://auth.example.com'

describe('OIDC user identity', () => {
  describe('assertSameOIDCIdentity', () => {
    const verified = { sub: 'user-a', issuer: ISSUER }

    it('accepts the account that carries the verified identity', () => {
      assertSameOIDCIdentity('skipper', verified, verified)
    })

    it('refuses an account with another identity', () => {
      expect(() =>
        assertSameOIDCIdentity(
          'skipper',
          { sub: 'user-b', issuer: ISSUER },
          verified
        )
      ).to.throw(OIDCError)
    })

    it('refuses an account deleted since the sign-in found it', () => {
      expect(() => assertSameOIDCIdentity('skipper', undefined, verified))
        .to.throw(OIDCError)
        .with.property('code', 'USER_IDENTITY_CHANGED')
    })

    it('refuses a local account without an OIDC identity', () => {
      expect(() =>
        assertSameOIDCIdentity('skipper', undefined, verified)
      ).to.throw(OIDCError)
    })
  })

  describe('findOrCreateOIDCUser', () => {
    const oidcConfig = {
      enabled: true,
      issuer: ISSUER,
      clientId: 'signalk-server',
      clientSecret: 'secret',
      redirectUri: 'https://signalk.local/callback',
      scope: 'openid',
      defaultPermission: 'readwrite',
      autoCreateUsers: true,
      providerName: 'SSO',
      autoLogin: false
    } as OIDCConfig

    const found: ExternalUser = {
      username: 'skipper',
      type: 'readonly',
      providerData: { sub: 'user-a', issuer: ISSUER }
    }

    const userService = (
      updateUser: ExternalUserService['updateUser']
    ): ExternalUserService => ({
      findUserByProvider: async () => ({ ...found }),
      findUserByUsername: async () => null,
      createUser: async () => {},
      updateUser
    })

    const signIn = (service: ExternalUserService) =>
      findOrCreateOIDCUser(
        { sub: 'user-a', email: 'a@example.com', groups: [] },
        oidcConfig,
        { userService: service }
      )

    it('fails the sign-in when the account changed identity meanwhile', async () => {
      const service = userService(async (username) => {
        throw new OIDCError(
          `User ${username} no longer has the OIDC identity that signed in`,
          'USER_IDENTITY_CHANGED'
        )
      })

      let failure: unknown
      await signIn(service).catch((err) => {
        failure = err
      })
      expect((failure as OIDCError).code).to.equal('USER_IDENTITY_CHANGED')
    })

    it('fails the sign-in when the account is deleted between lookup and update', async () => {
      // Kept like the strategy keeps its users: the update looks the account
      // up again and checks its identity against the one that signed in.
      const accounts = new Map([['skipper', { sub: 'user-a', issuer: ISSUER }]])
      const service: ExternalUserService = {
        findUserByProvider: async () => {
          const user = { ...found }
          accounts.delete('skipper')
          return user
        },
        findUserByUsername: async () => null,
        createUser: async () => {},
        updateUser: async (username, updates) => {
          const oidc = updates.providerData?.oidc as
            { sub: string; issuer: string } | undefined
          if (oidc) {
            assertSameOIDCIdentity(username, accounts.get(username), oidc)
          }
        }
      }

      let failure: unknown
      await signIn(service).catch((err) => {
        failure = err
      })
      expect((failure as OIDCError).code).to.equal('USER_IDENTITY_CHANGED')
    })

    it('signs in with the stored account when only saving the update failed', async () => {
      const service = userService(async () => {
        throw new Error('disk full')
      })

      expect((await signIn(service))?.username).to.equal('skipper')
    })
  })
})
