import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import type { RequestHandler, Response } from 'express'

/**
 * gzip with Node's own zlib (no extra package). Phones on the factory Wi-Fi download JSON lists and
 * the web apps' scripts several times smaller; Android's network stack and every browser unpack it
 * on their own. Photos and videos are already compressed and are never touched.
 */

const acceptsGzip = (header: unknown) => /\bgzip\b/.test(String(header ?? ''))

/** Below this a JSON answer is sent as it is: gzip would gain nothing. */
const MIN_JSON_BYTES = 1024

/** JSON answers of the API (res.json) over 1 KB are sent gzipped to clients that accept it. */
export const gzipJson: RequestHandler = (req, res, next) => {
  if (!acceptsGzip(req.headers['accept-encoding'])) return next()
  const json = res.json.bind(res)
  res.json = ((body: unknown) => {
    const text = JSON.stringify(body)
    if (text === undefined || Buffer.byteLength(text) < MIN_JSON_BYTES) return json(body)
    res.vary('Accept-Encoding')
    if (!res.get('Content-Type')) res.type('application/json; charset=utf-8')
    zlib.gzip(text, { level: 6 }, (err, buf) => {
      if (res.headersSent) return
      if (err) {
        res.send(text)
        return
      }
      res.setHeader('Content-Encoding', 'gzip')
      res.send(buf)
    })
    return res
  }) as typeof res.json
  next()
}

/** Text files of a built web app (scripts, styles, fonts) worth compressing. */
const COMPRESSIBLE = /\.(js|mjs|css|json|svg|txt|map|ttf|otf|webmanifest)$/i
const MAX_CACHED_BYTES = 20 * 1048576

/**
 * Serves a built web app's text files gzipped (before express.static, which still serves anything
 * else and clients without gzip). Each file is compressed once and kept until it changes on disk.
 */
export function gzipStatic(dir: string, setHeaders?: (res: Response, file: string) => void): RequestHandler {
  const root = path.resolve(dir)
  const cache = new Map<string, { mtimeMs: number; size: number; gz: Buffer }>()
  return async (req, res, next) => {
    try {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !acceptsGzip(req.headers['accept-encoding'])) return next()
      let rel: string
      try {
        rel = decodeURIComponent(req.path)
      } catch {
        return next()
      }
      if (!COMPRESSIBLE.test(rel)) return next()
      const file = path.resolve(root, `.${rel}`)
      if (!file.startsWith(root + path.sep)) return next()
      const stat = await fsp.stat(file).catch(() => null)
      if (!stat?.isFile() || stat.size > MAX_CACHED_BYTES) return next()
      let hit = cache.get(file)
      if (!hit || hit.mtimeMs !== stat.mtimeMs || hit.size !== stat.size) {
        const data = await fsp.readFile(file)
        const packed = await new Promise<Buffer>((resolve, reject) => zlib.gzip(data, { level: 9 }, (err, out) => (err ? reject(err) : resolve(out))))
        hit = { mtimeMs: stat.mtimeMs, size: stat.size, gz: packed }
        cache.set(file, hit)
      }
      res.type(path.extname(file))
      res.vary('Accept-Encoding')
      res.setHeader('Content-Encoding', 'gzip')
      res.setHeader('Content-Length', String(hit.gz.length))
      res.setHeader('Last-Modified', stat.mtime.toUTCString())
      setHeaders?.(res, file)
      if (req.method === 'HEAD') return res.end()
      res.end(hit.gz)
    } catch (err) {
      next(err)
    }
  }
}
