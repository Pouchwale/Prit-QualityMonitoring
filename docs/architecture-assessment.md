# Quality Monitoring – Architecture Assessment (Phase 1)

Date: 25/11/2026 · Scope: media capture, upload, storage, processing and submission, for 50–100 concurrent workers.
Status: **assessment only.** Nothing in this document has been load-tested yet. Phase 2–5 changes are proposals until tested (see §6).

## 1. What runs today

| Part | Technology | Notes |
|---|---|---|
| Server PC | Intel i5-7500T, 4 cores / 4 threads, 16 GB RAM, Windows 11 | Shared with other software. At audit time **only 1.2 GB RAM free** and CPU spikes to 100% (19 headless Chrome processes from Python Playwright scripts held ~3.3 GB earlier). |
| Network | Server NIC linked at **100 Mbps** | Factory Wi-Fi in front of it. 100 Mbps ≈ 11 MB/s for *all* uploads together. |
| Disk | C: 238 GB, **31 GB free** | Media is stored on this disk (`backend/uploads`, 3.43 GB, 1,668 files). |
| API | Node 24, Express 5, TypeScript run by `tsx`, **one process** | Port 4000 (API + worker web app), 5000 (admin panel), 4443 (HTTPS when configured). Started by `server.bat --no-build`. |
| Database | PostgreSQL 18.6 (same PC), Drizzle ORM (not Prisma) | 20 MB in total. `max_connections=100`, `shared_buffers=160 MB`. App pool = `pg.Pool` with the **default 10 connections**, no statement/lock timeouts. 0 deadlocks recorded so far (72,795 commits). |
| Storage | Local disk behind `StorageService` (`storage/LocalStorage.ts`) | Already an abstraction: an S3 implementation can be added without touching callers. Files are served only through signed, short-lived links (`lib/mediaLinks.ts`). |
| Media processing | `services/mediaOptimizer.ts` | Photos: `sharp`, in the request. Videos: ffmpeg (`ffmpeg-static`), **background queue backed by PostgreSQL** (`media.processing = PENDING`), one video at a time, 2 threads, below-normal priority, keeps the original when re-encoding gains <5%. |
| Worker app | Expo SDK 57 (Android + web at `/app`) | Video 480p @ 1.5 Mbps (~11 MB/min), torch, zoom. Each photo/video **starts uploading as soon as it is taken** ("send ahead", `POST /api/worker/uploads`), the Submit then sends only readings + file ids. Progress shown. |
| Alerts | Expo/FCM push + web push, every 5 s / 60 s scheduler in the same process | |

### Request flow (today)

```mermaid
flowchart LR
  P[Phone: record 480p] -->|XHR multipart, right after capture| S1["POST /api/worker/uploads<br/>multer → disk .tmp/staged-*"]
  P -->|Submit: readings + staged ids| S2["POST /checks/:id/submit"]
  S2 --> V["validate: type from file bytes,<br/>capture time, SHA-256 reuse check"]
  V --> PH[photos: sharp compress in request]
  PH --> ST[move files into storage]
  ST --> TX[("short DB transaction:<br/>check row, values, media rows, audit")]
  TX --> Q[(media.processing = PENDING)]
  Q --> FF["background: ffmpeg one at a time"]
  FF --> DB2[(media row → COMPRESSED / ORIGINAL / FAILED)]
```

## 2. What is already right (keep it)

- **No binary data in PostgreSQL.** Only paths, sizes, hashes and processing status.
- **Files stream to disk** (multer disk storage); hashing is streamed. No whole-video buffering in RAM.
- **Video compression is not in the request.** It is a durable, PostgreSQL-backed queue that survives restarts.
- **The submission transaction is short** and opened only after the files are stored. No transaction is open during an upload or ffmpeg.
- **Duplicate submissions are refused atomically** (`UPDATE … WHERE status IN (open)` → 409), and the same photo/video cannot be used twice (file and pixel hashes).
- **Uploads are already decoupled from Submit** (send-ahead), with progress and a 15/20-minute timeout.
- Authentication on every upload; a staged file can only be used by the worker who uploaded it.

