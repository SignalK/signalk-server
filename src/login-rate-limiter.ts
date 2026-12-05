import { ipKeyGenerator } from 'express-rate-limit'

export const LOGIN_RATE_LIMIT_MESSAGE =
  'Too many login attempts from this IP, please try again later'

export interface LoginRateLimiter {
  check(ip: string): { allowed: boolean; retryAfterMs: number }
  dispose(): void
}

interface Entry {
  count: number
  resetTime: number
}

export function createLoginRateLimiter(
  windowMs: number,
  max: number
): LoginRateLimiter {
  const entries = new Map<string, Entry>()

  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [ip, entry] of entries) {
      if (now >= entry.resetTime) {
        entries.delete(ip)
      }
    }
  }, windowMs)
  cleanup.unref()

  return {
    check(ip: string): { allowed: boolean; retryAfterMs: number } {
      const now = Date.now()
      // An IPv6 client can pick a new address from its prefix for every
      // attempt, so it is counted by its /56 like express-rate-limit does.
      const key = ipKeyGenerator(ip)
      let entry = entries.get(key)

      if (!entry || now >= entry.resetTime) {
        entry = { count: 0, resetTime: now + windowMs }
        entries.set(key, entry)
      }

      entry.count++

      if (entry.count > max) {
        return { allowed: false, retryAfterMs: entry.resetTime - now }
      }

      return { allowed: true, retryAfterMs: 0 }
    },
    dispose(): void {
      clearInterval(cleanup)
      entries.clear()
    }
  }
}
