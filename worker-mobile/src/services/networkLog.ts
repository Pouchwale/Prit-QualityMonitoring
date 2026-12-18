import { AppState, Platform } from 'react-native'
import { api, getApiUrl } from './api'
import { draftStorage } from './storage'

/**
 * Network log: while the app is open, asks the server every CHECK_MS whether it can be reached and
 * keeps each unbroken stretch of answers (ONLINE) or failures (OFFLINE) on the phone, with the time
 * each began and last held. The stretches go to the server whenever it can be reached
 * (POST /api/worker/network-log), so the admin panel's Network Log shows when a worker's phone lost
 * the connection, even though the server itself could not see the phone then.
 *
 * Time the app was in the background or closed is not recorded.
 */

const CHECK_MS = 15_000
const TIMEOUT_MS = 6_000
const SEND_MS = 60_000
const STORE_KEY = '__network-log'
/** At most this many stretches waiting on the phone (the oldest go first). */
const MAX_KEPT = 400

export interface Span {
  id: string
  state: 'ONLINE' | 'OFFLINE'
  startedAt: string
  endedAt: string
  failures: number
  lastError?: string | null
}

let spans: Span[] = []
/** The stretch still growing (null after the app went to the background). */
let current: Span | null = null
let loaded = false
let running = false
let timer: ReturnType<typeof setInterval> | null = null
let sub: { remove: () => void } | null = null
let lastSent = 0
let sending = false

const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })

const platformName = () => (Platform.OS === 'web' ? (/iphone|ipad/i.test(globalThis.navigator?.userAgent ?? '') ? 'ios-web' : 'web') : Platform.OS)

async function load() {
  if (loaded) return
  loaded = true
  try {
    const saved = await draftStorage.get(STORE_KEY)
    if (saved) spans = (JSON.parse(saved) as Span[]).filter((s) => s && s.id && s.state)
  } catch {
    spans = []
  }
}

async function save() {
  if (spans.length > MAX_KEPT) spans = spans.slice(spans.length - MAX_KEPT)
  await draftStorage.set(STORE_KEY, JSON.stringify(spans))
}

/** One question to the server: can it be reached right now? */
async function reachable(): Promise<{ ok: boolean; error?: string }> {
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${getApiUrl()}/api/health`, { signal: controller.signal, cache: 'no-store' })
    return res.ok ? { ok: true } : { ok: false, error: `Server answered ${res.status}` }
  } catch (err) {
    return { ok: false, error: controller.signal.aborted ? `No answer in ${TIMEOUT_MS / 1000} s` : err instanceof Error ? err.message.slice(0, 120) : 'No connection' }
  } finally {
    clearTimeout(t)
  }
}

function record(ok: boolean, error?: string) {
  const now = new Date().toISOString()
  const state = ok ? 'ONLINE' : 'OFFLINE'
  if (current && current.state === state) {
    current.endedAt = now
    if (!ok) {
      current.failures += 1
      current.lastError = error ?? current.lastError
    }
    return
  }
  current = { id: uuid(), state, startedAt: now, endedAt: now, failures: ok ? 0 : 1, lastError: ok ? null : (error ?? null) }
  spans.push(current)
}

async function send(force = false) {
  if (sending || !spans.length) return
  if (!force && Date.now() - lastSent < SEND_MS) return
  sending = true
  try {
    const batch = spans.slice(-MAX_KEPT)
    await api.post('/api/worker/network-log', { platform: platformName(), spans: batch })
    lastSent = Date.now()
    // Sent: keep only the stretch still growing, so it is sent again as it grows.
    spans = current && batch.includes(current) ? [current] : []
    await save()
  } catch {
    // Sent with the next successful check.
  } finally {
    sending = false
  }
}

async function tick() {
  if (AppState.currentState !== 'active') return
  await load()
  const { ok, error } = await reachable()
  const changed = !current || current.state !== (ok ? 'ONLINE' : 'OFFLINE')
  record(ok, error)
  await save()
  // Back online after a gap: send at once, so the panel shows it without waiting.
  if (ok) await send(changed)
}

/** Starts recording (signed-in worker). Safe to call again. */
export function startNetworkLog() {
  if (running) return
  running = true
  void tick()
  timer = setInterval(() => void tick(), CHECK_MS)
  sub = AppState.addEventListener('change', (state) => {
    if (state === 'active') void tick()
    // In the background nothing is checked: the stretch ends here, and a new one starts on return.
    else current = null
  })
}

/** Stops recording (signed out). What is still waiting is sent first when possible. */
export async function stopNetworkLog() {
  if (!running) return
  running = false
  if (timer) clearInterval(timer)
  sub?.remove()
  timer = null
  sub = null
  current = null
  await send(true)
}
