/**
 * The photo list (GET /api/photos, services/checks.ts listPhotos): photos and videos of checks and
 * exceptions, paging, filters, who may see them, a Manager's scope and test accounts.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   DATABASE_URL=.../pouchwale_quality_photos_test PUSH_DISABLED=1 npm run test:photos
 */
import type { AddressInfo } from 'node:net'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, checkExceptions, departments, media, qualityChecks, rolePermissions, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { addDays, atTime, dateKey, parseDateKey } from '../src/lib/time'

const dbName = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.slice(1)
if (!dbName.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  [${JSON.stringify(detail)}]` : ''}`)
}

const dept = async (name: string) => (await db.insert(departments).values({ name, code: `T-${name}` }).returning())[0]
const [pouch, label] = [await dept('Photo Pouch'), await dept('Photo Label')]
const [type1] = await db.insert(activities).values({ name: 'Photo type 1', code: 'T-PH1' }).returning()
const [type2] = await db.insert(activities).values({ name: 'Photo type 2', code: 'T-PH2' }).returning()
const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, extra: Partial<typeof users.$inferInsert> = {}) =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role: 'WORKER', workerQualityRole: 'QC', ...extra }).returning())[0]
const superAdmin = await mk('T-SUPER', { role: 'SUPER_ADMIN' })
const manager = await mk('T-MANAGER', { role: 'MANAGER', departmentId: pouch.id })
const hod = await mk('T-HOD', { role: 'HOD' })
for (const [role, module] of [['MANAGER', 'reports'], ['HOD', 'performance']] as const)
  await db.insert(rolePermissions).values({ role, module, canView: true }).onConflictDoUpdate({ target: [rolePermissions.role, rolePermissions.module], set: { canView: true } })
for (const module of ['reports', 'checks', 'dashboard'])
  await db.insert(rolePermissions).values({ role: 'HOD', module, canView: false }).onConflictDoUpdate({ target: [rolePermissions.role, rolePermissions.module], set: { canView: false } })
const a = await mk('T-A', { departmentId: pouch.id })
const b = await mk('T-B', { departmentId: label.id })
const test = await mk('T-TEST', { departmentId: pouch.id, isTestAccount: true })

const day = dateKey(addDays(new Date(), -3))
const before = dateKey(addDays(new Date(), -4))
let n = 0
async function add(worker: typeof a, on: string, time: string, status: 'COMPLETED' | 'EXCEPTION' | 'MISSED', files: ('PHOTO' | 'VIDEO')[], extra: Partial<typeof qualityChecks.$inferInsert> = {}) {
  const at = atTime(parseDateKey(on), time)
  const [c] = await db
    .insert(qualityChecks)
    .values({ code: `QC-PH-${++n}`, activityId: type1.id, workerId: worker.id, submittedById: status === 'MISSED' ? null : worker.id, module: 'QC', departmentId: worker.departmentId, scheduledAt: at, windowEndsAt: addDays(at, 1), submittedAt: status === 'MISSED' ? null : at, status, ...extra })
    .returning()
  let target: { checkId: string } | { exceptionId: string } = { checkId: c.id }
  if (status === 'EXCEPTION') target = { exceptionId: (await db.insert(checkExceptions).values({ checkId: c.id, workerId: worker.id, reason: 'Machine stopped' }).returning())[0].id }
  for (const kind of files) {
    const id = ++n
    await db.insert(media).values({ kind, ...target, path: `quality-checks/test/${id}.${kind === 'PHOTO' ? 'jpg' : 'mp4'}`, mimeType: kind === 'PHOTO' ? 'image/jpeg' : 'video/mp4', sizeBytes: 10, sha256: String(id).padStart(64, '0') })
  }
  return c
}
const done = await add(a, day, '10:00', 'COMPLETED', ['VIDEO', 'PHOTO', 'PHOTO'])
const exc = await add(b, day, '11:00', 'EXCEPTION', ['PHOTO', 'PHOTO'], { activityId: type2.id, jobNo: 'PO-77' })
await add(a, day, '12:00', 'MISSED', [])
await add(a, before, '10:00', 'COMPLETED', ['PHOTO'])
await add(test, day, '13:00', 'COMPLETED', ['PHOTO'])

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const token = (u: typeof a) => signTokens(u, 'web').accessToken
const SA = token(superAdmin)
type Photo = { id: string; kind: string; jobNo: string | null; url: string; checkId: string; result: string; workerName: string; activityName: string; takenAt: string; reason: string | null }
async function get(q: Record<string, string>, as = SA) {
  const res = await fetch(`${base}/photos?${new URLSearchParams({ from: day, to: day, ...q })}`, { headers: { authorization: `Bearer ${as}` } })
  return { status: res.status, total: Number(res.headers.get('X-Total-Count')), rows: (res.ok ? await res.json() : []) as Photo[] }
}

