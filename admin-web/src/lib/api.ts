import type { CurrentUser } from '../types'
import { friendlyMessage } from './friendlyError'

/** Backend address. Set VITE_API_URL to override; defaults to port 4000 on the same host. */
export const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) || `${window.location.protocol}//${window.location.hostname}:4000`).replace(/\/$/, '')

/** Turns a signed media link like /media/...?exp=&sig= into a full URL. */
export const mediaUrl = (url: string) => (/^https?:\/\//.test(url) ? url : `${API_URL}${url}`)

const ACCESS_KEY = 'quality.admin.accessToken'
const REFRESH_KEY = 'quality.admin.refreshToken'

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

let unauthorizedHandler: (() => void) | null = null
export function onUnauthorized(handler: () => void) {
  unauthorizedHandler = handler
}

/**
 * The sign-in is kept in this browser tab only (sessionStorage): a page refresh keeps it, closing the
 * tab ends it, and a new tab asks for the ID and password.
 */
const storage = {
  get: (key: string) => {
    try {
      return sessionStorage.getItem(key)
    } catch {
      return null
    }
  },
  set: (key: string, value: string) => {
    try {
      sessionStorage.setItem(key, value)
    } catch {
      /* storage unavailable */
    }
  },
  remove: (key: string) => {
    try {
      sessionStorage.removeItem(key)
    } catch {
      /* storage unavailable */
    }
  }
}

// Sign-ins saved by older versions, which outlived the tab.
try {
  localStorage.removeItem(ACCESS_KEY)
  localStorage.removeItem(REFRESH_KEY)
} catch {
  /* storage unavailable */
}

function saveTokens(tokens: { accessToken: string; refreshToken: string }) {
  storage.set(ACCESS_KEY, tokens.accessToken)
  storage.set(REFRESH_KEY, tokens.refreshToken)
}

export function clearTokens() {
  storage.remove(ACCESS_KEY)
  storage.remove(REFRESH_KEY)
}

export const hasSession = () => !!(storage.get(ACCESS_KEY) || storage.get(REFRESH_KEY))

async function send(path: string, init: RequestInit) {
  try {
    return await fetch(`${API_URL}${path}`, init)
  } catch {
    throw new ApiError(0, `Cannot reach the server at ${API_URL}. Is the backend running?`)
  }
}

async function errorMessage(res: Response) {
  try {
    const body = await res.json()
    if (typeof body?.error === 'string') return body.error
  } catch {
    /* not JSON */
  }
  return `Request failed (${res.status})`
}

/**
 * Swaps the refresh token for a new pair. Resolves false only when the server refuses the refresh
 * token (401/403): the session is really over. A network error or a server fault (5xx) rejects
 * instead, so the caller keeps the tokens and shows the error; the next request can try again.
 */
let refreshing: Promise<boolean> | null = null
function refresh(): Promise<boolean> {
  const token = storage.get(REFRESH_KEY)
  if (!token) return Promise.resolve(false)
  refreshing ??= (async () => {
    try {
      const res = await send('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: token })
      })
      if (res.status === 401 || res.status === 403) return false
      if (!res.ok) throw new ApiError(res.status, await errorMessage(res))
      saveTokens(await res.json())
      return true
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

/** A request that is still refused after refreshing: the session is over, so sign out here. */
async function endSession(res: Response): Promise<never> {
  clearTokens()
  unauthorizedHandler?.()
  throw new ApiError(401, await errorMessage(res))
}

type Query = Record<string, string | number | boolean | null | undefined>

function withQuery(path: string, query?: Query) {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const qs = params.toString()
  return qs ? `${path}?${qs}` : path
}

async function requestResponse(method: string, path: string, body?: unknown, retry = true): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const token = storage.get(ACCESS_KEY)
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await send(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })

  if (res.status === 401 && retry && (await refresh())) return requestResponse(method, path, body, false)
  if (res.status === 401) return endSession(res)
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))
  return res
}

async function request<T>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
  const res = await requestResponse(method, path, body, retry)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/**
 * A list the server pages: the rows of this page, plus how many entries the filters match in
 * total (the `X-Total-Count` header). Servers that do not send it report the rows they returned.
 * `truncated` is set when the server capped the list (`X-Truncated: 1`), so totals worked out from
 * the rows are not exact.
 */
export interface Page<T> {
  rows: T[]
  total: number
  truncated: boolean
}

async function getPage<T>(path: string, query?: Query): Promise<Page<T>> {
  const res = await requestResponse('GET', withQuery(path, query))
  const rows = (await res.json()) as T[]
  const header = res.headers.get('X-Total-Count')
  const total = header === null ? NaN : Number(header)
  return {
    rows,
    total: Number.isFinite(total) && total >= 0 ? total : rows.length,
    truncated: res.headers.get('X-Truncated') === '1'
  }
}

