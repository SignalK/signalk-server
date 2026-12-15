import { NextFunction, Request, Response } from 'express'
import { SERVERROUTESPREFIX } from './constants'

/**
 * Policy for the server's own API responses. They are data (JSON, images,
 * downloads) and never pages, so a browser that opens one directly must not
 * run it as a document on the server's origin, where a script would act with
 * the viewer's session. Browsers still show JSON, text and images under it,
 * and fetch() and <img> are not affected.
 */
export const API_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox"

export const API_PATH_PREFIXES = ['/signalk', SERVERROUTESPREFIX]

// Pages below the API prefixes: the AsyncAPI viewer, and everything below
// the path plugins mount their routes on, which may be pages of their own.
// Lowercase and without a trailing slash, as Express matches routes.
const PAGE_PATHS = new Set([
  `${SERVERROUTESPREFIX}/asyncapi/docs`.toLowerCase()
])
const PAGE_PATH_PREFIX = `${SERVERROUTESPREFIX}/plugins/`.toLowerCase()
const TRAILING_SLASH = /\/$/

export function apiContentSecurityPolicy(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const path = (req.baseUrl + req.path).toLowerCase()
  if (
    !PAGE_PATHS.has(path.replace(TRAILING_SLASH, '')) &&
    !path.startsWith(PAGE_PATH_PREFIX)
  ) {
    res.setHeader('Content-Security-Policy', API_CONTENT_SECURITY_POLICY)
  }
  next()
}
