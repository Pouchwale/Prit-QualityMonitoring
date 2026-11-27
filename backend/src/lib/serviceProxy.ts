import http from 'node:http'
import type { RequestHandler } from 'express'
import { logEvent } from './requestLog'

/**
 * Forwards a request, body streamed as it arrives, to a service on this PC (src/supervisor.ts) and
 * streams its answer back. The API stays the one address phones know (port 4000 / HTTPS 4443); the
 * service checks the sign-in itself. The request id goes along, so both logs show the same id.
 */
export function proxyToService(name: string, port: number): RequestHandler {
  return (req, res) => {
    const headers = { ...req.headers, 'x-request-id': String(res.getHeader('X-Request-Id') ?? ''), 'x-forwarded-for': req.ip ?? '' }
    const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.originalUrl, headers }, (answer) => {
      const out = { ...answer.headers }
      delete out['x-request-id']
      res.writeHead(answer.statusCode ?? 502, out)
      answer.pipe(res)
    })
    upstream.on('error', (err) => {
      logEvent('error', 'service_unreachable', { service: name, error: err.message })
      if (!res.headersSent) {
        res.status(503).json({ error: `The ${name} service is not available. Please try again.`, code: 'SERVICE_UNAVAILABLE' })
      } else res.destroy()
    })
    // The phone went away mid-chunk: let the service keep what arrived (it resumes from there).
    req.on('close', () => {
      if (!req.complete) upstream.destroy()
    })
    req.pipe(upstream)
  }
}
