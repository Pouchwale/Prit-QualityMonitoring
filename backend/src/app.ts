import fs from 'node:fs'
import path from 'node:path'
import express, { Router } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { config } from './config'
import { authenticate, requireRole } from './lib/auth'
import { hodReadOnly, masterData } from './lib/permissions'
import { guardActivation } from './lib/activation'
import { activities, departmentMappings, departments, machines, parameters, schedules, shifts } from './db/schema'
import { errorHandler, notFound } from './lib/http'
import { authRouter } from './routes/auth'
import { leaveRouter, workerLeaveRouter } from './routes/leave'
import { breakdownsRouter, workerBreakdownRouter } from './routes/breakdowns'
import { departmentsRouter } from './routes/departments'
import { departmentMappingsRouter } from './routes/departmentMappings'
import { apiKeysRouter } from './routes/apiKeys'
import { rollCheckRouter } from './routes/rollCheck'
import { shiftAccessRouter, shiftsRouter } from './routes/shifts'
import { machinesRouter } from './routes/machines'
import { parametersRouter } from './routes/parameters'
import { activitiesRouter } from './routes/activities'
import { schedulesRouter } from './routes/schedules'
import { plantCalendarRouter } from './routes/plantCalendar'
import { machineDaysRouter } from './routes/machineDays'
import { calendarYearsRouter, weeklyRulesRouter } from './routes/calendarYears'
import { usersRouter } from './routes/users'
import { monitoringRouter } from './routes/monitoring'
import { exceptionConfigRouter } from './routes/exceptionConfig'
import { performanceRouter } from './routes/performance'
import { networkLogRouter, workerNetworkRouter } from './routes/networkLog'
import { jobsRouter } from './routes/jobs'
import { workerRouter } from './routes/worker'
import { accessRouter } from './routes/access'
import { deletionsRouter } from './routes/deletions'
import { deviceRouter } from './routes/deviceVoice'
import { reportSharingRouter } from './routes/reportSharing'
import { backupDownload, backupJobStatus, backupRouter } from './routes/backup'
import { isMaintenance } from './services/backup'
import { HttpError } from './lib/http'
import { serveSignedMedia } from './lib/mediaLinks'
import { gzipJson, gzipStatic } from './lib/gzip'
import { requestLogger } from './lib/requestLog'
import { systemRouter } from './routes/system'
import { proxyToService } from './lib/serviceProxy'
import { createUploadRouter } from './microservices/upload/app'
import { isReportRoute } from './microservices/report/routes'

