import 'dotenv/config'
import path from 'node:path'
import { PLANT_TIMEZONE } from './lib/time'

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing environment variable ${name}. Copy .env.example to .env and fill it in.`)
  }
  return value
}

/** A whole number from the environment, kept within [min, max]; the default when unset or invalid. */
function envNumber(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name])
  if (!process.env[name] || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

for (const name of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
  const value = process.env[name] ?? ''
  if (value.startsWith('change-me') || value.length < 32) {
    console.warn(`${name} is a placeholder or shorter than 32 characters. Set a long random value in .env before going live.`)
  }
}

export const config = {
  databaseUrl: required('DATABASE_URL'),
  port: Number(process.env.PORT ?? 4000),
  /**
   * The plant's timezone (IANA name, e.g. Asia/Kolkata), set with PLANT_TIMEZONE. Shift times,
   * "today" and the Plant Calendar dates are read in this zone, so the schedule is right even
   * when the server's own clock runs in another timezone (lib/time.ts).
   */
  plantTimezone: PLANT_TIMEZONE,
  // Required: a missing secret must stop the server, never fall back to a value anyone can read here.
  jwtAccessSecret: required('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: required('JWT_REFRESH_SECRET'),
  /**
   * Other web addresses allowed to call the API from a browser (CORS), comma-separated, e.g. a
   * development admin panel. The API's own host on any port (admin panel on ADMIN_PORT) and
   * localhost are always allowed; the mobile app sends no Origin and is not affected.
   */
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean),
  accessTokenTtl: '12h' as const,
  refreshTokenTtl: '30d' as const,
  uploadDir: path.resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads'),
  /** Report emails as sent (.eml), kept so a failed one can be sent again unchanged (services/reportDelivery.ts). Never served. */
  reportOutboxDir: path.resolve(process.cwd(), process.env.REPORT_OUTBOX_DIR ?? 'report-outbox'),
  /** Video length and file size policy (MEDIA_MAX_VIDEO_SECONDS, MEDIA_MAX_VIDEO_MB, MEDIA_MAX_PHOTO_MB). */
  maxVideoSeconds: envNumber('MEDIA_MAX_VIDEO_SECONDS', 60, 10, 600),
  maxPhotoBytes: envNumber('MEDIA_MAX_PHOTO_MB', 15, 1, 100) * 1024 * 1024,
  maxVideoBytes: envNumber('MEDIA_MAX_VIDEO_MB', 500, 10, 4000) * 1024 * 1024,
  /** Database pool and safety limits (db/client.ts). */
  db: {
    /**
     * Connections per process. With the services split each has its own pool, so they are sized to
     * stay well under PostgreSQL's max_connections (100): api 30, report 8, upload 6, media 4.
     * DB_POOL_MAX sets the API's (or a single process's) pool; DB_POOL_MAX_REPORT, _UPLOAD and _MEDIA the others.
     */
    poolMax: (() => {
      const service = process.env.QM_SERVICE_NAME ?? 'api'
      const small: Record<string, number> = { upload: 6, media: 4, report: 8 }
      return service in small ? envNumber(`DB_POOL_MAX_${service.toUpperCase()}`, small[service], 2, 30) : envNumber('DB_POOL_MAX', 30, 5, 90)
    })(),
    connectTimeoutMs: envNumber('DB_CONNECT_TIMEOUT_MS', 15_000, 1000, 120_000),
    statementTimeoutMs: envNumber('DB_STATEMENT_TIMEOUT_MS', 120_000, 5000, 3_600_000),
    lockTimeoutMs: envNumber('DB_LOCK_TIMEOUT_MS', 15_000, 1000, 600_000),
    idleInTransactionMs: envNumber('DB_IDLE_IN_TRANSACTION_MS', 60_000, 5000, 3_600_000)
  },
  /** Structured request/job logs (lib/requestLog.ts), one file per day, kept LOG_KEEP_DAYS days. */
  logDir: path.resolve(process.cwd(), process.env.LOG_DIR ?? 'logs'),
  logKeepDays: envNumber('LOG_KEEP_DAYS', 14, 1, 365),
  /** A request slower than this is always logged (ms). */
  slowRequestMs: envNumber('SLOW_REQUEST_MS', 2000, 100, 600_000),
  /** Media must be captured within this many minutes before submission. */
  captureFreshnessMinutes: 30,
  /**
   * Photos and videos are compressed before they are stored (services/mediaOptimizer.ts). The
   * defaults were chosen by testing phone photos and an inspection test sheet (fine print,
   * 1-2 px misregistration, hairline scratches, small colour differences): see README "Photo and
   * video storage". MEDIA_OPTIMIZE=0 stores uploads exactly as received.
   */
  media: {
    optimize: process.env.MEDIA_OPTIMIZE !== '0',
    /** Longest side of a stored photo, in pixels. Phone photos are about 4000 px. */
    photoMaxEdge: envNumber('MEDIA_PHOTO_MAX_EDGE', 3072, 1024, 8192),
    /** JPEG quality 1-100 (mozjpeg, full colour resolution). */
    photoQuality: envNumber('MEDIA_PHOTO_QUALITY', 80, 50, 95),
    /** Longest side of a stored video (1280 = 720p, what the app records). */
    videoMaxEdge: envNumber('MEDIA_VIDEO_MAX_EDGE', 1280, 480, 1920),
    /** H.264 constant quality: lower is better quality and bigger (18-28 is sensible). */
    videoCrf: envNumber('MEDIA_VIDEO_CRF', 23, 16, 32),
    /** Upper limit of the video bitrate, in kbit/s, so a noisy video cannot grow large. */
    videoMaxKbps: envNumber('MEDIA_VIDEO_MAX_KBPS', 4000, 800, 20000),
    /** CPU threads one video compression may use, so the server stays responsive. */
    videoThreads: envNumber('MEDIA_VIDEO_THREADS', 2, 1, 16),
    /** Tries per video before it is left as FAILED (retries after 1, 5, 15 and 60 minutes). */
    videoMaxAttempts: envNumber('MEDIA_VIDEO_MAX_ATTEMPTS', 5, 1, 10),
    /** ffmpeg program; the one installed with the backend (ffmpeg-static) by default. */
    ffmpegPath: process.env.FFMPEG_PATH || null
  },
  /** Built worker web app (`npm run build:web` in worker-mobile), served at /app. */
  workerWebDir: path.resolve(process.cwd(), process.env.WORKER_WEB_DIR ?? '../worker-mobile/dist'),
  /**
   * Built admin panel (`npm run build` in admin-web), served on its own port for desktop browsers.
   * It calls the API on `port` at the same host. ADMIN_PORT=0 turns it off.
   */
  adminPort: Number(process.env.ADMIN_PORT ?? 5000),
  adminWebDir: path.resolve(process.cwd(), process.env.ADMIN_WEB_DIR ?? '../admin-web/dist'),
  /**
   * Optional HTTPS listener on its own port, next to plain HTTP on `port`.
   * Browsers only allow the live camera preview, adding the app to the home screen and
   * notifications on HTTPS (or localhost), so the worker web app on iPhones needs it.
   * HTTP stays on for the Android app and the admin panel: Android apps do not trust a
   * company/self-signed certificate installed on the phone.
   */
  httpsPort: Number(process.env.HTTPS_PORT ?? 4443),
  httpsKeyFile: process.env.HTTPS_KEY_FILE ? path.resolve(process.cwd(), process.env.HTTPS_KEY_FILE) : null,
  httpsCertFile: process.env.HTTPS_CERT_FILE ? path.resolve(process.cwd(), process.env.HTTPS_CERT_FILE) : null,
  /**
   * Services (src/supervisor.ts). `npm start` runs three processes: the API (index.ts), the upload
   * service (resumable chunked uploads) and the media service (video compression queue). The two
   * services listen on this PC only (127.0.0.1); phones reach the upload service through the API's
   * port (lib/serviceProxy.ts). Started on its own (`npm run dev`), the API does everything itself.
   */
  services: {
    /** Set by the supervisor: the upload and media services run as their own processes. */
    split: process.env.QM_SERVICES === '1',
    /** This process's name, for its log file (api, upload, media). */
    name: process.env.QM_SERVICE_NAME || 'api',
    uploadPort: envNumber('UPLOAD_SERVICE_PORT', 4011, 1, 65535),
    mediaPort: envNumber('MEDIA_SERVICE_PORT', 4012, 1, 65535),
    /** Report service: PDFs, Excel files and the scheduled report emails (microservices/report). */
    reportPort: envNumber('REPORT_SERVICE_PORT', 4013, 1, 65535),
    /** Size of one chunk of a resumable upload (UPLOAD_CHUNK_KB). */
    chunkBytes: envNumber('UPLOAD_CHUNK_KB', 2048, 256, 16384) * 1024,
    /** An unfinished upload is removed when nothing was sent for this long. */
    sessionKeepMs: envNumber('UPLOAD_SESSION_KEEP_HOURS', 6, 1, 72) * 60 * 60_000
  },
  /** GP3 Home (GPP User Master) sign-in for the accounts in MASTER_LOGIN_ACCOUNTS (services/masterLogin.ts). */
  masterLogin: {
    url: process.env.MASTER_URL ?? '',
    apiKey: process.env.MASTER_API_KEY ?? '',
    appCode: process.env.MASTER_APP_CODE ?? '',
    accounts: process.env.MASTER_LOGIN_ACCOUNTS ?? ''
  }
}
