/**
 * Pass / Fail with an exception whose reason asks for it, e.g. Registration
 * (npm run test:exception-result): required, saved, shown everywhere the exception is, and it never
 * changes the score. Reasons that do not ask for it work as before.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   1. Create an empty pouchwale_quality_excresult_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_excresult_test PUSH_DISABLED=1 UPLOAD_DIR=<a scratch folder> npm run test:exception-result
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import sharp from 'sharp'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, auditLogs, checkExceptions, exceptionReasons, plantClosures, qualityChecks, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { readingText } from '../src/lib/validate'
import { addDays, dateKey, startOfDay } from '../src/lib/time'
import { performanceOf } from '../src/services/performance'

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

for (const offset of [-1, 0, 1]) {
  await db.insert(plantClosures).values({ date: dateKey(addDays(new Date(), offset)), type: 'WORKING' }).onConflictDoNothing()
}
const [shift] = await db.insert(shifts).values({ name: 'Result shift', code: 'T-RES', startTime: '00:00', endTime: '23:59' }).returning()
const [activity] = await db.insert(activities).values({ name: 'Result check', code: 'T-RES' }).returning()
const passwordHash = await hashPassword('test-pass')
const mk = async (employeeId: string, role: 'WORKER' | 'SUPER_ADMIN') =>
  (await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role, shiftId: role === 'WORKER' ? shift.id : null }).returning())[0]
const worker = await mk('T-WORKER', 'WORKER')
const WK = signTokens(worker, 'mobile').accessToken
const SA = signTokens(await mk('T-SUPER', 'SUPER_ADMIN'), 'web').accessToken

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
async function call(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
let n = 0
async function newCheck() {
  const now = Date.now()
  const [row] = await db
    .insert(qualityChecks)
    .values({ code: `QC-RES-${++n}`, activityId: activity.id, workerId: worker.id, shiftId: shift.id, module: 'IPQC', scheduledAt: new Date(now - 60_000), windowEndsAt: new Date(now + 30 * 60_000), status: 'DUE' })
    .returning()
  return row
}
/** An exception as the worker app sends it (multipart, a new photo each time). */
async function send(checkId: string, fields: Record<string, string>) {
  const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: (n * 31) % 255, g: Math.floor(Math.random() * 255), b: Date.now() % 255 } } }).jpeg().toBuffer()
  const form = new FormData()
  for (const [k, v] of Object.entries({ photoCapturedAt: new Date().toISOString(), ...fields })) form.append(k, v)
  form.append('photo', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), `p${Date.now()}.jpg`)
  const res = await fetch(`${base}/worker/checks/${checkId}/exception`, { method: 'POST', headers: { authorization: `Bearer ${WK}` }, body: form })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const saved = async (checkId: string) => (await db.select().from(checkExceptions).where(eq(checkExceptions.checkId, checkId)))[0]
const errorOf = (r: { body: { error?: string } | null }) => r.body?.error ?? ''