## 3. Bottlenecks and root causes (by impact)

| # | Finding | Evidence | Effect at 50–100 users |
|---|---|---|---|
| 1 | **100 Mbps network link** on the server, plus factory Wi-Fi | `Get-NetAdapter`: Ethernet 100 Mbps | Hard ceiling ≈ 11 MB/s shared. 50 workers sending a 1-minute video at the same moment = 550 MB ≈ **50 s minimum**, no matter what the software does. A gigabit port/cable gives 10×. |
| 2 | Videos were large until 24/11 | Avg upload 25–27 MB/video on 22–23/11 (720p @ 4.3 Mbps); 8 MB on 25/11 after the 480p change | The earlier slowness and failures with only 2 users match 25 MB uploads over Wi-Fi + Node's 5-minute request limit (raised to 20 min on 24/11). |
| 3 | **Every submission runs `refreshStatuses()`** | `routes/worker.ts assertOpen` → plant-wide UPDATE/DELETE (`purgeClosedDays`, `updateStatuses`, breaks, breakdowns) | N concurrent submits = N concurrent plant-wide UPDATEs on the same rows → lock waits, and the classic setup for deadlocks. Not seen yet (low concurrency), likely under load. |
| 4 | DB pool of **10** with no timeouts | `db/client.ts` | Requests queue for a connection; a slow query has no limit; a stuck lock waits forever. |
| 5 | **One Node process** does everything | `server.bat` | API, photo compression (sharp), hashing, schedulers, push and PDF reports share one event loop; a heavy report or burst of photos delays every other request. ffmpeg competes for the same 4 cores. |
| 6 | Server PC is not dedicated | 1.2 GB RAM free; CPU spikes to 100% from unrelated Python/Playwright jobs | Unpredictable latency for everyone. |
| 7 | **Disk will fill** | 31 GB free; ~0.3–0.9 GB/day of media now, ~3× at 50 workers | Roughly 4–6 weeks of headroom, then uploads fail. No retention policy, no off-machine copy of media. |
| 8 | **No persistent logs or metrics** | Console window only | Upload failures cannot be diagnosed after the fact (the cause of the earlier failures cannot be proven from records). |
| 9 | Phone loses "sent ahead" ids on app restart; no resumable upload | `api.ts` in-memory map | After a crash/kill the file is sent again in full; an interrupted 11 MB upload restarts from zero. |
| 10 | Hard-coded limits | `maxVideoSeconds: 60`, `maxVideoBytes: 500 MB` in `config.ts` | Videos over 1 minute are refused; limits are not configurable. |

## 4. Recommended target architecture

Principle: **fix the real bottlenecks first, add infrastructure only where it pays off on this deployment** (one Windows PC on the plant LAN), and keep every step reversible.

```mermaid
flowchart LR
  P[Phone app] -->|1 create upload session| API
  P -->|2 chunked, resumable PUTs| API
  API -->|stream chunks| DISK[(Media storage<br/>local disk now · S3/MinIO later)]
  P -->|3 submit: readings + upload ids| API
  API -->|short transaction| PG[(PostgreSQL<br/>metadata + job table)]
  PG -->|SKIP LOCKED jobs| W[Media worker process<br/>ffmpeg / sharp / thumbnails]
  W --> DISK
  W --> PG
  API --> LOG[structured logs + /api/system/metrics]
  W --> LOG
```

