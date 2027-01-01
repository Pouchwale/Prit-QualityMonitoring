import Constants from 'expo-constants'
import { Platform } from 'react-native'
import { clearRecentCodes, setRecentOwner } from './recentCodes'
import {
  AssignedMachine,
  Capture,
  CheckForm,
  CheckRecord,
  CheckSummary,
  EvidenceUpload,
  HandoverOptions,
  HistoryFilterOptions,
  HistoryPage,
  HistoryQuery,
  MissedNotice,
  MyPerformance,
  MyOverall,
  MyWeek,
  MyAwards,
  Job,
  JobDetail,
  JobPlanPreview,
  Profile,
  SubmitResult,
  SubmitValue,
  VoiceLanguage,
  DayPart,
  LeaveOverview,
  MyLeaveRequest,
  MyShiftChange,
  Breakdown,
  MyBreakdowns
} from '../types'
import { tokenStorage } from './storage'
import { normalizeServerUrl } from './serverUrl'
import { readAirplaneMode } from './airplane'
import { chunkUploadAvailable, openChunks, sendChunk, type ChunkSource } from './chunks'

export { normalizeServerUrl }

/**
 * The server the app was built for: EXPO_PUBLIC_API_URL (eas.json) in an APK. The web app is
 * served by the backend itself, so it uses the address it was opened from. During development the
 * phone app uses the computer running Expo (the same PC normally runs the backend) on port 4000.
 */
function defaultApiUrl() {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL
  if (fromEnv) return fromEnv.replace(/\/$/, '')
  if (Platform.OS === 'web' && typeof window !== 'undefined') return window.location.origin
  const host = Constants.expoConfig?.hostUri?.split(':')[0]
  return `http://${host ?? 'localhost'}:4000`
}

export const DEFAULT_API_URL = defaultApiUrl()
const SERVER_KEY = 'quality.serverUrl'

/**
 * The server every request goes to. It is the built-in address unless one was set on this
 * device (Sign in -> Server settings), which is kept after the app restarts, so the same APK
 * works when the server's IP address changes.
 */
let apiUrl = DEFAULT_API_URL
export const getApiUrl = () => apiUrl
/**
 * The phone app can be pointed at another server. The web app cannot: it is served by the
 * backend and may only talk to the site it was opened from (the backend's security policy), so
 * its server is simply the address it was opened at. Development builds allow it for testing.
 */
export const canChangeServer = Platform.OS !== 'web' || __DEV__
/** Whether this device uses an address set in the app instead of the built-in one. */
export const usesCustomServer = () => apiUrl !== DEFAULT_API_URL

/** Reads the address saved on this device. Called once when the app starts. */
export async function loadServerUrl() {
  const saved = canChangeServer ? await tokenStorage.get(SERVER_KEY).catch(() => null) : null
  apiUrl = saved || DEFAULT_API_URL
  return apiUrl
}

/**
 * Checks that a Quality Monitoring backend answers at this address (GET /api/health), within
 * `timeoutMs`. Throws an ApiError with a message for the worker when it does not.
 */
export async function testServer(url: string, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(`${url}/api/health`, { headers: { Accept: 'application/json' }, signal: controller.signal })
  } catch {
    throw new ApiError(0, `No answer from ${url}. Check the address, that the server is running and that this phone is on the same network.`)
  } finally {
    clearTimeout(timer)
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || body?.ok !== true) {
    throw new ApiError(res.status, `${url} answered, but it is not the Quality Monitoring server. Check the address and port (usually 4000).`)
  }
}

/** "http://192.168.1.15:4000/qms" -> "http://192.168.1.15:4000": the part a browser calls the origin. */
const originOf = (url: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(url)?.[0].toLowerCase() ?? url.toLowerCase()

/**
 * Uses this server from now on and keeps it on the device; null goes back to the built-in
 * address. When the new address is another server (another host or port), the sign-in on this
 * device is removed first: its tokens belong to the old server and must never be sent to a
 * different one, so the worker signs in again there.
 */
export async function setServerUrl(url: string | null) {
  const next = url || DEFAULT_API_URL
  if (originOf(next) !== originOf(apiUrl)) {
    await clearTokens()
    await tokenStorage.remove(PENDING_SIGN_OUT_KEY).catch(() => undefined)
  }
  if (url && url !== DEFAULT_API_URL) await tokenStorage.set(SERVER_KEY, url)
  else await tokenStorage.remove(SERVER_KEY)
  apiUrl = next
}

const ACCESS_KEY = 'quality.accessToken'
const REFRESH_KEY = 'quality.refreshToken'
/** A sign-out the server has not heard about yet (the phone was offline), finished on the next start. */
const PENDING_SIGN_OUT_KEY = 'quality.pendingSignOut'

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The server's reason code, when it sent one (e.g. SHIFT_ENDED, SHIFT_NOT_STARTED). */
    public code?: string
  ) {
    super(message)
  }
}

/** A worker's sign-in was refused because the phone is not in airplane mode (backend services/airplaneRule.ts). */
export const AIRPLANE_MODE_OFF = 'AIRPLANE_MODE_OFF'

/** Whether workers need airplane mode on (asked without a sign-in); null when the server does not say. */
export async function getAirplaneRule(): Promise<boolean | null> {
  try {
    const res = await fetch(`${apiUrl}/api/auth/app-rules`, { headers: { Accept: 'application/json' }, cache: 'no-store' })
    const body = res.ok ? await res.json() : null
    return typeof body?.airplaneMode === 'boolean' ? body.airplaneMode : null
  } catch {
    return null
  }
}

