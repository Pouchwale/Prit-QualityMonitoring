import { config } from '../config'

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
