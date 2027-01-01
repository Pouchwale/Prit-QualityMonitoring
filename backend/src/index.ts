import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import { config } from './config'
import { createAdminWebApp, createApp } from './app'
import { removeLegacyPlantLabel } from './db/cleanupLegacy'
import { ensureSuperAdmin } from './db/ensureSuperAdmin'
import { ensureHodPermissions } from './db/ensureHodPermissions'
import { ensureNewParameters } from './db/ensureNewParameters'
import { ensureCheckTypes } from './db/ensureCheckTypes'
import { ensurePouchCheckTypes } from './db/ensurePouchCheckTypes'
import path from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { db } from './db/client'
import { hasChecksComingDue, prepareChecks, refreshStatuses } from './services/checkGenerator'
import { fixHolidayCalendar2026Adjustments, importHolidayCalendar2026 } from './db/holidayCalendar2026'
import { ensureWeeklyOffSetting, purgeAllClosedDays } from './services/plantCalendar'
import { ensureDefaultWeeklyRules } from './services/weeklyRules'
import { adoptExistingFutureEntries } from './services/calendarYears'
import { checkPushReceipts, notifyDueChecks } from './services/notifications'
import { sendPresenceProbes } from './services/wifiRule'
import { cleanOldTempFiles, kickVideoOptimization, videoOptimizationEnabled } from './services/mediaOptimizer'
import { cleanStagedFiles } from './services/uploads'
import { ensureOnDutyType } from './services/leave'
import { runReportJobs } from './microservices/report/jobs'
import { purgeExpiredRevokedTokens } from './routes/auth'
import { syncRollSheetIfDue } from './services/rollCheck'
import { runShiftLoginTick } from './services/workerShifts'
import { changeFridayShifts } from './services/fridayShiftChange'
import { cleanLeftovers, isMaintenance } from './services/backup'
import { cleanUploadSessions } from './microservices/upload/app'
import { onShutdown } from './microservices/shared/lifecycle'

// Under the supervisor: stop cleanly when it asks (or when its window is closed).
if (config.services.split) onShutdown('api', () => undefined)

// Bring the database up to date before serving requests. New code can reach a running backend
// (e.g. `npm run dev` reloads on save) before anyone runs `npm run db:migrate`; without this the
// API would query columns that do not exist yet. Already-applied migrations are skipped.
try {
  await migrate(db, { migrationsFolder: path.resolve(process.cwd(), 'drizzle') })
} catch (err) {
  console.error('Database migration failed; the backend cannot start safely.', err)
  process.exit(1)
}
// If this fails the HOD role simply has no access until the next start.
await ensureHodPermissions().catch((err) => console.error('HOD default permissions failed', err))

const app = createApp()

/**
 * Every minute: create today's scheduled checks, move them to DUE, and notify the
 * workers assigned to those machines. This runs even when nobody has the app open.
 */
const TICK_MS = 60_000

/** True while a tick runs: a slow tick (a report being emailed) is never overlapped by the next one. */
let ticking = false

async function tick() {
  // A restore is changing the data: wait for the next minute.
  if (ticking || isMaintenance()) return
  ticking = true
  try {
    // Friday: QC workers go from Shift A to B and back, before the day's checks are made.
    const shiftChanges = await changeFridayShifts().catch((err) => console.error('Friday shift change failed', err))
    if (shiftChanges) console.log(`Friday shift change: ${shiftChanges} worker(s) moved to the other shift`)
    await prepareChecks([new Date()])
    const sent = await notifyDueChecks()
    if (sent.messages) console.log(`Notified ${sent.messages} device(s) about ${sent.checks} due check(s)`)
    await checkPushReceipts()
    // Company Wi-Fi rule: probe unseen phones of workers on shift (does nothing while the rule is off).
    await sendPresenceProbes().catch((err) => console.error('[Wi-Fi rule] Presence probes failed', err))
    await purgeExpiredRevokedTokens()
    // Roll Check: Google can take a minute to answer, so the tick does not wait for it.
    syncRollSheetIfDue().catch((err) => console.error('[Roll Check] Reading the Google Sheet failed:', err instanceof Error ? err.message : err))
    // Workers' shift sign-in: logouts at shift end and shift-start login reminders.
    const shiftLogin = await runShiftLoginTick()
    if (shiftLogin.reminders || shiftLogin.autoLoggedOut) {
      console.log(`Shift sign-in: ${shiftLogin.reminders} reminder(s) sent, ${shiftLogin.autoLoggedOut} worker(s) logged out at shift end`)
    }
    // With the services split the report service sends the scheduled report emails (their PDFs are
    // the heavy part); on its own the API does it here.
    if (!config.services.split) await runReportJobs()
  } catch (err) {
    console.error('Scheduler tick failed', err)
  } finally {
    ticking = false
  }
}

/** How often the server looks for a check that has reached its time. */
const DUE_WATCH_MS = 5_000
let watchingDue = false

/**
 * A locked check opens and its alert goes out within seconds of its time, not at the next minute's
 * tick. It has its own guard, so a slow tick (a report being emailed) never holds an alert back;
 * opening and alerting are safe to run alongside the tick.
 */
async function watchDueChecks() {
  if (watchingDue || isMaintenance()) return
  watchingDue = true
  try {
    if (await hasChecksComingDue()) {
      await refreshStatuses()
      const sent = await notifyDueChecks()
      if (sent.messages) console.log(`Notified ${sent.messages} device(s) about ${sent.checks} due check(s)`)
    }
  } catch (err) {
    console.error('Watching for due checks failed', err)
  } finally {
    watchingDue = false
  }
}

