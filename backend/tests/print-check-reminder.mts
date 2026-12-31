/**
 * Print check done any time with a reminder (never Missed), and Registration every 10 minutes with a
 * photo and a video (npm run test:print-check-reminder).
 *
 * Needs a copy of the live database whose name ends in "_test", migrated; the API runs in this process.
 *   DATABASE_URL=.../<copy>_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:print-check-reminder
 * Run between 04:00 and 20:00 plant time.
 */
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm'
import sharp from 'sharp'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, machineActivities, machines, media, qualityChecks, schedules, settings, shifts, users } from '../src/db/schema'
import { hashPassword, signTokens } from '../src/lib/auth'
import { MINUTE, dateKey, minutesOfDay } from '../src/lib/time'
import { prepareChecks } from '../src/services/checkGenerator'
import { notifyDueChecks, voiceMessage } from '../src/services/notifications'

if (!new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.endsWith('_test') || !process.env.UPLOAD_DIR) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test) and UPLOAD_DIR an empty temp folder.')
  process.exit(2)
}
let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok ? `  [${JSON.stringify(detail)}]` : ''}`)
}

// ------------------------------------------------------------------ the alert's words
for (const language of ['en', 'hi', 'gu'] as const) {
  const say = (minutes: number | null) => voiceMessage({ module: 'IPQC', activityName: 'Printing', minutes }, language)
  check(`${language}: a reminder names no time limit, a check does`, /10/.test(say(10)) && !/\d|null/.test(say(null)), [say(10), say(null)])
}

// ------------------------------------------------------------------ setup
const now = new Date()
const at = (minutes: number) => new Date(Math.floor(now.getTime() / MINUTE) * MINUTE + minutes * MINUTE)
const hhmm = (d: Date) => `${String(Math.floor(minutesOfDay(d) / 60)).padStart(2, '0')}:${String(minutesOfDay(d) % 60).padStart(2, '0')}`
const [start, end] = [at(-100), at(180)]
if (dateKey(start) !== dateKey(now) || dateKey(end) !== dateKey(now)) {
  console.error('Run this between 04:00 and 20:00 plant time.')
  process.exit(2)
}
const stamp = Date.now() % 1_000_000
const types = await db.select().from(activities).where(inArray(activities.code, ['POUCH-PRINTING-IPQC', 'POUCH-REGISTRATION-IPQC']))
const printing = types.find((a) => a.code === 'POUCH-PRINTING-IPQC')!
const registration = types.find((a) => a.code === 'POUCH-REGISTRATION-IPQC')!
check('Printing is a reminder, Registration is a normal check', printing.reminderOnly && !registration.reminderOnly, types)
const live = await db.select().from(schedules).where(and(inArray(schedules.activityId, [printing.id, registration.id]), eq(schedules.isActive, true)))
const of = (id: string) => live.filter((s) => s.activityId === id)
check(
  'every worker with Printing has Registration every 10 minutes, on the same shift',
  of(printing.id).length > 0 && of(printing.id).every((p) => of(registration.id).some((r) => r.workerId === p.workerId && r.shiftId === p.shiftId && r.intervalMinutes === 10)),
  [of(printing.id).length, of(registration.id).length]
)

const [like] = await db.select().from(users).where(and(eq(users.workerQualityRole, 'IPQC'), eq(users.role, 'WORKER'), isNotNull(users.departmentId)))
const [shift] = await db.insert(shifts).values({ name: 'PC test shift', code: `PC-${stamp}`, startTime: hhmm(start), endTime: hhmm(end), graceMinutes: 10 }).returning()
// The company Wi-Fi rule holds alerts for a worker with no phone on it: off for this test.
await db.delete(settings).where(eq(settings.key, 'wifiAlertRule'))
const passwordHash = await hashPassword('test-pass')
const worker = async (n: string) => {
  const [w] = await db.insert(users).values({ employeeId: `PC${n}${stamp}`, name: `Print Test ${n}`, passwordHash, role: 'WORKER', workerQualityRole: 'IPQC', shiftId: shift.id, departmentId: like.departmentId }).returning()
  for (const [a, minutes] of [[printing, 30], [registration, 10]] as const) {
    await db.insert(schedules).values({ activityId: a.id, shiftId: shift.id, workerId: w.id, module: 'IPQC', intervalMinutes: minutes, departmentId: like.departmentId, updatedAt: at(-1440) })
  }
  return w
}
const w = await worker('A')
const T = signTokens(w).accessToken
const [machine] = await db
  .select({ id: machines.id })
  .from(machines)
  .innerJoin(machineActivities, and(eq(machineActivities.machineId, machines.id), eq(machineActivities.activityId, printing.id)))
  .where(eq(machines.name, 'AKO 520'))

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const call = async (method: string, path: string, body?: FormData) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${T}` }, body })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const rowsOf = (activityId: string) => db.select().from(qualityChecks).where(and(eq(qualityChecks.workerId, w.id), eq(qualityChecks.activityId, activityId))).orderBy(asc(qualityChecks.scheduledAt))
const openOf = async (activityId: string) => (await rowsOf(activityId)).filter((r) => r.status === 'PENDING' || r.status === 'DUE')
const photo = () => sharp(randomBytes(64 * 48 * 3), { raw: { width: 64, height: 48, channels: 3 } }).resize(320, 240).jpeg().toBuffer()
/** The start of an MP4 file, then random bytes: every video is a new one. */
const video = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.from([0, 0, 0, 0]), Buffer.from('mp42isom'), randomBytes(4000)])
const submit = async (id: string, skip?: 'photo' | 'video') => {
  const form = (await call('GET', `/worker/checks/${id}`)).json
  const data = new FormData()
  data.append('itemCode', 'FGPO123')
  data.append('jobNo', 'PO-1')
  data.append('machineId', machine.id)
  const values: unknown[] = []
  const evidence: unknown[] = []
  for (const p of form.parameters) {
    const value = p.type === 'PASS_FAIL' ? 'PASS' : p.type === 'NUMBER' ? '20' : null
    if (value) values.push({ parameterId: p.id, value })
    if (p.requirePhoto && skip !== 'photo') {
      data.append(`photo:${p.id}`, new Blob([new Uint8Array(await photo())], { type: 'image/jpeg' }), 'p.jpg')
      evidence.push({ field: `photo:${p.id}`, capturedAt: new Date().toISOString() })
    }
    if (p.requireVideo && skip !== 'video') {
      data.append(`video:${p.id}`, new Blob([new Uint8Array(video())], { type: 'video/mp4' }), 'v.mp4')
      evidence.push({ field: `video:${p.id}`, capturedAt: new Date().toISOString(), durationSeconds: 12 })
    }
  }
  data.append('values', JSON.stringify(values))
  data.append('evidence', JSON.stringify(evidence))
  return { form, ...(await call('POST', `/worker/checks/${id}/submit`, data)) }
}
const today = async () => (await call('GET', '/worker/checks/today')).json as any[]