export function createApp() {
  const app = express()
  // Request ids, structured logs and live metrics (lib/requestLog.ts), before everything else.
  app.use(requestLogger)
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
  // Browsers ignore (and warn about) these on plain HTTP; send them only over HTTPS.
  app.use((req, res, next) => {
    if (!req.secure) {
      res.removeHeader('Cross-Origin-Opener-Policy')
      res.removeHeader('Origin-Agent-Cluster')
    }
    next()
  })
  // The admin panel runs on another port of the same host, so its origin is allowed; so are
  // localhost (development) and CORS_ORIGINS. Other web sites cannot call the API from a browser.
  // Expose Content-Disposition so the admin site can read download filenames.
  app.use(
    cors((req, callback) => {
      const origin = req.headers.origin
      callback(null, {
        origin: !origin || isAllowedOrigin(origin, req.headers.host),
        exposedHeaders: ['Content-Disposition', 'X-Total-Count', 'X-Truncated']
      })
    })
  )
  // Resumable uploads (Phase 4): the upload service, before the JSON parser so the body is passed on
  // untouched. With the services split it is its own process (forwarded); otherwise it runs here.
  app.use('/api/worker/upload-sessions', (_req, res, next) => {
    if (!isMaintenance()) return next()
    res.status(503).json({ error: 'The system is being restored from a backup. Please try again in a few minutes.', code: 'MAINTENANCE' })
  })
  if (config.services.split) app.use('/api/worker/upload-sessions', proxyToService('upload', config.services.uploadPort))
  else app.use('/api/worker/upload-sessions', authenticate, requireRole('WORKER'), createUploadRouter())
  // PDFs and Excel files: built by the report service (its own process, same code), so a month's
  // report with hundreds of photos never stops the API answering workers (it blocked it for 23 s).
  if (config.services.split && config.services.name === 'api') {
    const toReports = proxyToService('report', config.services.reportPort)
    app.use((req, res, next) => {
      if (!isReportRoute(req.method, req.path)) return next()
      if (isMaintenance()) {
        res.status(503).json({ error: 'The system is being restored from a backup. Please try again in a few minutes.', code: 'MAINTENANCE' })
        return
      }
      toReports(req, res, next)
    })
  }
  app.use(express.json({ limit: '1mb' }))
  // JSON answers gzipped: lists and screens load faster on the factory Wi-Fi (lib/gzip.ts).
  app.use(gzipJson)

  app.get('/api/health', (_req, res) => {
    // `maintenance`: a restore is running here; the report service waits with its scheduled emails.
    res.json({ ok: true, ...(isMaintenance() ? { maintenance: true } : {}) })
  })

  // Backup & Restore: a job's progress and one-time download links, outside the sign-in check so
  // they keep working while a restore pauses everything else (routes/backup.ts).
  app.get('/api/backup-jobs/:id', backupJobStatus)
  app.get('/api/backup-download/:ticket', backupDownload)
  // While a restore changes the live data, everything else waits (services/backup.ts).
  app.use((_req, res, next) => {
    if (!isMaintenance()) return next()
    res.status(503).json({ error: 'The system is being restored from a backup. Please try again in a few minutes.', code: 'MAINTENANCE' })
  })

  // Evidence files: only through signed, short-lived links handed out by permission-checked APIs.
  serveSignedMedia(app)

  serveWorkerWebApp(app)

  app.use('/api/auth', authRouter)

  // Worker mobile app
  // Leave and shift change requests in the worker app (routes/leave.ts).
  app.use('/api/worker/leave', authenticate, requireRole('WORKER'), workerLeaveRouter)
  // Machine breakdowns the worker reports during their shift (routes/breakdowns.ts).
  app.use('/api/worker/breakdowns', authenticate, requireRole('WORKER'), workerBreakdownRouter)
  app.use('/api/worker/network-log', authenticate, requireRole('WORKER'), workerNetworkRouter)
  app.use('/api/worker', authenticate, requireRole('WORKER'), workerRouter)
  // The app's native voice service (no sign-in session when the app is closed): its remote voice log.
  app.use('/api/device', deviceRouter)

  // Activating / deactivating records is the Super Admin's alone (lib/activation.ts guardActivation).
  // Admin panel. Every route checks the signed-in user's module permissions (lib/permissions.ts).
  // Master-data lists may be read by any module whose page uses them as a dropdown;
  // changing them needs "manage" on the owning module.
  const admin = Router()
  admin.use(authenticate, (req, _res, next) =>
    req.user!.role === 'WORKER' ? next(new HttpError(403, 'This account cannot use the admin panel')) : next()
  )
  admin.use(hodReadOnly)
  admin.use('/departments', masterData('departments', ['machines', 'parameters', 'activities', 'workers', 'checks', 'jobs', 'exceptions', 'reports']), guardActivation(departments, 'Department'), departmentsRouter)
  // Department Configuration (Item Code prefix -> department): read with Departments view, changed with Departments manage.
  admin.use('/department-mappings', masterData('departments', []), guardActivation(departmentMappings, 'DepartmentMapping'), departmentMappingsRouter)
  // Shift Sign-In rules and the Company Wi-Fi rule have their own modules (and guards) under /shifts.
  admin.use('/shifts', shiftAccessRouter)
  admin.use('/shifts', masterData('shifts', ['schedules', 'workers', 'checks', 'jobs', 'exceptions', 'reports']), guardActivation(shifts, 'Shift'), shiftsRouter)
  admin.use('/machines', masterData('machines', ['activities', 'schedules', 'workers', 'checks', 'jobs', 'exceptions', 'reports', 'calendar']), guardActivation(machines, 'Machine'), machinesRouter)
  admin.use('/parameters', masterData('parameters', ['activities']), guardActivation(parameters, 'Parameter'), parametersRouter)
  admin.use('/activities', masterData('activities', ['machines', 'schedules', 'checks', 'jobs', 'exceptions', 'reports']), guardActivation(activities, 'Activity'), activitiesRouter)
  admin.use('/schedules', masterData('schedules', []), guardActivation(schedules, 'Schedule'), schedulesRouter)
  admin.use('/plant-closures', plantCalendarRouter)
  admin.use('/machine-days', machineDaysRouter)
  admin.use('/calendar-years', calendarYearsRouter)
  admin.use('/weekly-rules', weeklyRulesRouter)
  admin.use('/users', usersRouter)
  admin.use('/access', accessRouter)
  admin.use('/deletions', deletionsRouter)
  admin.use('/jobs', jobsRouter)
  admin.use('/performance', performanceRouter)
  // Network Log: Admins and the Super Admin only (not Managers or HODs).
  admin.use('/network-log', requireRole('ADMIN', 'SUPER_ADMIN'), networkLogRouter)
  admin.use('/leave', leaveRouter)
  admin.use('/breakdowns', breakdownsRouter)
  admin.use('/roll-check', rollCheckRouter)
  admin.use('/reports/sharing', reportSharingRouter)
  // Backup & Restore: Super Admin only (checked inside).
  admin.use('/system/backup', backupRouter)
  // Live server metrics and recent failures: Super Admin and Admins (checked inside).
  admin.use('/system', systemRouter)
  // Exception Configuration: Super Admin only (checked inside).
  admin.use('/exception-config', exceptionConfigRouter)
  // API keys for the company's other apps: Super Admin only (checked inside).
  admin.use('/api-keys', apiKeysRouter)
  admin.use('/', monitoringRouter)
  app.use('/api', admin)

  app.use((_req, _res, next) => next(notFound('Endpoint')))
  app.use(errorHandler)
  return app
}