const addresses = (protocol: string, port: number) =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `${protocol}://${i!.address}:${port}`)

/**
 * Node ends any request still arriving after 5 minutes. A check with videos sent over weak factory
 * Wi-Fi can take longer, so the servers that take uploads allow 20 minutes: longer than the app's
 * own 15-minute limit, so the worker sees the app's clear message instead of a cut connection.
 */
const UPLOAD_REQUEST_TIMEOUT_MS = 20 * 60_000
const forUploads = <T extends { requestTimeout: number }>(server: T) => {
  server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS
  return server
}

// HTTPS alongside HTTP when a certificate is configured (see config.httpsPort).
if (config.httpsKeyFile && config.httpsCertFile) {
  const credentials = { key: fs.readFileSync(config.httpsKeyFile), cert: fs.readFileSync(config.httpsCertFile) }
  forUploads(https.createServer(credentials, app)).listen(config.httpsPort, '0.0.0.0', () => {
    const lan = addresses('https', config.httpsPort)
    console.log(`HTTPS on https://localhost:${config.httpsPort}${lan.length ? ` and ${lan.join(', ')}` : ''}`)
    if (lan.length) console.log(`Worker web app (iPhone/PC): ${lan[0]}/app/`)
  })
}

// The admin panel for desktop browsers, on its own port.
if (config.adminPort) {
  http.createServer(createAdminWebApp()).listen(config.adminPort, '0.0.0.0', () => {
    const lan = addresses('http', config.adminPort)
    console.log(`Admin panel (desktop): ${lan.length ? lan.join(', ') : `http://localhost:${config.adminPort}`}`)
  })
}

forUploads(http.createServer(app)).listen(config.port, '0.0.0.0', () => {
  const lan = addresses('http', config.port)
  console.log(`Quality backend running on http://localhost:${config.port}`)
  if (lan.length) console.log(`On the factory network: ${lan.join(', ')}`)
  if (lan.length && !config.httpsKeyFile) {
    console.log(`Worker web app: ${lan[0]}/app/ (set HTTPS_KEY_FILE/HTTPS_CERT_FILE for iPhone camera preview and notifications)`)
  }

  // With the services split (src/supervisor.ts) the media service compresses videos and cleans
  // temporary files, and the upload service removes files sent ahead but never submitted.
  if (!config.services.split) {
    // Videos left waiting for compression by a restart, and old temporary upload files.
    if (config.media.optimize && !videoOptimizationEnabled()) console.warn('Video compression is off: ffmpeg was not found (set FFMPEG_PATH).')
    cleanOldTempFiles()
      .then(() => kickVideoOptimization())
      .catch((err) => console.error('Media clean-up failed', err))
    // Videos waiting for a retry of their compression: checked every minute.
    setInterval(() => void kickVideoOptimization(), 60_000)
    // Photos and videos sent ahead but never submitted, and other old temporary files: every hour.
    setInterval(() => {
      Promise.all([cleanStagedFiles(), cleanOldTempFiles(), cleanUploadSessions()]).catch((err) => console.error('Media clean-up failed', err))
    }, 60 * 60_000)
  }
  // Work left by a backup or restore stopped by a restart (temporary database, unfinished files).
  cleanLeftovers().catch((err) => console.error('Backup clean-up failed', err))
  removeLegacyPlantLabel().catch((err) => console.error('Settings cleanup failed', err))
  ensureSuperAdmin().catch((err) => console.error('Super Admin check failed', err))
  // The On Duty request type of the worker app's Leave (services/leave.ts).
  ensureOnDutyType()
    .then((made) => made && console.log('Leave: created the On Duty request type.'))
    .catch((err) => console.error('On Duty type check failed', err))
  ensureNewParameters()
    .then((added) => added && console.log(`Parameters: added ${added} new quality parameter(s) as optional on every check type.`))
    // The Label and Sleeve department check types, after the parameters they share.
    .then(() => ensureCheckTypes())
    .then((made) => made && console.log(`Check Types: created ${made} department check type(s) (Label, Sleeve).`))
    .then(() => ensurePouchCheckTypes())
    .then((made) => made && console.log(`Check Types: ensured Pouch check type(s) (Pouch Printing IPQC, Pouch QC).`))
    .catch((err) => console.error('Adding the new parameters failed', err))
  // Load the 2026 company holiday calendar (once), then give every stored check its worker,
  // both before the first scheduler pass.
  ensureWeeklyOffSetting()
    .then(() => importHolidayCalendar2026())
    .then(() => fixHolidayCalendar2026Adjustments())
    // Annual calendars (2027+): Thursday weekly rule, and any 2027+ dates entered before.
    .then(() => ensureDefaultWeeklyRules())
    .then(() => adoptExistingFutureEntries())
    .catch((err) => console.error('Holiday calendar import failed', err))
    // Closed dates (weekly off, holidays) keep no open or Missed checks, however old.
    .then(() => purgeAllClosedDays())
    .then((removed) => removed && console.log(`Plant Calendar: removed ${removed} unsubmitted check(s) on closed dates.`))
    .catch((err) => console.error('Closed-day cleanup failed', err))
    .finally(() => {
      tick()
      setInterval(tick, TICK_MS)
      setInterval(watchDueChecks, DUE_WATCH_MS)
    })
})
