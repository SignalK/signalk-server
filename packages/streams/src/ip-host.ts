import { isIP } from 'net'

// Users enter an IPv6 address with or without the brackets a URL needs.
// Sockets and http.request want it bare, URLs want it bracketed.
export function bareHost(host: string): string {
  const trimmed = host.trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed
}

export function urlHost(host: string): string {
  const bare = bareHost(host)
  return isIP(bare) === 6 ? `[${bare}]` : bare
}
