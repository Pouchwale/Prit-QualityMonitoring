/**
 * Roll Check (npm run test:roll-check, services/rollCheck.ts). Runs the real Apps Script against a
 * made-up sheet. Needs an empty, migrated database whose name ends in "_test", and refuses any other.
 */
import http from 'node:http'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { activities, machines, qualityChecks, rollChangeRows, settings, userPermissions, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'
import { addDays, dateKey } from '../src/lib/time'
import { connectionForSetup, rollCheckReport, setScriptUrl, syncRollSheet, type CallScript } from '../src/services/rollCheck'

if (!new URL(process.env.DATABASE_URL ?? 'postgres://localhost/none').pathname.endsWith('_test')) {
  console.error('Refusing to run: DATABASE_URL must name a test database (ending in _test).')
  process.exit(2)
}
let failed = 0
let passed = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok ? `  [${JSON.stringify(detail)}]` : ''}`)
}
const fails = async (run: () => Promise<unknown>) => run().then(() => '', (e: Error) => e.message)

const day = (back: number) => dateKey(addDays(new Date(), -back))
const dmy = (key: string) => key.split('-').reverse().join('/')
const HEAD = ['Actual Date', 'Date', 'Shift', 'M/C', 'Operator Name', 'PO no', 'FG Code', 'System Run mtr', 'Start Time', 'Roll Change']
const row = (back: number, mc: string, po: string, fg: string, rolls: string) => [dmy(day(back)), day(back), '', mc, 'OP', po, fg, '1,000.5', '8:00:00', rolls]
let sheet: string[][] = [
  HEAD,
  row(200, 'GALLUS', '5000', 'FGLA0', '9'),
  row(2, 'GALLUS', '7001', 'FGLA1', '1'),
  row(1, 'LOMBARDI', '7001', 'FGLA1', '2'),
  row(1, 'GALLUS', '7002', 'FGLA2', '2'),
  row(1, 'AKO670', '7003', 'FGPO3', '0'),
  row(1, 'GALLUS', '1000001', 'PM0001', '5'),
  ['', '', '', '', '', '', '', '', '', '']
]
/** Runs the script handed to the Super Admin, with Google's two services stood in for. */
const google: CallScript = async (_url, body) => {
  const { script } = await connectionForSetup()
  const tab = { getSheetId: () => 0, getLastRow: () => sheet.length, getLastColumn: () => HEAD.length, getRange: () => ({ getDisplayValues: () => sheet }) }
  const doPost = new Function('SpreadsheetApp', 'ContentService', `${script}; return doPost`)(
    { openById: () => ({ getSheets: () => [tab] }) },
    { MimeType: { JSON: 1 }, createTextOutput: (t: string) => ({ setMimeType: () => t }) }
  )
  return JSON.parse(doPost({ postData: { contents: JSON.stringify(body) } }))
}

const [act] = await db.insert(activities).values({ name: 'Printing', code: 'POUCH-PRINTING-IPQC' }).returning()
const [other] = await db.insert(activities).values({ name: 'T Viscosity', code: 'T-VISC' }).returning()
const [mc] = await db.insert(machines).values({ name: 'Gallus', code: 'T-G' }).returning()
const passwordHash = await hashPassword('test-pass-1')
const person = async (employeeId: string, role: 'SUPER_ADMIN' | 'ADMIN' | 'MANAGER' | 'WORKER') =>
  (await db.insert(users).values({ employeeId, name: employeeId, role, passwordHash }).returning())[0]
const [worker, manager] = [await person('T-W', 'WORKER'), await person('T-M', 'MANAGER')]
await person('T-SA', 'SUPER_ADMIN')
await person('T-A', 'ADMIN')
let n = 0
const addCheck = (activityId: string, jobNo: string, status: 'COMPLETED' | 'EXCEPTION' | 'MISSED') => {
  const at = new Date(Date.now() - 3_600_000 * ++n)
  return db.insert(qualityChecks).values({ code: `T-${n}`, activityId, machineId: mc.id, workerId: worker.id, module: 'IPQC', jobNo, status, scheduledAt: at, windowEndsAt: at })
}
for (const s of ['COMPLETED', 'COMPLETED', 'COMPLETED', 'EXCEPTION'] as const) await addCheck(act.id, '7001', s)
await addCheck(act.id, ' 7002 ', 'COMPLETED')
await addCheck(act.id, '7002', 'EXCEPTION')
await addCheck(act.id, '7002', 'MISSED')
await addCheck(other.id, '7002', 'COMPLETED')

check('Refuses an address that is not Apps Script', !!(await fails(() => setScriptUrl('http://127.0.0.1/exec'))))
check('Refuses a look-alike address', !!(await fails(() => setScriptUrl('https://script.google.com.evil.test/macros/s/a/exec'))))
check('Not connected: says so', (await fails(() => syncRollSheet(google))).includes('Connect'))
await setScriptUrl('https://script.google.com/macros/s/AKtest_1-2/exec')
check('The key is stored encrypted', !JSON.stringify(await db.select().from(settings)).includes((await connectionForSetup()).script.match(/KEY = '(.+)'/)![1]))
check('Wrong key is refused by the script', (await fails(() => syncRollSheet((u, b) => google(u, { ...b, key: 'x' })))).includes('Wrong key'))
check('Reads only the last 90 days, skipping blank rows', (await syncRollSheet(google)) === 5)
await syncRollSheet(google)
check('Reading twice adds nothing twice', (await db.select().from(rollChangeRows)).length === 5)

let r = await rollCheckReport({})
const po = (id: string) => r.rows.find((x) => x.po === id)
check('Opens on the newest day in the sheet', r.date === day(1) && r.upTo === day(1), r.date)
check('Maintenance entries are left out', r.rows.length === 3, r.rows.map((x) => x.po))
check('PO over two days and machines: 1+2 = 3 rolls, 3 done, matched', po('7001')?.rollChanges === 3 && po('7001')?.completed === 3 && po('7001')?.state === 'OK' && po('7001')?.machines.length === 2, po('7001'))
check('Metres with a comma', po('7001')?.runMetres === 2001, po('7001'))
check('Only completed Printing counts: 2 rolls, 1 done, short', po('7002')?.completed === 1 && po('7002')?.exceptions === 1 && po('7002')?.state === 'SHORT', po('7002'))
check('No roll change', po('7003')?.state === 'NO_ROLL')
r = await rollCheckReport({ po: '7001', date: day(30) })
check('PO search looks at every date', r.rows.length === 1)
r = await rollCheckReport({ date: day(2) })
check('Another day: its POs only, whole-PO totals', r.rows.length === 1 && r.rows[0].rollChanges === 3)

sheet[4][9] = '1'
await syncRollSheet(google)
r = await rollCheckReport({})
check('A correction in the sheet is picked up', po('7002')?.state === 'OK')
const kept = sheet
sheet = [HEAD]
check('An empty sheet is an error', (await fails(() => syncRollSheet(google))).includes('no rows'))
sheet = [HEAD.map((h) => (h === 'Roll Change' ? 'Rolls' : h)), ...kept.slice(1)]
check('A renamed column is named', (await fails(() => syncRollSheet(google))).includes('Roll Change'))
r = await rollCheckReport({})
check('After a failure the old rows stay and the error shows', r.rows.length === 3 && !!r.lastError)

// Who may open it, through the real routes.
const server = http.createServer(createApp()).listen(0)
await new Promise((ok) => server.once('listening', ok))
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`
const signIn = async (employeeId: string) => {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employeeId, password: 'test-pass-1', app: 'admin' }) })
  return ((await res.json()) as { accessToken: string }).accessToken
}
const status = async (token: string, path = '', method = 'GET') => (await fetch(`${base}/roll-check${path}`, { method, headers: { Authorization: `Bearer ${token}` } })).status
const [sa, ad, ma] = [await signIn('T-SA'), await signIn('T-A'), await signIn('T-M')]
check('Super Admin opens it', (await status(sa)) === 200)
check('Admin does not have it by default', (await status(ad)) === 403)
check('Manager does not have it by default', (await status(ma)) === 403)
await db.insert(userPermissions).values({ userId: manager.id, module: 'roll_check', canView: true })
check('A Manager given it opens it', (await status(ma)) === 200)
check('... but never the sheet connection', (await status(ma, '/connection')) === 403 && (await status(ma, '/sync', 'POST')) === 403)
check('Super Admin gets the connection', (await status(sa, '/connection')) === 200)

server.close()
await db.delete(userPermissions).where(eq(userPermissions.userId, manager.id))
console.log(`\n${passed} passed, ${failed} failed`)
await pool.end()
process.exit(failed ? 1 : 0)
