/**
 * Airplane mode rule (npm run test:airplane-rule, services/airplaneRule.ts): off by default, readable
 * before sign-in, changed only with Shift Sign-In edit, and refuses only a worker whose phone says it
 * is not in airplane mode. Runs the API in this process on an empty, migrated database whose name ends
 * in "_test".
 *
 *   1. Create an empty pouchwale_quality_airplane_test and run npm run db:migrate on it.
 *   2. DATABASE_URL=.../pouchwale_quality_airplane_test PUSH_DISABLED=1 npm run test:airplane-rule
 *   3. Drop it.
 */
import type { AddressInfo } from 'node:net'
import { createApp } from '../src/app'
import { db, pool } from '../src/db/client'
import { users } from '../src/db/schema'
import { hashPassword } from '../src/lib/auth'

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

const passwordHash = await hashPassword('test-pass')
for (const [employeeId, role] of [['T-SUPER', 'SUPER_ADMIN'], ['T-MANAGER', 'MANAGER'], ['T-WORKER', 'WORKER']] as const) {
  await db.insert(users).values({ employeeId, name: employeeId, passwordHash, role })
}

const server = createApp().listen(0)
await new Promise((resolve) => server.once('listening', resolve))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}
const signIn = (employeeId: string, extra: object = {}, app = 'mobile') => call('POST', '/api/auth/login', { employeeId, password: 'test-pass', app, ...extra })

const superToken = (await signIn('T-SUPER', {}, 'admin')).body.accessToken as string
const managerToken = (await signIn('T-MANAGER', {}, 'admin')).body.accessToken as string

check('off by default, without a sign-in', (await call('GET', '/api/auth/app-rules')).body?.airplaneMode === false)
check('off: a worker signs in with airplane mode off', (await signIn('T-WORKER', { airplaneMode: false })).status === 200)
check('a manager without the permission cannot turn it on', (await call('PUT', '/api/shifts/airplane-rule', { enabled: true }, managerToken)).status === 403)
check('nobody signed in cannot turn it on', (await call('PUT', '/api/shifts/airplane-rule', { enabled: true })).status === 401)
check('only true or false is accepted', (await call('PUT', '/api/shifts/airplane-rule', { enabled: 'yes' }, superToken)).status === 400)
check('the Super Admin turns it on', (await call('PUT', '/api/shifts/airplane-rule', { enabled: true }, superToken)).status === 200)
check('the phone reads it as on', (await call('GET', '/api/auth/app-rules')).body?.airplaneMode === true)

const refused = await signIn('T-WORKER', { airplaneMode: false })
check('on: a worker with airplane mode off is refused, with the reason code', refused.status === 403 && refused.body?.code === 'AIRPLANE_MODE_OFF', refused)
check('on: a wrong password says so, not the rule', (await call('POST', '/api/auth/login', { employeeId: 'T-WORKER', password: 'wrong', app: 'mobile', airplaneMode: false })).status === 401)
check('on: a worker in airplane mode signs in', (await signIn('T-WORKER', { airplaneMode: true })).status === 200)
check('on: a phone that cannot tell (older app, iPhone) signs in', (await signIn('T-WORKER')).status === 200)
check('on: a manager signs in without airplane mode', (await signIn('T-MANAGER', { airplaneMode: false })).status === 200)
await call('PUT', '/api/shifts/airplane-rule', { enabled: false }, superToken)
check('turned off again: the worker signs in', (await signIn('T-WORKER', { airplaneMode: false })).status === 200)

console.log(`\n${passed} passed, ${failed} failed`)
server.close()
await pool.end()
process.exit(failed ? 1 : 0)