try {
  // The setting, as the panel saves it.
  const make = (label: string, extra: object) => call(SA, 'POST', '/exception-reasons', { label, requiresJobDetails: false, ...extra })
  const reg = await make('T Registration', { requiresResult: true })
  const plain = await make('T Plain', {})
  const both = await make('T Both', { requiresResult: true, readingLabel: 'Viscosity', readingUnit: 'sec' })
  check('the setting is saved; off unless it is set', reg.body.requiresResult === true && plain.body.requiresResult === false, [reg, plain])
  const [others] = [(await db.select().from(exceptionReasons)).filter((r) => r.requiresResult && !r.label.startsWith('T '))]
  check('the migration turns it on for no reason', others.length === 0, others)
  const kept = await call(SA, 'PUT', `/exception-reasons/${reg.body.id}`, { label: 'T Registration' })
  check('saving without it (older screens) keeps it on', kept.body.requiresResult === true, kept)

  const first = await newCheck()
  const form = await call(WK, 'GET', `/worker/checks/${first.id}`)
  const rule = (label: string) => form.body.exceptionReasonRules?.find((r: { label: string }) => r.label === label)
  check('the worker app gets the rule with the form', rule('T Registration')?.requiresResult === true && rule('T Plain')?.requiresResult === false, form)

  // Required.
  const none = await send(first.id, { reason: 'T Registration' })
  check('without Pass or Fail it is refused, and says how to update the app', none.status === 400 && errorOf(none).startsWith('Choose Pass or Fail for T Registration') && errorOf(none).includes('open it again'), none)
  for (const bad of ['MAYBE', 'pass', '']) check(`"${bad}" is refused`, (await send(first.id, { reason: 'T Registration', result: bad })).status === 400)
  const [still] = await db.select().from(qualityChecks).where(eq(qualityChecks.id, first.id))
  check('refused: the task is still open and nothing is saved', still.status === 'DUE' && !(await saved(first.id)))

  // Saved.
  const fail = await send(first.id, { reason: 'T Registration', result: 'FAIL' })
  check('Fail is saved; the task is an Exception', fail.status === 200 && (await saved(first.id))?.result === 'FAIL', fail)
  const second = await newCheck()
  await send(second.id, { reason: 'T Registration', result: 'PASS' })
  check('Pass is saved', (await saved(second.id))?.result === 'PASS')
  const third = await newCheck()
  const p = await send(third.id, { reason: 'T Plain' })
  check('another reason is sent without it, as before', p.status === 200 && (await saved(third.id))?.result === null, p)
  const fourth = await newCheck()
  await send(fourth.id, { reason: 'T Plain', result: 'FAIL' })
  check('another reason: an answer sent anyway is not kept', (await saved(fourth.id))?.result === null)
  const fifth = await newCheck()
  const noReading = await send(fifth.id, { reason: 'T Both', result: 'FAIL' })
  const bothSent = await send(fifth.id, { reason: 'T Both', result: 'FAIL', readingValue: '21.5' })
  check('a reason may ask for both, and both are needed', noReading.status === 400 && both.status === 201 && bothSent.status === 200, [noReading, bothSent])

  // Shown.
  const detail = await call(SA, 'GET', `/quality-checks/${first.id}`)
  check('task details: Fail', detail.body.exception.reading === 'Fail' && detail.body.exception.result === 'FAIL', detail.body.exception)
  check('task details: Pass', (await call(SA, 'GET', `/quality-checks/${second.id}`)).body.exception.reading === 'Pass')
  check('task details: both', (await call(SA, 'GET', `/quality-checks/${fifth.id}`)).body.exception.reading === 'Fail · Viscosity: 21.5 sec')
  check('task details: nothing for another reason', (await call(SA, 'GET', `/quality-checks/${third.id}`)).body.exception.reading === null)
  const list = (await call(SA, 'GET', '/exceptions')).body
  const rows = Array.isArray(list) ? list : list.items
  check('Exceptions list', rows.some((e: { checkId: string; reading: string; result: string }) => e.checkId === first.id && e.reading === 'Fail' && e.result === 'FAIL'), rows[0])
  const record = await call(WK, 'GET', `/worker/checks/${first.id}/record`)
  check("the worker's own record", record.body.exception.reading === 'Fail' && record.body.exception.result === 'FAIL', record.body.exception)
  const log = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'SUBMIT_EXCEPTION'), eq(auditLogs.entityId, first.code)))
  check('the audit log', (log[0]?.newValue as { result?: string })?.result === 'FAIL', log)
  const pdf = await fetch(`${base}/reports/sharing/preview-pdf?checkIds=${first.id}`, { headers: { authorization: `Bearer ${SA}` } })
  check('the report PDF is made', pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, pdf.status)
  check('a reading alone reads as before', readingText({ readingLabel: 'Viscosity', readingValue: 21.5, readingUnit: 'sec' }) === 'Viscosity: 21.5 sec' && readingText({}) === null)

  // The score.
  const score = await performanceOf(worker.id, { from: startOfDay(addDays(new Date(), -1)), to: addDays(startOfDay(new Date()), 2) })
  check('Fail does not lower the score', score.exceptions === 5 && score.missed === 0 && score.score === 0, score)

  // Turned off again.
  await call(SA, 'PUT', `/exception-reasons/${reg.body.id}`, { label: 'T Registration', requiresResult: false })
  const sixth = await newCheck()
  check('turned off: sent without it; earlier answers stay', (await send(sixth.id, { reason: 'T Registration' })).status === 200 && (await saved(first.id))?.result === 'FAIL')
} catch (err) {
  failed++
  console.error(err)
} finally {
  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  await pool.end()
  process.exit(failed ? 1 : 0)
}