/** The server ended a worker's sign-in because their shift is over (backend lib/auth.ts). */
export const SHIFT_ENDED = 'SHIFT_ENDED'

/** Why a sign-in ended: SHIFT_ENDED, or null for any other reason (expired, signed out elsewhere). */
export type SessionEndReason = typeof SHIFT_ENDED | null

let accessToken: string | null = null
let refreshToken: string | null = null
let sessionExpiredHandler: ((reason: SessionEndReason) => void) | null = null

/** Called when the session can no longer be refreshed, so the app can show the login page. */
export function onSessionExpired(handler: (reason: SessionEndReason) => void) {
  sessionExpiredHandler = handler
}

async function saveTokens(tokens: { accessToken: string; refreshToken: string }) {
  accessToken = tokens.accessToken
  refreshToken = tokens.refreshToken
  await tokenStorage.set(ACCESS_KEY, tokens.accessToken)
  await tokenStorage.set(REFRESH_KEY, tokens.refreshToken)
}

async function clearTokens() {
  accessToken = null
  refreshToken = null
  // Signed out (or the shift ended): this worker's Item Codes / PO Nos. of the shift go too.
  setRecentOwner(null)
  await clearRecentCodes()
  await tokenStorage.remove(ACCESS_KEY)
  await tokenStorage.remove(REFRESH_KEY)
}

async function send(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${apiUrl}${path}`, init)
  } catch (err) {
    // Only while developing: a release build does not write request addresses to the phone's log.
    if (__DEV__) console.warn(`Request to ${path} failed`, err)
    throw new ApiError(0, 'Cannot reach the server. Check the Wi-Fi and try again.')
  }
}

async function readError(res: Response) {
  return (await errorFrom(res)).message
}

/** The server's refusal as an ApiError, with its message and reason code. */
async function errorFrom(res: Response) {
  try {
    const body = await res.json()
    return new ApiError(
      res.status,
      typeof body?.error === 'string' ? body.error : `Server error (${res.status})`,
      typeof body?.code === 'string' ? body.code : undefined
    )
  } catch {
    return new ApiError(res.status, `Server error (${res.status})`)
  }
}

const reasonOf = (err: ApiError | null): SessionEndReason => (err?.code === SHIFT_ENDED ? SHIFT_ENDED : null)

let refreshing: Promise<boolean> | null = null
/** Why the server last refused a refresh, so the sign-in page can say why the session ended. */
let refreshRefusal: ApiError | null = null

/**
 * Gets a new access token with the refresh token. Returns false only when the server says the
 * sign-in is no longer valid (401/403): then the session really is over. A server or network
 * problem throws an ApiError instead and keeps the session, so a Wi-Fi drop or a server restart
 * never signs the worker out. Requests that fail together share one refresh, because the server
 * replaces the refresh token on every refresh and a second one with the old token would fail.
 */
function tryRefresh(): Promise<boolean> {
  refreshing ??= (async () => {
    refreshRefusal = null
    if (!refreshToken) return false
    const res = await send('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken })
    })
    if (res.status === 401 || res.status === 403) {
      refreshRefusal = await errorFrom(res)
      return false
    }
    if (!res.ok) throw new ApiError(res.status, await readError(res))
    refreshRefusal = null
    await saveTokens(await res.json())
    return true
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

/**
 * The sign-in has ended for good: forget it and show the sign-in page. Only ever called after the
 * server refused the sign-in (401), never because the server could not be reached.
 */
async function sessionEnded(reason: SessionEndReason = null) {
  await clearTokens()
  sessionExpiredHandler?.(reason)
}

/**
 * Seconds until the access token expires, read from the token itself (a JWT's `exp`); null when
 * it cannot be read. Nothing is trusted from it: the server still checks every token.
 */
function accessTokenSecondsLeft(): number | null {
  const part = accessToken?.split('.')[1]
  if (!part) return null
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    // `exp` is a plain number, so the payload's text does not need UTF-8 decoding.
    const payload = JSON.parse(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))) as { exp?: unknown }
    return typeof payload.exp === 'number' ? payload.exp - Date.now() / 1000 : null
  } catch {
    return null
  }
}

/**
 * Makes sure the access token is still good for a while, refreshing it first when it has expired
 * (or nearly). Used before uploads and downloads, so a large video is not sent once only to be
 * refused and sent again.
 */
async function ensureFreshAccessToken() {
  const left = accessTokenSecondsLeft()
  if (accessToken && (left === null || left > 30)) return
  if (!(await tryRefresh())) {
    await sessionEnded(reasonOf(refreshRefusal))
    throw new ApiError(401, refreshRefusal?.message ?? 'Session expired. Please sign in again.', refreshRefusal?.code)
  }
}

async function requestResponse(method: string, path: string, json?: unknown, retry = true): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`
  if (json !== undefined) headers['Content-Type'] = 'application/json'

  const res = await send(path, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined
  })

  if (res.status === 401) {
    const refused = await errorFrom(res)
    // The shift is over: a refresh would be refused too.
    if (refused.code !== SHIFT_ENDED && retry && (await tryRefresh())) {
      return requestResponse(method, path, json, false)
    }
    const reason = reasonOf(refused) ?? (retry ? reasonOf(refreshRefusal) : null)
    await sessionEnded(reason)
    throw reason && !refused.code ? new ApiError(401, refreshRefusal!.message, refreshRefusal!.code) : refused
  }
  if (!res.ok) throw await errorFrom(res)
  return res
}