| Decision | Recommendation | Why |
|---|---|---|
| Object storage | **Keep local disk now** behind `StorageService`; add an S3/MinIO driver later | MinIO or pre-signed URLs on the *same* PC still push every byte through the same 100 Mbps link and disk — no gain, more parts. Pre-signed URLs pay off when storage is on a separate machine/cloud. |
| Queue | **PostgreSQL job table with `FOR UPDATE SKIP LOCKED`** (extend today's `media.processing`) | Durable, already backed up with the database, no Redis to install/run on Windows. BullMQ+Redis can replace it later behind the same interface if workers move to other machines. |
| Processes | API process + separate **media worker process** (+ optional `node:cluster` for the API) | Heavy work leaves the API's event loop; each scales independently on the same PC. |
| Uploads | **Chunked, resumable upload sessions** (e.g. 2 MB chunks, server-side offset) | Survives Wi-Fi drops; the phone resumes where it stopped. |
| Database | Pool sized by config (e.g. 30), `statement_timeout`, `lock_timeout`, single-flight status refresh, deadlock retry (40P01) | Removes the contention points without changing data. |
| Observability | JSON logs to rotating files with request/upload/job ids; `/api/system/metrics` (uploads in flight, success rate, queue wait, CPU/RAM, DB pool) on an admin page | Failures become visible and provable. |

## 5. Infrastructure actions outside the code (high impact, low cost)

1. **Gigabit link**: check the server's cable and switch port (currently 100 Mbps).
2. **Dedicated server PC**: stop unrelated jobs (Python/Playwright) on it, or move them.
3. **Disk**: plan retention (e.g. keep originals 90 days, compressed forever) and/or add a data disk; add an off-machine backup of `uploads`.
4. **Wi-Fi coverage** where workers record (upload speed per phone is set by the access point, not the server).

## 6. Proposed phases (each tested before the next)

| Phase | Work | Done when |
|---|---|---|
| 0 | **Baseline load test of today's system** on an isolated copy (test database + second server on another port, same PC), 2/10/25/50/100 simulated users | Numbers recorded: P95/P99, upload time, success rate, CPU/RAM, DB connections, deadlocks |
| 2 | DB: pool + timeouts, single-flight `refreshStatuses`, deadlock retry, indexes for the hot queries; structured logging + metrics | Re-test shows no lock waits/deadlocks at 100 users |
| 3 | Media worker process + PostgreSQL job queue (videos, photos, thumbnails), retries with backoff, failed-job list | Re-test: API latency unaffected while the queue works |
| 4 | Resumable chunked uploads + persistent pending-upload queue in the app (OTA update), configurable size/duration policy | Network-drop test resumes; no lost recordings |
| 5 | Full test matrix (§12 of the brief) and before/after comparison | All results documented |
| 6 | Deployment with migrations, rollback steps | Live, verified |

Not claimed: support for 50–100 concurrent users. That is only stated after Phase 5 measures it.

## 7. Phase 0 – baseline load test (25/11/2026)

**Set-up.** An isolated copy: test database `pouchwale_loadtest` (copy of the live one; push tokens removed, report emails off), the real API code on port 4100 with its own uploads folder, production's 5-second status refresh, no alerts. 100 synthetic workers `LT-001…LT-100` (copies of an IPQC worker), each with one due **Printing** task. Each virtual worker does what the app does: sign-in check, today's list, open the form, send a 1-minute 480p video (10.8 MB, unique per upload) and three photos ahead, then submit readings + upload ids, then the same submit again (must be refused). All users start at the same moment (burst). Scripts: `scratchpad/loadtest/` (`make-testdb.cjs`, `setup-users.cjs`, `test-server.mts`, `load-client.mts`).

**Caveats.** Everything runs on the server PC itself over loopback, so **the 100 Mbps link and Wi-Fi are not in these numbers** (real phones will be slower). The load generator also uses this PC's CPU. Only 2/10/25 users were run (agreed); **50 and 100 were not tested.**

| Users | Runs | Success (full flow) | Submit avg / P95 | Video upload avg / P95 | Whole flow P95 | Duplicates saved |
|---|---|---|---|---|---|---|
| 2 | 2 | 4/4 | 2.7 s / 3.0 s (one run: 220 s stall) | 0.4 s / 0.4 s | 6 s | 0 |
| 10 | 2 | 20/20 | 7.6–13.9 s / 8.9–24.1 s | 4.5–9.6 s / 5.8–14.1 s | 17–30 s | 0 |
| 25 | 3 | 23/25 · 25/25 (19 videos lost) · 25/25 | 13.0–17.9 s / 24.7–34.1 s | 7–20 s / 24.8–54.5 s | 47–70 s | 0 |

- **Duplicate protection works**: every repeated submit was refused (409); no duplicate records in 74 attempts.
- **No deadlocks and no lock waits** were seen (database watched every 2 s); the DB pool (10) never had requests waiting.
- **Failures at 25 users**: dropped connections during video uploads ("fetch failed") in 2 of 3 runs — 6 errors, then 19 lost videos (submissions went through without them). No server-side error was logged (there is no request logging).

### What the measurements show (root causes, in order)

1. **The server PC is saturated by unrelated software.** During the runs the PC sat at 90–100% CPU while the Quality API itself used a few percent. Measured share of CPU in one run: headless Chrome (Python Playwright) **82%**, all Node processes 42%, Windows Defender 17%, Python 7%, PostgreSQL 7%. Running on this PC at the same time: an intern project `mockup-pipeline` (uvicorn, port 8765), `run.py` jobs, `render.py` PDF rendering, `cad_before.py`. Free RAM fell to ~0.8 GB. This alone explains slow uploads "even with 2 users" and the random multi-minute stalls (one 2-user submit took 220 s).
2. **Video compression fails and is never retried.** Every test video and 5 live videos (24–25/11) ended `FAILED` ("not a readable video"), yet the live files open fine in ffmpeg now: the failure is at processing time (file still being scanned by Defender / CPU-starved), and the queue gives up after one attempt.
3. **Server-side work per request is heavy under load**: opening a task form took 5–10 s and a submit 13–18 s at 25 users, with uploads already on the server (status refresh, photo compression and hashing in the request, all on one event loop competing with the other software).
4. **No request logging or metrics**: failures leave no trace on the server.

## 8. Phase 2 + compression retry (25/11/2026)

**Changes (backend only; no app update):**

| Change | Where | What it does |
|---|---|---|
| DB pool and limits | `db/client.ts`, `config.ts` | Pool 30 (`DB_POOL_MAX`), `statement_timeout` 120 s, `lock_timeout` 15 s, `idle_in_transaction_session_timeout` 60 s, connect timeout 15 s; pool errors logged instead of crashing. Backup/restore lifts the limits for its own long work. |
| Deadlock / lock-timeout retry | `withDbRetry` | Submission transaction and status refresh retried up to 3× on 40P01/40001/55P03 with jittered backoff; if still failing the app gets "server busy, try again" (503, code BUSY) instead of a 500. |
| Single-flight status refresh | `checkGenerator.refreshStatuses` | All callers (every submit, the 5-s watch, list pages) share one run, plus at most one follow-up run, instead of N parallel plant-wide UPDATE/DELETEs. |
| Request ids, logs, metrics | `lib/requestLog.ts`, `routes/system.ts` | `X-Request-Id` on every response; JSON lines in `backend/logs/app-YYYY-MM-DD.jsonl` (uploads, submissions, errors, aborted and slow requests, media jobs), kept 14 days; `GET /api/system/metrics` and `/api/system/recent-failures` for Super Admin/Admins. |
| Video compression retry | `mediaOptimizer.ts`, migration `0058` | A failed compression stays PENDING and is retried after 1, 5, 15, 60 min (`MEDIA_VIDEO_MAX_ATTEMPTS`=5) before FAILED; videos are claimed with `FOR UPDATE SKIP LOCKED` and a 30-min lease (safe for several workers, recovers after a crash); queue checked every minute; ffmpeg's own error is logged. The migration puts previously FAILED videos back in the queue (their files are kept either way). |
| Configurable media policy | `config.ts` | `MEDIA_MAX_VIDEO_SECONDS` (default 60), `MEDIA_MAX_VIDEO_MB`, `MEDIA_MAX_PHOTO_MB`. |

**Test (same isolated set-up; free system-chosen port, never 4100; same busy PC):**

| Users | Full flows OK | Errors | Submit avg / P95 | Video upload avg / P95 |
|---|---|---|---|---|
| 2 | 2/2 | 0 | 12.7 s / 12.8 s | 0.2 s / 0.2 s |
| 10 | 10/10 | 0 | 9.6 s / 16.3 s | 11.4 s / 16.3 s |
| 25 | 25/25 | **0** (baseline: 6, 19, 0) | 12.0 s / 25.9 s | 19.8 s / 25.2 s |

- 0 deadlocks, 0 duplicate records; every repeated submit refused (409).
- Response times did **not** improve measurably: the PC stayed at 72–100% CPU from other software, and the API's event loop still saw stalls of up to 22 s (the process starved of CPU). Phase 2 removes failure modes (lock contention, unbounded waits, lost compressions) and makes problems visible; it cannot create CPU that other programs are using.
- Metrics and logs verified on the test server; compression retries verified (rescheduled with backoff, ffmpeg reason logged).
- **Follow-up fix after going live:** on the live server the requeued videos failed again with an empty reason. Cause: every ffmpeg ran at below-normal priority, including the quick file check, so on the saturated PC the check got no CPU and was killed at its 30-s limit before printing anything. The check now runs at normal priority with a 2-min limit and logs "did not answer within 2 minutes (the PC is too busy)" when that happens; only the long compression stays at below-normal priority. Not yet verified live (needs a restart).

## 9. Phases 3 + 4: services split, media service, resumable uploads (27/11/2026)

**Services.** `npm start` (run by `server.bat`) now starts `src/supervisor.ts`, which runs the backend as three processes and restarts any that stops (1, 2, 5, 10, 30 s back-off):

| Service | Entry | Listens | Owns |
|---|---|---|---|
| api | `src/index.ts` | 4000 / 5000 / 4443 (public, unchanged) | every screen and check, schedulers, push, reports; forwards `/api/worker/upload-sessions` to the upload service (`lib/serviceProxy.ts`) |
| upload | `src/microservices/upload/` | 127.0.0.1:4011 | resumable uploads, table `upload_sessions`, staged-file clean-up |
| media | `src/microservices/media/` | 127.0.0.1:4012 (health) | video compression queue (`media.processing*`), temp-file clean-up |

They share the one PostgreSQL database (each owns its own tables/columns) and talk over HTTP on this PC and PostgreSQL `NOTIFY media_jobs`. The supervisor runs the migrations once before starting them. Each writes its own log file (`app-`, `upload-`, `media-YYYY-MM-DD.jsonl`). `/api/system/metrics` shows each service's health. Started on its own (`npm run dev`, `npm run start:api-only`) the API does everything in one process, as before. Photos are still compressed during the submission (sharp, worker threads): reports need them upright at once.

**Phase 3 – media service.** The API no longer runs ffmpeg. After a submission it sends `NOTIFY`; the media service picks the video up within a second (it also looks every minute). Claims are `FOR UPDATE SKIP LOCKED` with the process recorded in `media.processing_worker`; a restarted media service takes back videos a crashed one left half done (no 30-minute wait), and a clean stop puts the current video back in the queue without counting the try.

**Phase 4 – resumable uploads.** `POST /api/worker/upload-sessions` → `PUT …/:id?offset=N` (2 MB chunks) → `GET …/:id` after a failure tells the app where to go on. Bytes that arrived before a cut are kept; a chunk hanging on a dead connection is ended by the next one. The finished file becomes the same staged upload the submission already uses, so every check on the evidence is unchanged. Unfinished sessions are removed after 6 h without a chunk. Older apps keep using `POST /api/worker/uploads`; the new app falls back to it when the server or its upload service cannot take chunks (404/503). App side (OTA): `services/chunks.ts` (Expo native fetch + file handle; web: `Blob.slice`), retries with back-off for up to 15 minutes.

**Tests (isolated copy: test database, test secrets, own uploads folder, ports 64429–64431, never 4100).** Loopback only, so the 100 Mbps link and Wi-Fi are not in the times. 15/15 passed:

| Test | Result |
|---|---|
| Connection cut half-way through a chunk | bytes that arrived kept (offset 2,797,152 of a 2 MB chunk boundary 2,097,152); wrong offset answered 409 with the right one; finished file identical (SHA-256) |
| Chunk hanging on a dead connection | next chunk accepted in 0.16 s |
| Another worker / no sign-in / too large | 404 / 401 / 400 |
| Old whole-file upload (older apps) | still works (201) |
| Media service told by NOTIFY | video taken in 0.6 s, compressed 11 → 8.5 MB in 14–16 s |
| Media service killed mid-compression | restarted by the supervisor, same video finished 16 s later (no 30-min lease wait), try not counted twice |
| Upload service killed | API answers 503 `SERVICE_UNAVAILABLE` (app sends the whole file instead); back in 4–5 s |
| 25 workers, 1-minute video each, at once, every third with a cut connection | **25/25 complete**, 9 resumed after the cut, avg 2.2 s, P95 2.6 s, 0 errors (Phase 0 baseline at 25: 6 errors and 19 lost videos in 2 of 3 runs) |

**Not done:** captures do not survive the app being closed (check drafts keep readings only, not photos/videos), so an upload resumes after a Wi-Fi drop or a server restart but not after the app is killed. 50/100-user runs and real-phone tests are Phase 5.

## 10. Whole-codebase review: what changed and what did not (27/11/2026)

**Method.** Live request logs (all days), database statistics, and a measurement of every heavy screen on the isolated copy (ports 64429–64432, never 4100) that also timed how long each one held up everyone else (a health call every 50 ms meanwhile).

**Finding 1 – reports froze the API.** A month's Quality Monitoring PDF (1,166 checks, 790 photos, 114 MB) took 98–111 s and **blocked every other request for up to 23.3 s**: pdfmake lays the PDF out on the process's only JavaScript thread. The scheduled report emails build the same PDF inside the API every day. This matches the live log of 25/11 (requests waiting ~15 s for the database and failing, while a 10.7 s Quality Monitoring PDF was being built on a CPU-starved PC).
→ **Report service** (`src/microservices/report/`, 127.0.0.1:4013): the same application code, given by the API only the requests that build a PDF or Excel file (`routes.ts`: Quality Monitoring and Score Summary PDFs, Late Entry/Early Exit PDF, weekly scores Excel, Report Sharing preview / send now / resend, holiday calendar import); it also sends the scheduled report emails. Same sign-in, permissions and department scope (same code). Result: **others blocked at most 0.29 s** (was 23.3 s); the PDF is identical.

**Finding 2 – the same photos were shrunk again for every report** (66 of the ~98 s). → **Report photo copies** (`services/reportPhotoCache.ts`, `uploads/.report-cache`): the report-sized JPEG (same size and quality as before) is kept after the first report; the media service makes them for new photos every 10 minutes; removing a photo removes its copy; backups skip the folder. Result: the month's PDF in **24 s** (was 81–111 s).

**Finding 3 – database connections.** Four processes with 30 connections each could exceed PostgreSQL's 100. → Pools per service: api 30, report 8, upload 6, media 4 (`DB_POOL_MAX_*`).

**Finding 4 – the log hid the real database error** ("Failed query: …"). → The error log now starts with the database's own reason and code (pool timeout, lock timeout, lost connection).

**Not changed, on purpose (measured fast, no benefit from splitting):** dashboard 0.13 s, checks list 0.4 s (2 MB, sent gzipped), score summary 0.05 s, worker's today list 0.16 s, machines 0.22 s; database 20 MB with indexed lookups. Photo compression at submission stays in the API (sharp runs on its own threads). Backup & Restore stays in the API (its maintenance pause must stop the API itself).

**Open (needs a decision):** the month's PDF is 114 MB because photos go in at up to 1200 px (about 2× the printed size); 800 px would roughly halve size and time but makes photos less sharp when zoomed. Not changed.

### Before going further

- Move the unrelated workloads (Playwright/Chrome, mockup-pipeline, rendering jobs) **off the server PC**, or stop them during shifts; then re-run the baseline. Without this, no software change can give predictable performance.
- Add Defender exclusions for the uploads folder and PostgreSQL data folder (a security decision for IT).
- Gigabit link for the server.
