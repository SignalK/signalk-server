import { NextFunction, Request, Response } from 'express'

// Express 4 writes "everything below this path" as a bare `*` in a string
// route, which Express 5 rejects, and no string route means the same in both.
// A RegExp does, so these build the RegExp Express 4 makes of `<head>*`:
// case-insensitive, the rest in params[0], each `:name` in head one segment.

const PARAM = /:(\w+)/g

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function wildcard(head: string): RegExp {
  const source = head
    .split(PARAM)
    .map((part, i) => (i % 2 === 0 ? escapeRegExp(part) : '([^/]+?)'))
    .join('')
  return new RegExp(`^${source}(.*)$`, 'i')
}

// A RegExp route numbers its params; this names those from head again, so
// the handlers after it in the same route read req.params as they would under
// the string route. A use() middleware is a route of its own.
export function wildcardParams(head: string) {
  const names = Array.from(head.matchAll(PARAM), (m) => m[1])
  return (req: Request, _res: Response, next: NextFunction) => {
    const numbered = req.params as Record<string, string>
    if (names.length > 0 && numbered[names[0]] === undefined) {
      const named: Record<string, string> = { 0: numbered[names.length] }
      names.forEach((name, i) => {
        named[name] = numbered[i]
      })
      req.params = named
    }
    next()
  }
}
