/**
 * List thumbnails on signed evidence links (npm run test:media-thumbnails). Uses a temporary upload
 * folder and an address with no database behind it, so it touches no real photos or records.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import express from 'express'
import sharp from 'sharp'

const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'media-thumbnails-'))
process.env.UPLOAD_DIR = uploads
process.env.DATABASE_URL = 'postgres://127.0.0.1:1/none_test'
process.env.JWT_ACCESS_SECRET ??= 'media-thumbnail-test-secret-0123456789'
process.env.JWT_REFRESH_SECRET ??= 'media-thumbnail-test-secret-9876543210'
const { serveSignedMedia, signedMediaUrl } = await import('../src/lib/mediaLinks')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  [${JSON.stringify(detail)}]` : ''}`)
}

// A 3000 x 2000 photo stored sideways: upright it is 2000 x 3000.
const original = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 30 } } })
  .withMetadata({ orientation: 6 })
  .jpeg({ quality: 85 })
  .toBuffer()
fs.mkdirSync(path.join(uploads, 'quality-checks'))
fs.writeFileSync(path.join(uploads, 'quality-checks', 'photo.jpg'), original)
fs.writeFileSync(path.join(uploads, 'quality-checks', 'broken.jpg'), 'not a picture')
fs.writeFileSync(path.join(uploads, 'quality-checks', 'clip.mp4'), 'video bytes')

const app = express()
serveSignedMedia(app)
const server = app.listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const get = async (url: string) => {
  const res = await fetch(base + url)
  return { status: res.status, type: res.headers.get('content-type') ?? '', cache: res.headers.get('cache-control') ?? '', body: Buffer.from(await res.arrayBuffer()) }
}

try {
  const link = signedMediaUrl('quality-checks/photo.jpg')
  const full = await get(link)
  check('without thumb the full photo is sent', full.status === 200 && full.body.equals(original), full.status)

  const thumb = await get(`${link}&thumb=1`)
  const meta = await sharp(thumb.body).metadata()
  check('thumb=1 sends a JPEG', thumb.status === 200 && thumb.type.startsWith('image/jpeg'), thumb.type)
  check('the longest side is 320 px', Math.max(meta.width ?? 0, meta.height ?? 0) === 320, meta)
  check('the thumbnail is upright', (meta.width ?? 0) < (meta.height ?? 0) && (meta.orientation ?? 1) === 1, meta)
  check('the thumbnail is under a tenth of the photo', thumb.body.length * 10 < original.length, [thumb.body.length, original.length])
  check('the thumbnail stays private', thumb.cache.includes('private'), thumb.cache)

  const other = await get(`${link}&thumb=640`)
  check('other sizes cannot be requested', other.body.equals(original), other.body.length)

  const tampered = await get(`${link.replace(/sig=.{4}/, 'sig=AAAA')}&thumb=1`)
  check('a changed signature is refused', tampered.status === 403, tampered.status)
  const expired = await get(`${signedMediaUrl('quality-checks/photo.jpg', -1200)}&thumb=1`)
  check('an expired link is refused', expired.status === 403, expired.status)
  const otherFile = await get(`${link.replace('photo.jpg', 'clip.mp4')}&thumb=1`)
  check('a link cannot be reused for another file', otherFile.status === 403, otherFile.status)

  const video = await get(`${signedMediaUrl('quality-checks/clip.mp4')}&thumb=1`)
  check('a video is sent as it is', video.status === 200 && video.type.startsWith('video/mp4') && video.body.toString() === 'video bytes', video.type)
  const broken = await get(`${signedMediaUrl('quality-checks/broken.jpg')}&thumb=1`)
  check('an unreadable photo falls back to the file', broken.status === 200 && broken.body.toString() === 'not a picture', broken.status)
  const missing = await get(`${signedMediaUrl('quality-checks/gone.jpg')}&thumb=1`)
  check('a missing photo is 404', missing.status === 404, missing.status)
} finally {
  server.close()
  fs.rmSync(uploads, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