async function request<T>(method: string, path: string, json?: unknown, retry = true): Promise<T> {
  const res = await requestResponse(method, path, json, retry)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/**
 * A list the server pages: the rows of this page plus how many entries the filters match in total
 * (the `X-Total-Count` header). A server that does not send it reports the rows it returned.
 */
export interface Page<T> {
  rows: T[]
  total: number
}

async function getPage<T>(path: string, query?: Query): Promise<Page<T>> {
  const res = await requestResponse('GET', withQuery(path, query))
  const rows = (await res.json()) as T[]
  const total = Number(res.headers.get('X-Total-Count'))
  return { rows, total: Number.isFinite(total) && total >= 0 ? total : rows.length }
}

export type UploadProgress = (fraction: number) => void

/**
 * Multipart upload with XMLHttpRequest. Expo's global fetch cannot send React Native
 * file parts ({ uri, name, type }) and would load whole videos into memory; XHR streams
 * the files from disk and reports progress.
 */
function sendForm(path: string, form: FormData, onProgress?: UploadProgress): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${apiUrl}${path}`)
    xhr.setRequestHeader('Accept', 'application/json')
    if (accessToken) xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`)
    xhr.timeout = 15 * 60_000
    if (onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) onProgress(Math.min(e.loaded / e.total, 1))
      }
    }
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText })
    xhr.onerror = () => reject(new ApiError(0, 'Cannot reach the server. Check the Wi-Fi and try again.'))
    xhr.ontimeout = () => reject(new ApiError(0, 'Sending took too long. Check the Wi-Fi and try again.'))
    xhr.send(form)
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function upload<T>(path: string, buildForm: () => FormData, onProgress?: UploadProgress, retry = true): Promise<T> {
  // An expired token is refreshed before the photos and videos are sent, not after they were refused.
  if (retry) await ensureFreshAccessToken()
  const res = await sendForm(path, buildForm(), onProgress)
  const body = parseJson(res.text) as { error?: string; code?: string } | null
  const code = typeof body?.code === 'string' ? body.code : undefined
  if (res.status === 401 && code !== SHIFT_ENDED && retry && (await tryRefresh())) {
    return upload<T>(path, buildForm, onProgress, false)
  }
  if (res.status === 401) await sessionEnded(code === SHIFT_ENDED ? SHIFT_ENDED : retry ? reasonOf(refreshRefusal) : null)
  if (res.status < 200 || res.status >= 300) {
    throw new ApiError(res.status, typeof body?.error === 'string' ? body.error : `Server error (${res.status})`, code)
  }
  return body as T
}

// ---- Auth ----

/** The password was right and the worker now chooses a shift (no sign-in yet). */
export interface ShiftPrompt {
  needsShift: true
  currentShiftId: string | null
  shifts: { id: string; name: string; startTime: string; endTime: string; isOpen: boolean; opensAt: string }[]
}

/** The shift is known and an IPQC worker now chooses the printing machine of this shift (no sign-in yet). */
export interface MachinePrompt {
  needsMachine: true
  lastMachineId: string | null
  machines: { id: string; name: string; noViscosity: boolean }[]
}

export async function login(employeeId: string, password: string, shiftId?: string, machineId?: string): Promise<Profile | ShiftPrompt | MachinePrompt> {
  // An earlier sign-out that could not reach the server is finished first, so it can never remove
  // this sign-in's alert registration afterwards.
  await finishPendingSignOut()
  const airplaneMode = await readAirplaneMode()
  const res = await send('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // One app for every role: the backend decides what this account may use.
    body: JSON.stringify({ employeeId, password, app: 'mobile', askShift: true, askMachine: true, ...(shiftId ? { shiftId } : {}), ...(machineId ? { machineId } : {}), ...(airplaneMode === null ? {} : { airplaneMode }) })
  })
  if (res.status === 429) {
    // Too many wrong passwords: the server's message says to wait.
    const message = await readError(res)
    throw new ApiError(429, message.startsWith('Server error') ? 'Too many sign-in attempts. Please wait a few minutes and try again.' : message)
  }
  // The server's reason stays with the error (SHIFT_NOT_STARTED: outside the worker's shift).
  if (!res.ok) throw await errorFrom(res)
  const data = await res.json()
  if (data.needsShift) return data as ShiftPrompt
  if (data.needsMachine) return data as MachinePrompt
  await saveTokens(data)
  setRecentOwner(data.user)
  return data.user
}

/** Restores a saved session. Returns null when the user needs to sign in. */
export async function restoreSession(): Promise<Profile | null> {
  await loadServerUrl()
  accessToken = await tokenStorage.get(ACCESS_KEY)
  refreshToken = await tokenStorage.get(REFRESH_KEY)
  // In the background: the app does not wait for an old sign-out to reach the server.
  finishPendingSignOut()
  if (!accessToken && !refreshToken) return null
  try {
    // Works for every role and includes the module permissions.
    // A server PC that is off can leave the request hanging for a minute or more: give up after
    // 15 seconds so the app shows the problem (and keeps retrying) instead of a long blank wait.
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ApiError(0, 'Cannot reach the server. Check the Wi-Fi and try again.')), 15_000)
    })
    const profile = await Promise.race([request<Profile>('GET', '/api/auth/me'), tooSlow]).finally(() => clearTimeout(timer))
    setRecentOwner(profile)
    return profile
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null
    throw err
  }
}

