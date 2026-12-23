import type { IRouter, Request, Response } from 'express'

export type RouteHandler = (req: Request, res: Response) => unknown

/**
 * Records the routes registered on it, keyed `METHOD path`, so a test can
 * call a handler without an HTTP server.
 */
export class FakeRouter {
  readonly routes = new Map<string, RouteHandler>()

  get(route: string, handler: RouteHandler) {
    this.routes.set(`GET ${route}`, handler)
  }
  post(route: string, handler: RouteHandler) {
    this.routes.set(`POST ${route}`, handler)
  }
  put(route: string, handler: RouteHandler) {
    this.routes.set(`PUT ${route}`, handler)
  }

  asRouter(): IRouter {
    return this as unknown as IRouter
  }
}

/** What a route replied: the status it set and the body it sent. */
export interface Reply {
  status: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any
}

export interface CallOptions {
  params?: Record<string, string>
  query?: Record<string, unknown>
  body?: unknown
  skPrincipal?: { identifier: string }
}

/** Call a registered route, waiting for the reply it sends. */
export async function callRoute(
  router: FakeRouter,
  route: string,
  options: CallOptions = {}
): Promise<Reply> {
  const handler = router.routes.get(route)
  if (!handler) {
    throw new Error(
      `no route ${route}; registered: ${Array.from(router.routes.keys()).join(', ')}`
    )
  }

  let settle: (reply: Reply) => void = () => {}
  const replied = new Promise<Reply>((resolve) => {
    settle = resolve
  })
  let status = 200
  const res = {
    status(code: number) {
      status = code
      return this
    },
    json(body: unknown) {
      settle({ status, body })
      return this
    }
  }
  const [method, path] = route.split(' ')
  const req = {
    method,
    path,
    params: options.params ?? {},
    query: options.query ?? {},
    body: options.body,
    skPrincipal: options.skPrincipal
  }
  await handler(req as unknown as Request, res as unknown as Response)
  return replied
}