export const api = {
  get: <T>(path: string, query?: Query) => request<T>('GET', withQuery(path, query)),
  getPage,
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T = { result: 'deleted' | 'disabled' }>(path: string) => request<T>('DELETE', path)
}

/** Sends a file (multipart form) with the signed-in user's token and returns the JSON response. */
export async function upload<T>(path: string, form: FormData, query?: Query, retry = true): Promise<T> {
  const token = storage.get(ACCESS_KEY)
  const res = await send(withQuery(path, query), {
    method: 'POST',
    headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: form
  })
  if (res.status === 401 && retry && (await refresh())) return upload<T>(path, form, query, false)
  if (res.status === 401) return endSession(res)
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))
  return (await res.json()) as T
}

/** Like `upload`, reporting progress (0–1) as the file is sent: for large files such as backups. */
export function uploadWithProgress<T>(path: string, form: FormData, onProgress: (fraction: number) => void, retry = true): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_URL}${path}`)
    const token = storage.get(ACCESS_KEY)
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.setRequestHeader('Accept', 'application/json')
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onerror = () => reject(new ApiError(0, `Cannot reach the server at ${API_URL}. Is the backend running?`))
    xhr.onload = async () => {
      let body: { error?: string } | null = null
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        /* not JSON */
      }
      if (xhr.status === 401 && retry && (await refresh().catch(() => false))) {
        uploadWithProgress<T>(path, form, onProgress, false).then(resolve, reject)
        return
      }
      if (xhr.status === 401) {
        clearTokens()
        unauthorizedHandler?.()
      }
      if (xhr.status < 200 || xhr.status >= 300) reject(new ApiError(xhr.status, typeof body?.error === 'string' ? body.error : `Request failed (${xhr.status})`))
      else resolve(body as T)
    }
    xhr.send(form)
  })
}

/** Fetches a protected file (e.g. an uploaded document) as a blob for previewing. */
export async function fetchBlob(path: string, retry = true): Promise<Blob> {
  const token = storage.get(ACCESS_KEY)
  const res = await send(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
  if (res.status === 401 && retry && (await refresh())) return fetchBlob(path, false)
  if (res.status === 401) return endSession(res)
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))
  return res.blob()
}

/**
 * Downloads a file (e.g. the report PDF) with the signed-in user's token and saves it
 * with the filename the server sends.
 */
export async function download(path: string, query?: Query, fallbackName = 'download', retry = true): Promise<string> {
  const token = storage.get(ACCESS_KEY)
  const res = await send(withQuery(path, query), {
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  })
  if (res.status === 401 && retry && (await refresh())) return download(path, query, fallbackName, false)
  if (res.status === 401) return endSession(res)
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))

  const disposition = res.headers.get('content-disposition') ?? ''
  const name = /filename="?([^"]+)"?/.exec(disposition)?.[1] ?? fallbackName
  const url = URL.createObjectURL(await res.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  return name
}

/** Like `download`, but sends a JSON body (e.g. a confirmation password that must not be in the address). */
export async function downloadPost(path: string, body: unknown, fallbackName = 'download', retry = true): Promise<string> {
  const token = storage.get(ACCESS_KEY)
  const res = await send(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  })
  if (res.status === 401 && retry && (await refresh())) return downloadPost(path, body, fallbackName, false)
  if (res.status === 401) return endSession(res)
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))

  const name = /filename="?([^"]+)"?/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName
  const url = URL.createObjectURL(await res.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  return name
}

export async function login(employeeId: string, password: string): Promise<CurrentUser> {
  const res = await send('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId, password, app: 'admin' })
  })
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res))
  const data = await res.json()
  saveTokens(data)
  return data.user
}

/** Signs out on the server too: the refresh token is sent so the server revokes it. */
export async function logout() {
  try {
    await request('POST', '/api/auth/logout', { refreshToken: storage.get(REFRESH_KEY) ?? undefined }, false)
  } catch {
    /* ignore */
  }
  clearTokens()
}

export async function changePassword(currentPassword: string, newPassword: string) {
  const tokens = await api.post<{ accessToken: string; refreshToken: string }>('/api/auth/change-password', {
    currentPassword,
    newPassword
  })
  saveTokens(tokens)
}

/** What went wrong in plain words, with what to do next; technical details are never shown (lib/friendlyError.ts). */
export const errorText = (err: unknown) => friendlyMessage(err)