try {
  // ---------------------------------------------------------------- the shift is running for 100 minutes
  await prepareChecks()
  const p0 = await rowsOf(printing.id)
  check('Printing: one open check, nothing Missed for the reminders that passed', p0.length === 1 && p0[0].status !== 'MISSED', p0.map((r) => r.status))
  check('its reminder is on the 30-minute times of the shift', ((+p0[0].scheduledAt - +start) / MINUTE) % 30 === 0, p0[0].scheduledAt)
  const r0 = await rowsOf(registration.id)
  check('Registration: every 10 minutes, the ones not done are Missed', r0.filter((r) => r.status === 'MISSED').length >= 9 && (await openOf(registration.id)).length === 1, r0.map((r) => r.status))
  check('10 minutes apart', r0.every((r, i) => i === 0 || +r.scheduledAt - +r0[i - 1].scheduledAt === 10 * MINUTE))

  // ---------------------------------------------------------------- a reminder that nobody did
  await db.update(qualityChecks).set({ status: 'DUE', scheduledAt: at(-12), windowEndsAt: at(-2), notifiedAt: at(-12) }).where(eq(qualityChecks.id, p0[0].id))
  await prepareChecks()
  const [p1, ...more] = await rowsOf(printing.id)
  check('time over: the same check, moved to the next reminder, not Missed', more.length === 0 && p1.id === p0[0].id && p1.status !== 'MISSED' && p1.windowEndsAt > now && p1.notifiedAt === null, p1)

  // ---------------------------------------------------------------- open before the reminder
  await db.update(qualityChecks).set({ status: 'PENDING', scheduledAt: at(20), windowEndsAt: at(30), notifiedAt: null }).where(eq(qualityChecks.id, p1.id))
  const listed = (await today()).find((c) => c.id === p1.id)
  check('on the Today page it can be opened before its reminder', listed?.canSubmit === true && listed.reminderOnly === true && listed.status === 'PENDING', listed)
  const reg = (await openOf(registration.id))[0]
  await db.update(qualityChecks).set({ status: 'PENDING', scheduledAt: at(5), windowEndsAt: at(15), notifiedAt: null }).where(eq(qualityChecks.id, reg.id))
  const locked = (await today()).find((c) => c.id === reg.id)
  check('Registration stays locked until its time', locked?.canSubmit === false && locked.reminderOnly === false, locked)

  const sent = await submit(p1.id)
  check('the form asks for COLOR and White Viscosity, no Registration', sent.form.parameters.some((p: any) => /color/i.test(p.name)) && !sent.form.parameters.some((p: any) => /registration/i.test(p.name)), sent.form.parameters.map((p: any) => p.name))
  check('the PO No. is still asked', sent.form.activity.requireJobNo === true && sent.form.check.submissionType !== 'MANUAL', sent.form.check)
  const done = (await rowsOf(printing.id)).find((r) => r.id === p1.id)!
  check('sent before the reminder: Completed, at the time it was done', sent.status === 200 && done.status === 'COMPLETED' && done.scheduledAt <= done.submittedAt!, [sent.json, done.scheduledAt, done.submittedAt])
  await prepareChecks()
  const [p2] = await openOf(printing.id)
  const gap = (+p2.scheduledAt - +done.submittedAt!) / MINUTE
  check('the next reminder is 30 minutes after it', gap > 28 && gap <= 30, gap)
  check('and it can be done at once', (await today()).find((c) => c.id === p2.id)?.canSubmit === true)

  // ---------------------------------------------------------------- the alert
  await db.update(qualityChecks).set({ status: 'DUE', scheduledAt: at(-1), windowEndsAt: at(9), notifiedAt: null }).where(eq(qualityChecks.id, p2.id))
  await notifyDueChecks()
  check('the alert still goes out at the reminder', (await openOf(printing.id))[0].notifiedAt !== null)

  // ---------------------------------------------------------------- the form open while the reminder passes
  await db.update(qualityChecks).set({ scheduledAt: at(-13), windowEndsAt: at(-3) }).where(eq(qualityChecks.id, p2.id))
  const late = await submit(p2.id)
  check('a form filled in while the reminder passed is accepted', late.status === 200, late.json)

  // ---------------------------------------------------------------- Registration
  await db.update(qualityChecks).set({ status: 'DUE', scheduledAt: at(-1), windowEndsAt: at(9) }).where(eq(qualityChecks.id, reg.id))
  const noVideo = await submit(reg.id, 'video')
  check('Registration without a video is refused', noVideo.status === 400 && /video/i.test(JSON.stringify(noVideo.json)), noVideo.json)
  const noPhoto = await submit(reg.id, 'photo')
  check('Registration without a photo is refused', noPhoto.status === 400 && /photo/i.test(JSON.stringify(noPhoto.json)), noPhoto.json)
  const both = await submit(reg.id)
  check('Registration with both is Completed', both.status === 200, both.json)
  const files = await db.select({ kind: media.kind, path: media.path }).from(media).where(eq(media.checkId, reg.id))
  check('its photo and video are in the registration folder', files.length === 2 && files.every((f) => f.path.startsWith('registration/')), files)
  const printFiles = await db.select({ path: media.path }).from(media).where(eq(media.checkId, p1.id))
  check("the print check's photos stay where they were", printFiles.length > 0 && printFiles.every((f) => f.path.startsWith('quality-checks/')), printFiles)
  await prepareChecks()
  const regDone = (await rowsOf(registration.id)).find((r) => r.id === reg.id)!
  const [nextReg] = await openOf(registration.id)
  const regGap = (+nextReg.scheduledAt - +regDone.submittedAt!) / MINUTE
  check('the next Registration is 10 minutes after it', regGap > 8 && regGap <= 10, regGap)

  // ---------------------------------------------------------------- the end of the shift
  const [p3] = await openOf(printing.id)
  await db.update(shifts).set({ endTime: hhmm(at(3)) }).where(eq(shifts.id, shift.id))
  await db.update(qualityChecks).set({ status: 'DUE', scheduledAt: at(-12), windowEndsAt: at(-2) }).where(eq(qualityChecks.id, p3.id))
  await prepareChecks()
  const after = await openOf(printing.id)
  check('no reminder in the last minutes of the shift: on to the next shift, locked until then', after.length === 1 && dateKey(after[0].scheduledAt) > dateKey(now) && (await call('GET', `/worker/checks/${after[0].id}`)).json.check.canSubmit === false, after)
  check('Printing was never Missed', (await rowsOf(printing.id)).every((r) => r.status !== 'MISSED'), (await rowsOf(printing.id)).map((r) => r.status))

  // ---------------------------------------------------------------- switched off
  await db.update(schedules).set({ isActive: false }).where(and(eq(schedules.workerId, w.id), eq(schedules.activityId, printing.id)))
  await db.update(qualityChecks).set({ status: 'DUE', scheduledAt: at(-12), windowEndsAt: at(-2) }).where(eq(qualityChecks.id, after[0].id))
  await prepareChecks()
  check('schedule off: the waiting reminder goes, nothing Missed', (await openOf(printing.id)).length === 0 && (await rowsOf(printing.id)).every((r) => r.status === 'COMPLETED'))
} finally {
  server.close()
  await pool.end()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