try {
  const all = await get({})
  check('check and exception files of the day, no test account', all.total === 5 && all.rows.length === 5 && !all.rows.some((r) => r.workerName === 'T-TEST'), all)
  check('newest check first, photos before videos', all.rows.map((r) => `${r.checkId === exc.id ? 'exc' : 'done'} ${r.kind}`).join() === 'exc PHOTO,exc PHOTO,done PHOTO,done PHOTO,done VIDEO', all.rows.map((r) => r.kind))
  check('no file twice', new Set(all.rows.map((r) => r.id)).size === 5)
  const first = all.rows[0]
  check('who, what, when, result and reason', first.workerName === 'T-B' && first.activityName === 'Photo type 2' && first.result === 'EXCEPTION' && first.reason === 'Machine stopped' && first.takenAt === atTime(parseDateKey(day), '11:00').toISOString(), first)
  check('a signed link, no storage path', /^\/media\/.+[?&]sig=/.test(first.url) && !('path' in first))

  const pages = [await get({ limit: '2' }), await get({ limit: '2', offset: '2' }), await get({ limit: '2', offset: '4' })]
  check('pages: every file once, in the same order, with the full total', pages.flatMap((p) => p.rows.map((r) => r.id)).join() === all.rows.map((r) => r.id).join() && pages.every((p) => p.total === 5))
  check('past the end: nothing, with the total', (await get({ offset: '50' })).rows.length === 0 && (await get({ offset: '50' })).total === 5)

  check('two days', (await get({ from: before })).total === 6)
  check('filter: worker', (await get({ workerId: a.id })).total === 3)
  check('filter: check type', (await get({ activityId: type2.id })).total === 2)
  check('filter: completed', (await get({ result: 'COMPLETED' })).rows.every((r) => r.checkId === done.id))
  check('filter: exceptions', (await get({ result: 'EXCEPTION' })).total === 2)
  check('filter: missed has none', (await get({ result: 'MISSED' })).total === 0)
  for (const [k, v] of [['limit', '0'], ['limit', '101'], ['offset', '-1'], ['workerId', 'x'], ['from', 'bad']]) check(`refused: ${k}=${v}`, (await get({ [k]: v })).status === 400)

  // Score Dashboard: photos or videos only, the PO No., and how many each worker has.
  check('kind: photos only', (await get({ kind: 'PHOTO' })).total === 4 && (await get({ kind: 'PHOTO' })).rows.every((r) => r.kind === 'PHOTO'))
  check('kind: videos only', (await get({ kind: 'VIDEO' })).total === 1 && (await get({ kind: 'VIDEO' })).rows[0].checkId === done.id)
  check('kind: anything else refused', (await get({ kind: 'AUDIO' })).status === 400)
  check('PO No. with each file', all.rows.filter((r) => r.checkId === exc.id).every((r) => r.jobNo === 'PO-77') && all.rows.filter((r) => r.checkId === done.id).every((r) => r.jobNo === null))
  const counts = async (q: Record<string, string>, as = SA) => {
    const res = await fetch(`${base}/photos/counts?${new URLSearchParams({ from: day, to: day, ...q })}`, { headers: { authorization: `Bearer ${as}` } })
    return { status: res.status, workers: (res.ok ? ((await res.json()) as { workers: { workerId: string; photos: number; videos: number }[] }).workers : []) }
  }
  const per = await counts({})
  const of = (w: typeof a) => per.workers.find((x) => x.workerId === w.id)
  check('counts: photos and videos of each worker', of(a)?.photos === 2 && of(a)?.videos === 1 && of(b)?.photos === 2 && of(b)?.videos === 0, per)
  check('counts: no test account', !of(test) && per.workers.length === 2)
  check('counts: same filters as the photos', (await counts({ from: before })).workers.find((x) => x.workerId === a.id)?.photos === 3 && (await counts({ jobNo: 'po-77' })).workers.length === 1)
  check('counts: a Manager sees only their own area', JSON.stringify((await counts({}, token(manager))).workers.map((x) => x.workerId)) === JSON.stringify([a.id]))
  check('counts: Worker Performance alone is refused', (await counts({}, token(hod))).status === 403)
  check('counts: a worker is refused', (await counts({}, token(a))).status === 403)

  // The same checks as /quality-checks, so nobody sees more here than there.
  const list = (await (await fetch(`${base}/quality-checks?from=${day}&to=${day}`, { headers: { authorization: `Bearer ${SA}` } })).json()) as { media: { id: string }[]; exception: { media: { id: string }[] } | null }[]
  const there = list.flatMap((c) => [...c.media, ...(c.exception?.media ?? [])].map((m) => m.id)).sort().join()
  check('the same files as the checks list', there === all.rows.map((r) => r.id).sort().join())

  const mine = await get({}, token(manager))
  check('a Manager sees only their own area', mine.total === 3 && mine.rows.every((r) => r.workerName === 'T-A'), mine)
  check('a Manager cannot ask for another department', (await get({ departmentId: label.id }, token(manager))).status === 403)
  check('a Manager asking for another area\'s worker gets nothing', (await get({ workerId: b.id }, token(manager))).total === 0)
  check('Worker Performance alone does not show photos', (await get({}, token(hod))).status === 403)
  check('a worker is refused', (await get({}, token(a))).status === 403)
  check('not signed in: refused', (await fetch(`${base}/photos`)).status === 401)
} catch (err) {
  failed++
  console.error(err)
} finally {
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