/** The push token the worker app could not remove from the server at sign out (offline). */
let unremovedPushToken: string | null = null
export function rememberUnremovedPushToken(token: string) {
  unremovedPushToken = token
}

interface PendingSignOut {
  server: string
  refreshToken: string
  pushToken?: string | null
}

/**
 * Signs out: the server forgets this device's refresh token, then the tokens are removed from
 * the device. When the server cannot be reached, the device is signed out anyway and the server
 * part (with removing the alert registration) is done on the next start.
 */
export async function logout() {
  const pushToken = unremovedPushToken
  unremovedPushToken = null
  const sessionRefreshToken = refreshToken
  let reached = !sessionRefreshToken
  if (sessionRefreshToken) {
    try {
      await ensureFreshAccessToken()
      // The current refresh token (it may just have been replaced by the refresh above).
      await request('POST', '/api/auth/logout', { refreshToken }, false)
      reached = true
    } catch (err) {
      // A 401 means the sign-in had already ended on the server: nothing is left to do there.
      reached = err instanceof ApiError && (err.status === 401 || err.status === 403)
    }
  }
  if (!reached && refreshToken) {
    const pending: PendingSignOut = { server: apiUrl, refreshToken, pushToken }
    await tokenStorage.set(PENDING_SIGN_OUT_KEY, JSON.stringify(pending)).catch(() => undefined)
  }
  await clearTokens()
}

let finishingSignOut: Promise<void> | null = null

/**
 * Finishes a sign-out made offline: removes the old alert registration and ends that sign-in on
 * the server it belongs to. Never throws; when the server still cannot be reached it is tried
 * again on the next start.
 */