/** A browser origin may call the API when it is this API's host (any port), localhost or listed in CORS_ORIGINS. */
function isAllowedOrigin(origin: string, host: string | undefined) {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (config.corsOrigins.includes(url.origin)) return true
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true
  const apiHost = (host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return !!apiHost && url.hostname === apiHost
}

/**
 * The admin panel (admin-web build) on its own port, for desktop browsers. The page calls the API
 * on PORT at the same host (admin-web/src/lib/api.ts), which the CORS setting above allows.
 */
export function createAdminWebApp() {
  const app = express()
  const dir = config.adminWebDir
  const index = path.join(dir, 'index.html')
  const built = () => fs.existsSync(index)
  if (!built()) console.log(`Admin panel not built yet (${dir}); run "npm run build" in admin-web`)

  // No CSP: the page talks to the API on another port. COOP and Origin-Agent-Cluster are HTTPS-only.
  app.use(helmet({ contentSecurityPolicy: false, crossOriginOpenerPolicy: false, originAgentCluster: false }))
  const setHeaders = (res: express.Response, file: string) => {
    // Vite puts a content hash in every file name under assets/.
    if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  }
  app.use(gzipStatic(dir, setHeaders))
  app.use(express.static(dir, { index: false, setHeaders }))
  // Any other path is a page inside the admin panel.
  app.get('/{*rest}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache')
    if (!built()) {
      res.status(503).type('text/plain').send('The admin panel is not built yet. Run "npm run build" in admin-web.')
      return
    }
    res.sendFile(index)
  })
  return app
}

/**
 * The worker web app (PWA) for iPhone, Android browsers and PCs, served from the backend at
 * /app so it shares the API's address, login and HTTPS certificate. It is the same Expo code
 * as the Android app, exported for the web.
 */
function serveWorkerWebApp(app: express.Express) {
  const dir = config.workerWebDir
  const index = path.join(dir, 'index.html')
  // Checked per request, so a build finishing after the backend started is picked up.
  const built = () => fs.existsSync(index)
  if (!built()) console.log(`Worker web app not built yet (${dir}); run "npm run build:web" in worker-mobile`)

  // The app shows captured photos and videos from blob: URLs and talks only to this server.
  const csp = helmet.contentSecurityPolicy({
    useDefaults: true,
    directives: {
      'script-src': ["'self'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'media-src': ["'self'", 'blob:'],
      'connect-src': ["'self'"],
      'worker-src': ["'self'"],
      'manifest-src': ["'self'"],
      'upgrade-insecure-requests': null
    }
  })

  app.get('/', (_req, res) => res.redirect('/app/'))
  const setHeaders = (res: express.Response, file: string) => {
    const name = path.basename(file)
    // The service worker and manifest must update as soon as a new version is deployed.
    if (name === 'sw.js' || name === 'manifest.json') res.setHeader('Cache-Control', 'no-cache')
    else if (file.includes(`${path.sep}_expo${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  }
  // The app's 2 MB script is sent gzipped (about a quarter of the size) to every browser.
  app.use('/app', csp, gzipStatic(dir, setHeaders), express.static(dir, { index: false, setHeaders }))
  // Any other /app path is a screen inside the app.
  app.get(['/app', '/app/{*rest}'], csp, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache')
    if (!built()) {
      res.status(503).type('text/plain').send('The worker web app is being built. Try again in a minute.')
      return
    }
    res.sendFile(index)
  })
}
