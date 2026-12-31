/**
 * The Printing check follows its Item Code (npm run test:viscosity-item-code): on a Label or Sleeve
 * item (FGLA, FGSL) White Viscosity leaves the form and is saved as Not Applicable, whatever an older
 * app sends; COLOR and Registration are still asked. A Pouch item (FGPO) needs the viscosity reading.
 * Runs the API in this process on an empty, migrated database whose name ends in "_test".
 *
 *   1. Create an empty pouchwale_quality_viscosity_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_viscosity_test PUSH_DISABLED=1 UPLOAD_DIR=<empty temp folder> npm run test:viscosity-item-code
 *      (it uploads one photo: never let it write into the plant's uploads folder)
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import sharp from 'sharp'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import {
  activities,
  activityParameters,
  departmentMappings,
  departments,
  machineActivities,
  machines,
  parameters,
  plantClosures,
  qualityCheckValues,
  qualityChecks,
  shifts,
  users
} from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { MINUTE, addDays, dateKey, minutesOfDay } from '../src/lib/time'

const dbName = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.slice(1)
if (!dbName.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}
if (!process.env.UPLOAD_DIR) {
  console.error('Refusing to run: set UPLOAD_DIR to an empty temp folder (the test uploads a photo).')
  process.exit(2)
}

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  [${JSON.stringify(detail)}]` : ''}`)
}

const now = Date.now()
const hhmm = (at: number) => {
  const m = minutesOfDay(new Date(at))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}
for (const offset of [-1, 0, 1]) {
  await db.insert(plantClosures).values({ date: dateKey(addDays(new Date(now), offset)), type: 'WORKING' }).onConflictDoNothing()
}
const [shift] = await db.insert(shifts).values({ name: 'Visc shift', code: 'T-VISC', startTime: hhmm(now - 120 * MINUTE), endTime: hhmm(now + 360 * MINUTE), graceMinutes: 10 }).returning()
const [print] = await db.insert(departments).values({ name: 'Print', code: 'T-PRINT' }).returning()
const [label] = await db.insert(departments).values({ name: 'Label', code: 'T-LABEL' }).returning()
const [sleeve] = await db.insert(departments).values({ name: 'Sleeve', code: 'T-SLEEVE' }).returning()
const [pouch] = await db.insert(departments).values({ name: 'Pouch', code: 'T-POUCH' }).returning()
await db.insert(departmentMappings).values([
  { prefix: 'FGLA', departmentId: label.id },
  { prefix: 'FGSL', departmentId: sleeve.id },
  { prefix: 'FGPO', departmentId: pouch.id }
])
const [worker] = await db
  .insert(users)
  .values({ employeeId: 'T-VISC-W', name: 'Visc Worker', passwordHash: await hashPassword('test-pass'), role: 'WORKER', shiftId: shift.id, departmentId: print.id })
  .returning()
const [machine] = await db.insert(machines).values({ name: 'Gallus', code: 'T-GALLUS' }).returning()
const [printing] = await db
  .insert(activities)
  .values({ name: 'Printing', code: 'T-PRINTING', module: 'IPQC', departmentId: print.id, requirePhoto: false, requireVideo: false, requireJobNo: false, allowManual: true, graceMinutes: 10 })
  .returning()
await db.insert(machineActivities).values({ machineId: machine.id, activityId: printing.id })
const [color, viscosity, registration] = await db
  .insert(parameters)
  .values([
    { name: 'COLOR', code: 'T-COLOR', type: 'YES_NO' },
    { name: 'White Viscosity', code: 'T-WV', type: 'NUMBER', allowNa: true },
    { name: 'Registration', code: 'T-REG', type: 'PASS_FAIL' }
  ])
  .returning()
await db.insert(activityParameters).values([color, viscosity, registration].map((p, i) => ({ activityId: printing.id, parameterId: p.id, sortOrder: i })))

// The separate White Viscosity check: its only reading, with a photo.
const [whiteCheck] = await db
  .insert(activities)
  .values({ name: 'white viscosity', code: 'T-WVC', module: 'IPQC', departmentId: print.id, requirePhoto: false, requireVideo: false, requireJobNo: false, allowManual: true, graceMinutes: 10 })
  .returning()
await db.insert(machineActivities).values({ machineId: machine.id, activityId: whiteCheck.id })
await db.insert(activityParameters).values({ activityId: whiteCheck.id, parameterId: viscosity.id, sortOrder: 0, requirePhoto: true, allowNa: true })
const PHOTO = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg().toBuffer()

let n = 0
const newCheck = async (activityId = printing.id) =>
  (
    await db
      .insert(qualityChecks)
      .values({
        code: `QC-VISC-${++n}`,
        activityId,
        machineId: machine.id,
        shiftId: shift.id,
        workerId: worker.id,
        departmentId: print.id,
        scheduledAt: new Date(now - MINUTE),
        windowEndsAt: new Date(now + 9 * MINUTE),
        status: 'DUE',
        notifiedAt: new Date(now - MINUTE),
        module: 'IPQC'
      } as typeof qualityChecks.$inferInsert)
      .returning()
  )[0]

const server = createApp().listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
const signIn = await (
  await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: worker.employeeId, password: 'test-pass', app: 'mobile' })
  })
).json()
const call = async (method: string, path: string, body?: FormData) => {
  const res = await fetch(`${base}/worker${path}`, { method, headers: { Authorization: `Bearer ${signIn.accessToken}` }, body })
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}
const submit = (id: string, itemCode: string, values: unknown[], photoFor?: string) => {
  const data = new FormData()
  data.append('itemCode', itemCode)
  data.append('jobNo', 'PO-1')
  data.append('values', JSON.stringify(values))
  if (photoFor) {
    data.append(`photo:${photoFor}`, new Blob([PHOTO], { type: 'image/jpeg' }), 'wv.jpg')
    data.append('evidence', JSON.stringify([{ field: `photo:${photoFor}`, capturedAt: new Date().toISOString() }]))
  }
  return call('POST', `/checks/${id}/submit`, data)
}
const saved = async (id: string) => {
  const rows = await db.select().from(qualityCheckValues).where(eq(qualityCheckValues.checkId, id))
  return Object.fromEntries(rows.map((r) => [r.parameterName, r]))
}
const colorReg = [
  { parameterId: color.id, value: 'YES' },
  { parameterId: registration.id, value: 'PASS' }
]

try {
  // The form tells the app which Item Codes take White Viscosity off.
  const first = await newCheck()
  const form = await call('GET', `/checks/${first.id}`)
  const byName = Object.fromEntries((form.json?.parameters ?? []).map((p: any) => [p.name, p]))
  check('the form lists all three readings (Print default)', Object.keys(byName).length === 3, Object.keys(byName))
  check('White Viscosity is skipped for FGLA / FGSL', JSON.stringify(byName['White Viscosity']?.skipItemCodes) === '["FGLA","FGSL"]', byName['White Viscosity'])
  check('COLOR and Registration are never skipped', !byName.COLOR?.skipItemCodes && !byName.Registration?.skipItemCodes)

  // FGLA: only COLOR and Registration; White Viscosity saved as Not Applicable.
  const fgla = await submit(first.id, 'FGLA123', colorReg)
  check('FGLA: submitted with COLOR and Registration only', fgla.status === 200 || fgla.status === 201, fgla.json)
  const a = await saved(first.id)
  check('FGLA: White Viscosity saved Not Applicable', a['White Viscosity']?.notApplicable === true && a['White Viscosity']?.naReason === 'Not needed for FGLA / FGSL items', a['White Viscosity'])
  check('FGLA: COLOR and Registration saved', a.COLOR?.value === 'YES' && a.Registration?.value === 'PASS')

  // FGSL from an older app that still typed a viscosity: the reading is not kept.
  const second = await newCheck()
  const fgsl = await submit(second.id, 'FGSL555', [...colorReg, { parameterId: viscosity.id, value: '22' }])
  const b = await saved(second.id)
  check('FGSL: submitted', fgsl.status === 200 || fgsl.status === 201, fgsl.json)
  check('FGSL: a typed viscosity is ignored, saved Not Applicable', b['White Viscosity']?.notApplicable === true && !b['White Viscosity']?.value, b['White Viscosity'])

  // FGLA without COLOR: still refused.
  const third = await newCheck()
  const noColor = await submit(third.id, 'FGLA9', [{ parameterId: registration.id, value: 'PASS' }])
  check('FGLA: COLOR is still required', noColor.status === 400 && /COLOR/.test(noColor.json?.error ?? noColor.json?.message ?? ''), noColor.json)

  // FGPO: White Viscosity is required.
  const missing = await submit(third.id, 'FGPO77', colorReg)
  check('FGPO: White Viscosity is required', missing.status === 400 && /White Viscosity/.test(missing.json?.error ?? missing.json?.message ?? ''), missing.json)
  const fgpo = await submit(third.id, 'FGPO77', [...colorReg, { parameterId: viscosity.id, value: '18' }])
  const c = await saved(third.id)
  check('FGPO: submitted with the viscosity reading', (fgpo.status === 200 || fgpo.status === 201) && c['White Viscosity']?.value === '18' && !c['White Viscosity']?.notApplicable, c['White Viscosity'])

  // Mixed Item Codes (one Pouch): the reading is needed.
  const fourth = await newCheck()
  const mixed = await submit(fourth.id, 'FGLA1, FGPO2', colorReg)
  check('FGLA + FGPO together: refused (different departments or viscosity needed)', mixed.status === 400, mixed.json)

  // The separate White Viscosity check: on FGLA / FGSL no reading and no photo, and it is counted nowhere.
  const wv = await newCheck(whiteCheck.id)
  const wvForm = await call('GET', `/checks/${wv.id}`)
  check('White Viscosity check: no photo when skipped', wvForm.json?.parameters?.[0]?.skipKeepsPhoto === false, wvForm.json?.parameters?.[0])
  const pouch1 = await submit(wv.id, 'FGPO321', [{ parameterId: viscosity.id, value: '20' }])
  check('White Viscosity check, FGPO without the photo: refused', pouch1.status === 400 && /White Viscosity photo/.test(pouch1.json?.error ?? pouch1.json?.message ?? ''), pouch1.json)
  const noPhoto = await submit(wv.id, 'FGLA321', [])
  const d = await saved(wv.id)
  check('White Viscosity check, FGLA without a photo: saved Not Applicable', noPhoto.status === 200 && d['White Viscosity']?.notApplicable === true, noPhoto.json)
  const [row] = await db.select().from(qualityChecks).where(eq(qualityChecks.id, wv.id))
  check('White Viscosity check: Excused, counted nowhere', row.status === 'EXCUSED', row.status)
  // An older app still sends the photo.
  const old = await newCheck(whiteCheck.id)
  await db.update(qualityChecks).set({ status: 'IN_PROGRESS' }).where(eq(qualityChecks.id, old.id))
  const withPhoto = await submit(old.id, 'FGLA321', [], viscosity.id)
  check('White Viscosity check, FGLA with a photo (older app): accepted', withPhoto.status === 200, withPhoto.json)
} finally {
  server.close()
  await pool.end()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