function finishPendingSignOut(): Promise<void> {
  finishingSignOut ??= (async () => {
    const raw = await tokenStorage.get(PENDING_SIGN_OUT_KEY).catch(() => null)
    if (!raw) return
    let pending: PendingSignOut
    try {
      pending = JSON.parse(raw) as PendingSignOut
    } catch {
      await tokenStorage.remove(PENDING_SIGN_OUT_KEY).catch(() => undefined)
      return
    }
    // Its tokens are only ever sent to the server that issued them.
    if (originOf(pending.server) !== originOf(apiUrl)) return
    try {
      const res = await send('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: pending.refreshToken })
      })
      if (res.ok) {
        const tokens = (await res.json()) as { accessToken: string; refreshToken: string }
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.accessToken}` }
        if (pending.pushToken) {
          await send('/api/worker/push-token', { method: 'DELETE', headers, body: JSON.stringify({ token: pending.pushToken }) })
        }
        await send('/api/auth/logout', { method: 'POST', headers, body: JSON.stringify({ refreshToken: tokens.refreshToken }) })
      } else if (res.status !== 401 && res.status !== 403) {
        return // Server trouble: tried again next time.
      }
      // Done, or that sign-in had already ended on the server.
      await tokenStorage.remove(PENDING_SIGN_OUT_KEY).catch(() => undefined)
    } catch {
      // Still offline: tried again on the next start.
    }
  })().finally(() => {
    finishingSignOut = null
  })
  return finishingSignOut
}

/** Super Admin only (the backend refuses everyone else): changes the password and keeps this device signed in. */
export async function changePassword(currentPassword: string, newPassword: string) {
  const tokens = await request<{ accessToken: string; refreshToken: string }>('POST', '/api/auth/change-password', { currentPassword, newPassword })
  await saveTokens(tokens)
}

/** The signed-in user's latest profile and permissions (an Admin may have changed them). */
export const getMe = () => request<Profile>('GET', '/api/auth/me')

// ---- Generic API (admin and manager screens) ----

export type Query = Record<string, string | number | boolean | null | undefined>

export function withQuery(path: string, query?: Query) {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const qs = params.toString()
  return qs ? `${path}${path.includes('?') ? '&' : '?'}${qs}` : path
}

/** The same endpoints as the web admin panel; the backend enforces every permission. */
export const api = {
  get: <T>(path: string, query?: Query) => request<T>('GET', withQuery(path, query)),
  getPage,
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T = { result: string }>(path: string) => request<T>('DELETE', path)
}

/** A file picked on the device (document picker), for multipart uploads. */
export interface PickedFile {
  uri: string
  name: string
  mimeType?: string | null
  /** Web: the browser File. */
  file?: Blob | null
}

export function uploadFile<T>(path: string, field: string, file: PickedFile, onProgress?: UploadProgress) {
  return upload<T>(
    path,
    () => {
      const form = new FormData()
      if (file.file) form.append(field, file.file, file.name)
      else form.append(field, { uri: file.uri, name: file.name, type: file.mimeType || 'application/octet-stream' } as unknown as Blob)
      return form
    },
    onProgress
  )
}

/**
 * The Authorization header for authenticated downloads. The token is refreshed first only when it
 * has expired (read from the token itself), so a download needs no extra request.
 */
export async function authHeaders(): Promise<Record<string, string>> {
  await ensureFreshAccessToken()
  return { Authorization: `Bearer ${accessToken}` }
}

export { readError }

// ---- Worker ----

export const getProfile = () => request<Profile>('GET', '/api/worker/profile')
/** This worker's own performance; the backend only ever answers with the signed-in worker's figures. */
export const getMyPerformance = (query: { from: string; to: string }) =>
  request<MyPerformance>('GET', withQuery('/api/worker/performance', query))
/** This worker's own week, Sunday to Saturday; the backend only ever answers for the signed-in worker. */
/** This worker's own overall score since their first check; the backend only ever answers for the signed-in worker. */
export const getMyOverall = () => request<MyOverall>('GET', '/api/worker/performance/overall')
export const getMyWeek = (week?: string) => request<MyWeek>('GET', withQuery('/api/worker/performance/weekly', week ? { week } : {}))
/** This worker's own streak and awards; the backend only ever answers for the signed-in worker. */
export const getMyAwards = () => request<MyAwards>('GET', '/api/worker/awards')
export const getTodayChecks = () => request<CheckSummary[]>('GET', '/api/worker/checks/today')

/** Whether the plant is closed today (Plant Calendar). */
export interface PlantStatus {
  closed: boolean
  label?: string
  reason?: string | null
  /** True when today's machine day plan decides this status. */
  planned?: boolean
  /** Only when the worker's machines run by plan: whether the plant itself is closed today. */
  plantClosed?: boolean
  /** Today's machine day plan for this worker's machines; null when there is no plan. */
  machinePlan?: { planned: boolean; runningMachineIds: string[]; count: number } | null
}
export const getPlantStatus = () => request<PlantStatus>('GET', '/api/worker/plant-status')

/** Full address of a photo or video returned by the API. */
export const fileUrl = (url: string) => (/^https?:\/\//.test(url) ? url : `${apiUrl}${url}`)

/** A small version of a stored photo, for lists. A server that does not know it sends the full photo. */
export const thumbUrl = (url: string) => {
  const full = fileUrl(url)
  return `${full}${full.includes('?') ? '&' : '?'}thumb=1`
}

export function getHistory(query: HistoryQuery = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const qs = params.toString()
  return request<HistoryPage>('GET', `/api/worker/checks/history${qs ? `?${qs}` : ''}`)
}

export const getHistoryFilters = () => request<HistoryFilterOptions>('GET', '/api/worker/history/filters')

/**
 * Machines the admin has assigned to this worker, each with its running job and, per check
 * type, the mode, the open check and when the next check is due.
 */
export const getMyMachines = () => request<AssignedMachine[]>('GET', '/api/worker/machines')

/**
 * Start Job: a planned job, or a new one with its PO No. and Item Code. The server works out the job's
 * department from the Item Code (a planned job's own Item Code) and answers with it; only that
 * department's checks are done. An Item Code it cannot place is refused with a message for the worker.
 * The job waits for the returned Job Start check(s) before its scheduled checks begin.
 */
export const startJob = (machineId: string, job: { plannedJobId: string } | { jobNo: string; itemCode: string }) =>
  request<{ job: Job; startChecks: CheckSummary[]; department?: { id: string; code: string; name: string } }>(
    'POST',
    `/api/worker/machines/${machineId}/jobs`,
    job
  )

/**
 * The check plan of a job before it starts: the department the Item Code (or the planned job's Item
 * Code) names and every check of it, grouped by when it is done. Read only: nothing is created. An
 * Item Code the server cannot place is refused with a message for the worker, like Start Job.
 */
export const getJobPlan = (machineId: string, job: { plannedJobId: string } | { itemCode: string }) =>
  request<JobPlanPreview>('GET', withQuery(`/api/worker/machines/${machineId}/job-plan`, job))

/** End Job: returns the Job End check(s); the job completes when they are submitted. */
export const endJob = (jobId: string) => request<{ job: Job; endChecks: CheckSummary[] }>('POST', `/api/worker/jobs/${jobId}/end`)

/** A job with its history, handovers and this worker's open checks. */
export const getJob = (jobId: string) => request<JobDetail>('GET', `/api/worker/jobs/${jobId}`)

/** The shifts and the workers on this machine who can take the job over. */
export const getHandoverOptions = (jobId: string) => request<HandoverOptions>('GET', `/api/worker/jobs/${jobId}/handover-options`)

/** Handover Job: the job and its open checks move to that worker, who is notified. */
export const handoverJob = (jobId: string, data: { toUserId: string; shiftId: string | null; note: string }) =>
  request<{ job: Job; movedChecks: number }>('POST', `/api/worker/jobs/${jobId}/handover`, data)

/**
 * This device can reach the plant server, so it is on company Wi-Fi now (Company Wi-Fi rule). Sent while
 * the app is open; `token` names this phone (or browser) among the worker's devices.
 */
export const reportPresence = (token?: string | null) => request<void>('POST', '/api/worker/presence', token ? { token } : {})

export const registerPushToken = (token: string, platform: string, fcmToken?: string) =>
  request<void>('PUT', '/api/worker/push-token', fcmToken ? { token, platform, fcmToken } : { token, platform })

/** Web app: registers this browser's push subscription (endpoint + keys). */
export const registerWebPush = (subscription: PushSubscriptionJSON, platform: string) =>
  request<void>('PUT', '/api/worker/push-token', { kind: 'web', subscription, platform })

export const getWebPushKey = () => request<{ publicKey: string }>('GET', '/api/worker/push/web-key')

export type AlertStatus =
  | 'registered'
  | 'permission-denied'
  | 'no-project-id'
  | 'expo-go-unsupported'
  | 'insecure-context'
  | 'ios-needs-home-screen'
  | 'unsupported-browser'
  | 'error'

/** Tells the backend whether this device could turn on alerts, so "Test alert" can explain failures. */
export const reportAlertStatus = (status: AlertStatus, platform: string, detail?: string) =>
  request<void>('PUT', '/api/worker/push-status', { status, platform, detail: detail?.slice(0, 300) }).catch(() => undefined)

/** The worker's voice alert language; used from the next alert on, with no app update. */
export const setVoiceLanguage = (language: VoiceLanguage) =>
  request<{ voiceNotificationLanguage: VoiceLanguage }>('PUT', '/api/worker/voice-language', { language })

export const deletePushToken = (token: string) => request<void>('DELETE', '/api/worker/push-token', { token })
export const getCheckRecord = (checkId: string) => request<CheckRecord>('GET', `/api/worker/checks/${checkId}/record`)
/** Tasks marked as missed by the Super Admin that this worker has not seen yet, and closing one. */
export const getMissedNotices = () => request<MissedNotice[]>('GET', '/api/worker/missed-notices')
export const markMissedNoticeSeen = (id: string, markedAt: string) => request<void>('POST', `/api/worker/missed-notices/${id}/seen`, { markedAt })

export const getCheckForm = (checkId: string) => request<CheckForm>('GET', `/api/worker/checks/${checkId}`)

const deviceInfo = () =>
  Platform.OS === 'web'
    ? `web · ${typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 160) : 'browser'}`
    : `${Platform.OS} ${Platform.Version} · ${Constants.deviceName ?? 'unknown device'}`

/**
 * Adds one capture as the multipart field the backend expects: `photo` / `video` for the
 * overall check evidence, `photo:<parameterId>` / `video:<parameterId>` per parameter.
 */
function appendFile(form: FormData, field: string, capture: Capture) {
  const isPhoto = !field.startsWith('video')
  const name = isPhoto ? 'photo' : 'video'
  // Web app: the browser captured a real file.
  if (capture.blob) {
    const type = capture.mimeType || capture.blob.type || (isPhoto ? 'image/jpeg' : 'video/webm')
    const ext = type.includes('png') ? 'png' : type.includes('jpeg') ? 'jpg' : type.includes('mp4') ? 'mp4' : type.includes('quicktime') ? 'mov' : type.split('/')[1]?.split(';')[0] || 'bin'
    form.append(field, capture.blob, `${name}.${ext}`)
    return
  }
  const last = capture.uri.split('?')[0].split('/').pop() ?? ''
  const ext = last.includes('.') ? last.split('.').pop()!.toLowerCase() : isPhoto ? 'jpg' : 'mp4'
  const type = isPhoto ? (ext === 'png' ? 'image/png' : 'image/jpeg') : ext === 'mov' ? 'video/quicktime' : 'video/mp4'
  // React Native's XMLHttpRequest sends { uri, name, type } parts as files.
  form.append(field, { uri: capture.uri, name: `${name}.${ext}`, type } as unknown as Blob)
}

// ---- Photos and videos sent ahead ----
//
// Each photo and video starts uploading the moment it is taken, while the worker fills in the rest
// of the form; Submit then only names them (`staged`) and sends the readings. If a file could not
// be sent ahead (no connection, an older server) it simply goes with the submission as before.

interface SentAhead {
  /** The server's id for the file, or null when it could not be sent ahead. */
  done: Promise<string | null>
  progress: number
}
const sentAhead = new Map<string, SentAhead>()
const STAGED_MISSING = 'STAGED_UPLOAD_MISSING'

/** Starts uploading a capture in the background. Safe to call more than once for the same capture. */
export function sendAhead(kind: 'photo' | 'video', capture: Capture) {
  if (sentAhead.has(capture.uri)) return
  const entry: SentAhead = { progress: 0, done: Promise.resolve(null) }
  const progress = (f: number) => {
    entry.progress = f
  }
  // Resumable chunks first; the whole file in one request when this server or build cannot.
  entry.done = resumableUpload(kind, capture, progress)
    .catch((err) => {
      if (!(err instanceof NoResumableUpload)) throw err
      progress(0)
      return upload<{ uploadId?: string }>(
        '/api/worker/uploads',
        () => {
          const form = new FormData()
          appendFile(form, kind, capture)
          return form
        },
        progress
      ).then((r) => (typeof r?.uploadId === 'string' ? r.uploadId : null))
    })
    .catch(() => {
      // Sent with the submission instead.
      sentAhead.delete(capture.uri)
      return null
    })
  sentAhead.set(capture.uri, entry)
}

// ---- Resumable uploads (the server's upload service) ----
//
// A photo or video goes in chunks (2 MB by default). When the Wi-Fi drops, the app waits a moment,
// asks the server how many bytes arrived and goes on from there, for up to 15 minutes, instead of
// sending a whole video again. The server keeps the bytes of an unfinished upload for hours.

/** This server (an older one) or this app build cannot take chunks: send the whole file instead. */
class NoResumableUpload extends Error {}

interface UploadSessionState {
  uploadId: string
  size: number
  offset: number
  complete: boolean
  chunkSize: number
}

const SESSIONS = '/api/worker/upload-sessions'
const RESUME_WAIT_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]
const RESUME_GIVE_UP_MS = 15 * 60_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function resumableUpload(kind: 'photo' | 'video', capture: Capture, onProgress: UploadProgress): Promise<string> {
  if (!chunkUploadAvailable()) throw new NoResumableUpload()
  let source: ChunkSource
  try {
    source = openChunks(capture)
  } catch {
    throw new NoResumableUpload()
  }
  try {
    let session: UploadSessionState
    try {
      session = await request<UploadSessionState>('POST', SESSIONS, { kind, size: source.size, mimeType: capture.mimeType })
    } catch (err) {
      // An older server (no such address) or its upload service is down.
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) throw new NoResumableUpload()
      throw err
    }
    const id = session.uploadId
    let offset = session.offset
    const started = Date.now()
    let failures = 0
    while (offset < source.size) {
      onProgress(offset / source.size)
      try {
        await ensureFreshAccessToken()
        const body = await source.read(offset, session.chunkSize)
        const res = await sendChunk(`${apiUrl}${SESSIONS}/${id}?offset=${offset}`, {
          method: 'PUT',
          headers: { Accept: 'application/json', 'Content-Type': 'application/octet-stream', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
          body
        })
        const data = (await res.json().catch(() => null)) as (Partial<UploadSessionState> & { error?: string; code?: string }) | null
        if (res.ok && typeof data?.offset === 'number') {
          offset = data.offset
          failures = 0
          if (data.complete) break
          continue
        }
        // Out of step with the server (an answer that never arrived): go on from where it is.
        if (res.status === 409 && typeof data?.offset === 'number') {
          offset = data.offset
          continue
        }
        if (res.status === 401) {
          if (data?.code !== SHIFT_ENDED && (await tryRefresh())) continue
          throw new ApiError(401, data?.error ?? 'Session expired. Please sign in again.', data?.code)
        }
        // The session is gone (removed after hours of nothing): send the whole file instead.
        if (res.status === 404) throw new NoResumableUpload()
        // A refusal that sending again will not change (too large, too many waiting).
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 409 && res.status !== 429) {
          throw new ApiError(res.status, data?.error ?? `Server error (${res.status})`, data?.code)
        }
        throw new Error(`chunk refused (${res.status})`)
      } catch (err) {
        if (err instanceof NoResumableUpload || (err instanceof ApiError && err.status !== 0)) throw err
        // Wi-Fi dropped, server busy or restarting: wait, then ask where the upload is.
        failures++
        if (Date.now() - started > RESUME_GIVE_UP_MS) throw new ApiError(0, 'Sending took too long. Check the Wi-Fi and try again.')
        await sleep(RESUME_WAIT_MS[Math.min(failures - 1, RESUME_WAIT_MS.length - 1)])
        try {
          const now = await request<UploadSessionState>('GET', `${SESSIONS}/${id}`)
          offset = now.offset
          if (now.complete) break
        } catch (asked) {
          if (asked instanceof ApiError && asked.status === 404) throw new NoResumableUpload()
          // Still unreachable: the next round tries the chunk again from the same place.
        }
      }
    }
    onProgress(1)
    return id
  } finally {
    source.close()
  }
}

/**
 * Waits for the captures still uploading (reporting their progress) and returns the server ids of
 * those that were sent ahead, by capture uri.
 */
async function awaitSentAhead(captures: Capture[], onProgress?: UploadProgress): Promise<Map<string, string>> {
  const pending = captures.map((c) => [c.uri, sentAhead.get(c.uri)] as const).filter((p): p is readonly [string, SentAhead] => !!p[1])
  const ids = new Map<string, string>()
  if (!pending.length) return ids
  const report = () => onProgress?.(Math.min(0.99, pending.reduce((s, [, e]) => s + e.progress, 0) / pending.length))
  report()
  const timer = setInterval(report, 250)
  try {
    for (const [uri, entry] of pending) {
      const id = await entry.done
      if (id) ids.set(uri, id)
    }
  } finally {
    clearInterval(timer)
  }
  return ids
}

/** Forgets the captures sent ahead (used by a submission, or no longer on the server). */
function forgetSentAhead(captures: Capture[]) {
  for (const c of captures) sentAhead.delete(c.uri)
}

/**
 * Sends a submission naming the files sent ahead. Should the server no longer have one of them, it
 * is sent once more with every file attached.
 */
async function uploadWithSentAhead<T>(path: string, items: { field: string; capture: Capture }[], buildForm: (staged: Map<string, string>) => FormData, onProgress?: UploadProgress): Promise<T> {
  const captures = items.map((i) => i.capture)
  const ids = await awaitSentAhead(captures, onProgress)
  const staged = new Map<string, string>()
  for (const i of items) {
    const id = ids.get(i.capture.uri)
    if (id) staged.set(i.field, id)
  }
  try {
    const result = await upload<T>(path, () => buildForm(staged), onProgress)
    forgetSentAhead(captures)
    return result
  } catch (err) {
    if (!(err instanceof ApiError && err.code === STAGED_MISSING) || !staged.size) throw err
    forgetSentAhead(captures)
    onProgress?.(0)
    return upload<T>(path, () => buildForm(new Map()), onProgress)
  }
}

/** Adds the files: those sent ahead by id (the `staged` field), the rest attached. */
function appendEvidence(form: FormData, items: { field: string; capture: Capture }[], staged: Map<string, string>) {
  if (staged.size) form.append('staged', JSON.stringify(Object.fromEntries(staged)))
  for (const i of items) if (!staged.has(i.field)) appendFile(form, i.field, i.capture)
}

export interface CheckSubmission {
  itemCode: string
  jobNo: string
  machineId?: string
  /** Readings, and the parameters marked Not Applicable with their reason. */
  values: SubmitValue[]
  /** Every photo and video, per parameter and overall (see EvidenceUpload). */
  media: EvidenceUpload[]
}

export function submitCheck(checkId: string, data: CheckSubmission, onProgress?: UploadProgress) {
  return uploadWithSentAhead<SubmitResult>(
    `/api/worker/checks/${checkId}/submit`,
    data.media,
    (staged) => {
      const form = new FormData()
      // Text fields go first, so the server has them even if the upload is cut short.
      form.append('itemCode', data.itemCode)
      form.append('jobNo', data.jobNo)
      if (data.machineId) form.append('machineId', data.machineId)
      form.append('values', JSON.stringify(data.values))
      form.append(
        'evidence',
        JSON.stringify(
          data.media.map((m) => ({
            field: m.field,
            capturedAt: m.capture.capturedAt,
            ...(m.capture.durationSeconds != null ? { durationSeconds: m.capture.durationSeconds } : {})
          }))
        )
      )
      form.append('deviceInfo', deviceInfo())
      // Legacy fields for the overall check photo/video, still read by older servers.
      const overallPhoto = data.media.find((m) => m.field === 'photo')
      const overallVideo = data.media.find((m) => m.field === 'video')
      if (overallPhoto) form.append('photoCapturedAt', overallPhoto.capture.capturedAt)
      if (overallVideo) {
        form.append('videoCapturedAt', overallVideo.capture.capturedAt)
        if (overallVideo.capture.durationSeconds != null) {
          form.append('videoDurationSeconds', String(overallVideo.capture.durationSeconds))
        }
      }
      appendEvidence(form, data.media, staged)
      return form
    },
    onProgress
  )
}

export function submitException(
  checkId: string,
  data: { reason: string; remark: string; readingValue?: string; result?: 'PASS' | 'FAIL'; photo: Capture | null; video: Capture | null; itemCode: string; jobNo: string; machineId?: string },
  onProgress?: UploadProgress
) {
  const items = [
    ...(data.photo ? [{ field: 'photo', capture: data.photo }] : []),
    ...(data.video ? [{ field: 'video', capture: data.video }] : [])
  ]
  return uploadWithSentAhead<CheckSummary>(
    `/api/worker/checks/${checkId}/exception`,
    items,
    (staged) => {
      const form = new FormData()
      form.append('reason', data.reason)
      form.append('remark', data.remark)
      form.append('itemCode', data.itemCode)
      form.append('jobNo', data.jobNo)
      if (data.machineId) form.append('machineId', data.machineId)
      form.append('deviceInfo', deviceInfo())
      if (data.readingValue) form.append('readingValue', data.readingValue)
      if (data.result) form.append('result', data.result)
      if (data.photo) form.append('photoCapturedAt', data.photo.capturedAt)
      if (data.video) {
        form.append('videoCapturedAt', data.video.capturedAt)
        if (data.video.durationSeconds != null) form.append('videoDurationSeconds', String(data.video.durationSeconds))
      }
      appendEvidence(form, items, staged)
      return form
    },
    onProgress
  )
}

// ---- Leave and shift changes (backend routes/leave.ts) ----

export const getLeaveOverview = () => request<LeaveOverview>('GET', '/api/worker/leave')

/** How many leave days a request would count (weekly offs and holidays left out), or why it is refused. */
export const previewLeave = (body: { leaveTypeId: string; dayPart: DayPart; startDate: string; endDate: string }) =>
  request<{ days: number; skipped: number }>('POST', '/api/worker/leave/preview', body)

/** Sends the form fields, and the document when there is one, as one multipart request. */
function sendWithFile<T>(path: string, fields: Record<string, string>, file: PickedFile | null) {
  return upload<T>(path, () => {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    if (file) {
      if (file.file) form.append('attachment', file.file, file.name)
      else form.append('attachment', { uri: file.uri, name: file.name, type: file.mimeType || 'application/octet-stream' } as unknown as Blob)
    }
    return form
  })
}

export const applyForLeave = (fields: { leaveTypeId: string; dayPart: DayPart; startDate: string; endDate: string; reason: string; customType?: string; requestedTime?: string; requestedTimeTo?: string; machineToId?: string; approverId?: string; participantIds?: string }, file: PickedFile | null) =>
  sendWithFile<MyLeaveRequest>('/api/worker/leave/requests', Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Record<string, string>, file)

export const requestShiftChange = (fields: { requestedShiftId: string; startDate: string; endDate: string; reason: string }, file: PickedFile | null) =>
  sendWithFile<MyShiftChange>('/api/worker/leave/shift-changes', fields, file)

export const cancelLeaveRequest = (id: string) => request<MyLeaveRequest>('POST', `/api/worker/leave/requests/${id}/cancel`)
export const cancelShiftChange = (id: string) => request<MyShiftChange>('POST', `/api/worker/leave/shift-changes/${id}/cancel`)

// ---- Machine breakdowns (backend routes/breakdowns.ts) ----

export const getMyBreakdowns = () => request<MyBreakdowns>('GET', '/api/worker/breakdowns')
/** Report a breakdown with the photo taken as proof (multipart, like an exception). */
export const reportBreakdown = (data: { machineId: string; reason: string; photo: Capture }) =>
  upload<Breakdown>('/api/worker/breakdowns', () => {
    const form = new FormData()
    form.append('machineId', data.machineId)
    form.append('reason', data.reason)
    form.append('photoCapturedAt', data.photo.capturedAt)
    appendFile(form, 'photo', data.photo)
    return form
  })
/** Maintenance: the machine runs again, so the tasks start now. */
export const finishMaintenance = (id: string) => request<Breakdown>('POST', `/api/worker/breakdowns/${id}/finish`)
export const cancelBreakdown = (id: string) => request<Breakdown>('POST', `/api/worker/breakdowns/${id}/cancel`)
