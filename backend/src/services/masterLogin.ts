import { isNotNull, or, sql, and } from 'drizzle-orm'
import { config } from '../config'
import { db } from '../db/client'
import { users } from '../db/schema'

/**
 * GP3 Home (GPP User Master) sign-in for the accounts listed in MASTER_LOGIN_ACCOUNTS, written as
 * "gp3HomeUsername:EmployeeID,...". Only those accounts' passwords are ever sent to GP3 Home;
 * everyone else signs in with this app's own password and nothing leaves the plant server.
 */
export interface MasterLink {
  username: string
  employeeId: string
  /** GP3 Home's employee code when this app's Employee ID is not one (e.g. "JASWANT"); written as a third part. */
  masterCode?: string
}

const lower = (value: string) => value.trim().toLowerCase()
const codeKey = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '')

const links: MasterLink[] = config.masterLogin.accounts
  .split(',')
  .map((entry) => entry.split(':').map((part) => part.trim()))
  .filter((parts) => (parts.length === 2 || (parts.length === 3 && parts[2])) && parts[0] && parts[1])
  .map(([username, employeeId, masterCode]) => ({ username, employeeId, ...(masterCode ? { masterCode } : {}) }))

/** The linked account for what was typed at sign-in: its GP3 Home username or its Employee ID. */
export function masterLinkFor(typedId: string): MasterLink | null {
  const typed = lower(typedId)
  return links.find((l) => lower(l.username) === typed || lower(l.employeeId) === typed) ?? null
}

/**
 * The GP3 Home link for a sign-in: MASTER_LOGIN_ACCOUNTS first, then an account added from the GP3
 * employee list (users.gp3_username), found by its GP3 Home username or its Employee ID.
 */
export async function masterLinkForLogin(typedId: string): Promise<MasterLink | null> {
  const fromEnv = masterLinkFor(typedId)
  if (fromEnv) return fromEnv
  const typed = lower(typedId)
  if (!typed) return null
  const [row] = await db
    .select({ username: users.gp3Username, employeeId: users.employeeId })
    .from(users)
    .where(and(isNotNull(users.gp3Username), or(sql`lower(${users.gp3Username}) = ${typed}`, sql`lower(${users.employeeId}) = ${typed}`)))
  return row?.username ? { username: row.username, employeeId: row.employeeId } : null
}

export interface Gp3Employee {
  employeeCode: string
  fullName: string
  username: string | null
  department: string | null
  designation: string | null
  phone: string | null
  email: string | null
  status: string | null
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
let cache: { at: number; rows: Gp3Employee[] } | null = null

/** GP3 Home's employee list (GET /employees), kept for 5 minutes. Throws when GP3 Home cannot be reached. */
export async function listGp3Employees(): Promise<Gp3Employee[]> {
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.rows
  const { url, apiKey, appCode } = config.masterLogin
  if (!url || !apiKey || !appCode) throw new Error('GP3 Home is not set up on this server (MASTER_URL, MASTER_API_KEY, MASTER_APP_CODE)')
  const res = await fetch(`${url.replace(/\/$/, '')}/employees`, {
    headers: { 'X-API-Key': apiKey, 'X-App-Code': appCode },
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok) throw new Error(`GP3 Home answered ${res.status}`)
  const data = (await res.json()) as unknown
  const list = Array.isArray(data) ? data : []
  const rows = list
    .map((e: Record<string, unknown>) => ({
      employeeCode: text(e.employeeCode) ?? '',
      fullName: text(e.fullName) ?? text(e.username) ?? '',
      username: text(e.username),
      department: text(e.department),
      designation: text(e.designation),
      phone: text(e.phone),
      email: text(e.email),
      status: text(e.status)
    }))
    .filter((e) => e.employeeCode && e.fullName)
    .sort((a, b) => a.fullName.localeCompare(b.fullName))
  cache = { at: Date.now(), rows }
  return rows
}

/** Whether GP3 Home accepts this password for this account. Any failure or doubt is a no. */
export async function verifyMasterLogin(link: MasterLink, password: string): Promise<boolean> {
  const { url, apiKey, appCode } = config.masterLogin
  if (!url || !apiKey || !appCode) return false
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'X-App-Code': appCode },
      body: JSON.stringify({ username: link.username, password }),
      redirect: 'error',
      signal: AbortSignal.timeout(6000)
    })
    if (!res.ok) return false
    const data = (await res.json()) as { token?: unknown; employee?: { employeeCode?: unknown; status?: unknown; username?: unknown } }
    const employee = data?.employee
    if (typeof data?.token !== 'string' || !data.token || !employee) return false
    if (employee.status !== undefined && employee.status !== 'active') return false
    if (typeof employee.employeeCode === 'string' && codeKey(employee.employeeCode) !== codeKey(link.masterCode ?? link.employeeId)) return false
    if (typeof employee.username === 'string' && lower(employee.username) !== lower(link.username)) return false
    return true
  } catch (err) {
    console.error(JSON.stringify({ event: 'master_login_unavailable', employeeId: link.employeeId, error: err instanceof Error ? err.name : 'unknown' }))
    return false
  }
}
