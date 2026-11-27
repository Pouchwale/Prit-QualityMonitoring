# Quality Monitoring App

Digital periodic quality checks for manufacturing: workers capture live evidence on the phone, admins configure everything and monitor results.

One system, one backend and one PostgreSQL database, used from:

| Who | Device | How |
| --- | --- | --- |
| Worker | Android phone | Android app (APK) |
| Worker | iPhone, Android browser, PC | Worker web app / PWA at `http(s)://<server>/app/`, the same code as the Android app |
| Admin, Manager | PC, tablet or phone | Admin panel (responsive) |

| Folder | What it is | Stack |
| --- | --- | --- |
| `backend/` | REST API, database, photo/video storage, notifications, serves the worker web app | Node.js, Express, TypeScript, Drizzle ORM, PostgreSQL |
| `admin-web/` | Admin panel for admins and managers | React, Vite, TypeScript, Tailwind CSS |
| `worker-mobile/` | Mobile app for every role (Workers, Managers, Admins, Super Admin): Android app and, exported for the web, the web app | Expo, React Native, React Native Web, TypeScript, NativeWind (Tailwind) |

All configuration (machines, workers, departments, shifts, schedules, parameters, check types, photo/video rules) lives in PostgreSQL. The worker app reads the latest configuration from the backend every time a check is opened.

**The running job decides everything a worker sees.** Workers are not tied to machines: in the app a worker sees every machine that is running, picks the one they are on and starts a job on it. From then until the job ends, that machine's checks and alerts are theirs. Ending the job frees the machine for anyone; a handover passes it, and its open checks, to another worker.

## Plant server (10.192.193.14)

Double-click **`Quality Server.exe`** to start the server: it runs `server.bat` in its own window (close that window to stop the server), waits until the API answers and opens the admin panel. If the server is already running it only opens the admin panel. Source and build script: `launcher/` (`launcher\build.bat` rebuilds the exe).

`server.bat` is the production run: it builds the admin panel and the worker web app, then starts one backend process (no dev servers, no Expo). `server.bat --no-build` skips the builds; the exe uses it whenever both apps are already built. `start.bat` stays the development launcher.

| Port | Serves | Used by |
| --- | --- | --- |
| `http://10.192.193.14:5000` | Admin panel (`admin-web/dist`, `ADMIN_PORT`) | Desktop browsers |
| `http://10.192.193.14:4000` | API (`PORT`) | Android app (APK), and the admin panel's API calls |
| `http://10.192.193.14:4000/app/` | Worker web app | Android browsers, PCs |
| `https://10.192.193.14:4443/app/` | Worker web app over HTTPS, only when `HTTPS_KEY_FILE`/`HTTPS_CERT_FILE` are set | iPhones |

The APK is built against `http://10.192.193.14:4000` (`worker-mobile/eas.json`). An older APK can be pointed at the server from its Server settings screen. Other devices reach the server only if Windows Firewall allows inbound TCP 4000 and 5000 (and 4443 when HTTPS is on).

## 1. Backend

Requirements: Node.js 22+, PostgreSQL (tested with 18).

```bash
cd backend
npm install
cp .env.example .env        # then set DATABASE_URL with your PostgreSQL user and password
npm run db:setup            # creates the database, applies migrations, loads starter data
npm run dev                 # http://localhost:4000
```

Starter accounts created by `db:setup` (passwords come from `.env`, change them after first login):

| App | Employee ID | Password | Role |
| --- | --- | --- | --- |
| Admin panel | `ADMIN` | `admin123` | Super Admin |
| Mobile app (Android or web) | `EMP-104` | `worker123` | Worker |

These are the seed defaults (set `SEED_ADMIN_PASSWORD` / `SEED_WORKER_PASSWORD` before `npm run db:seed`). Change them immediately on a real installation.

Starter data includes the seven PRD parameters (Viscosity, Repeat Length, Corona Treatment, TEAP Test, Deep Punching, Registration, Print Prachar), one check type using them, and demo hourly schedules on all three shifts for `EMP-104`. Acceptance limits are empty except the PRD example for Viscosity — enter the company-approved SOP limits in **Admin → Parameters**.

Photos and videos are saved under `backend/uploads/quality-checks/YYYY-MM-DD/` and `backend/uploads/exceptions/YYYY-MM-DD/`; the database stores the path. The files are **not public**: API responses that the caller is allowed to see (a check, an exception, a worker's own record) contain signed links, `/media/<path>?exp=…&sig=…`, valid for 12 hours (`src/lib/mediaLinks.ts`). A link without a valid signature, or an expired one, returns 403. Links in a CSV export also expire after 12 hours; export again for fresh ones. Set `MEDIA_LINK_SECRET` to use a dedicated signing secret (by default it is derived from `JWT_ACCESS_SECRET`, so changing that invalidates open links). Storage sits behind `src/storage/StorageService.ts` so it can be replaced by MinIO/S3 later.

After changing `src/db/schema.ts`, run `npm run db:generate` and then `npm run db:migrate`.

## Roles and manager permissions

| Role | Can use |
| --- | --- |
| **Super Admin** | Everything, including Admin accounts and the **Manager role's permissions** |
| **Admin** | Every module; creates and edits Manager and Worker accounts (but not what Managers may use) |
| **Manager** | Only the modules the Super Admin enables for the Manager role, each as **View** or **Manage** — for **every department** |
| **Worker** | The mobile app's worker screens (Android app or web app) |

**Super Admin → Manager Access** sets **one set of permissions for the Manager role**: each module *No access*, *View* or *Manage*, then **Save permissions**. It applies to every Manager at once, current and new. Only the Super Admin sees the page; Admins and Managers get **403** from its API (`GET`/`PUT /api/access/roles/manager`), and the old per-Manager save (`PUT /api/access/managers/:id`) answers **410**. The page also lists the Manager accounts (add, edit, activate, deactivate); Admins do the same in Workers & Users. View-only modules: Dashboard, Reports, Export Reports, Audit Logs, Worker Performance.

Modules besides the page names: **Jobs** (see jobs; manage plans, hands over and closes them), **Export Reports** (the PDF downloads, including the report-sharing preview, and the CSV and print buttons). Managers are never limited to a department: module permissions alone decide what they see.

Permissions are stored in the database (`role_permissions`, one row per module of the MANAGER role) and **checked by the backend on every request**, so hiding a page in the panel is not the only protection. A change applies on every Manager's next click, without signing out, and is written to the audit log (`UPDATE_ROLE_PERMISSIONS`). Deactivating a manager signs them out at once.

Pages load lists from other modules for their dropdowns: a manager with *Schedules* needs machine and shift names without the *Machines* module. Those lists are readable; the module's own page and every change are not. Managers only ever see worker accounts in these lists.

Existing databases are upgraded automatically: the first Admin becomes the Super Admin. When Manager permissions became one set for the role (update 0023), the role started from what every active Manager already had (the modules all of them had, at the lowest level), Jobs was copied from Quality Checks and Export Reports from Reports or Quality Checks; the result is in the audit log as `SEED_ROLE_PERMISSIONS`, for the Super Admin to review.

Everyone can open **My Account** to see their profile and access. Only the **Super Admin** sees a **Change my password** form there.

**Passwords:** password management is **Super Admin only**. The Super Admin changes their own password in My Account, and sets or resets other users' passwords in Workers & Users or Manager Access → Edit → New password. Admins, Managers and Workers have no change-password form. The backend refuses their requests with 403 (`POST /api/auth/change-password` and a password in `PUT /api/users/:id`), and refused attempts are written to the audit log. New accounts still get an initial password when they are created.

**Viewing passwords:** only the **Super Admin** can view other users' passwords, with **View password** (key icon) in Workers & Users or on Manager Access. They confirm with their own password each time, and every view, including refused attempts, is written to the audit log without the password itself.

How it works: sign-in still uses the one-way bcrypt hash. Next to it the password is stored encrypted (AES-256-GCM). The key is **not** in the database: it is created on first use in `backend/secrets/password-view.key` (or set `PASSWORD_VIEW_KEY` in `.env`). A copy of the database alone does not reveal passwords, but the database and the key together do, so keep the server and backups access-controlled.

- **Back up `backend/secrets/password-view.key` together with the database.** Without it the stored copies cannot be shown; signing in still works, and setting a new password makes it viewable again.
- Passwords set **before** this feature were only stored as a hash and cannot be recovered. They show "Not available" until the password is next set: a Super Admin reset, or the Super Admin changing their own password in My Account.

### Permanent delete (users, jobs, quality checks)

Permanent delete is for removing test data. It needs one of three permissions, checked by the backend on every request (403 without it):

| Permission | Super Admin | Admin | Manager / Worker |
|---|---|---|---|
| **Delete Users** | always | **never** | never |
| **Delete Jobs** | always | only if granted | never |
| **Delete Checks** | always | only if granted | never |

The Super Admin grants and revokes Delete Jobs and Delete Checks per Admin in **Workers & Users → Admin delete permissions** (ON/OFF, Save, Revoke all). **Delete Users is the Super Admin's alone**: it cannot be granted (the API answers 400), and a stored `delete:users` grant is ignored. Admins cannot grant permissions to anyone or change their own; Managers and Workers can never have them. They are stored in `manager_permissions` under the keys `delete:jobs`, `delete:checks` (`backend/src/lib/deletePermissions.ts`), and an Admin who is given another role loses them.

Every delete shows the server's **delete impact** first: the record, what goes with it (checks, values, exceptions, handovers), evidence files and their size, and anything blocking it. A **reason** is required and saved in the audit log. The delete runs in one transaction that re-checks the permission and the impact and refuses if anything changed since the preview; evidence files are removed from disk only after the commit (`backend/src/services/deletion.ts`).

- **Jobs:** a running job (Starting, Active, Ending) cannot be deleted. Force-close it first. A job's checks are deleted with it, never left detached.
- **Checks:** an open check of a running job, and a check a worker is filling in, cannot be deleted.
- **Users (Super Admin only):** any account, whatever it has done or is doing now. The dialog asks *"Are you sure you want to permanently delete this user and their history?"* and the account is deleted **with its history**: the checks the user was assigned, submitted, raised an exception on or added evidence to; their jobs (assigned to them, or started by them and never given to anyone), running ones included, with every check of those jobs; the handovers they gave or received; their evidence files, devices and permissions. Records that belong to someone else or to the plant setup, which the user only acted on (a job they ended for another worker, an exception they reviewed, a schedule assigned to them, Plant Calendar edits), stay, with the user's name removed. Audit log entries stay with the name and role. The only refusals: your own account, and the last active Super Admin. An unknown user id is 404. To keep someone's history, **disable** the account instead.
- **Bulk:** tick rows on screen (at most 200), type `DELETE <count>`, and give a reason. Above 20 records or 100 evidence files a second confirmation is asked. There is no "delete all".
- Audit actions: `DELETE_USER`, `DELETE_JOB`, `DELETE_CHECK`, `BULK_DELETE_USERS`, `BULK_DELETE_JOBS`, `BULK_DELETE_CHECKS`, `GRANT_DELETE_PERMISSION`, `REVOKE_DELETE_PERMISSION`. Audit entries are never deleted.
- **Take a database and uploads backup before deleting.** A permanent delete cannot be undone.

## One mobile app for every role

Workers, Managers, Admins and the Super Admin sign in to the **same mobile app** with their usual employee ID and password. The app reads the account's role and permissions from the backend (`GET /api/auth/me`) and opens:

- **Worker:** the worker screens as before (Today, History, Profile, checks, exceptions, alerts).
- **Admin / Super Admin:** a plant dashboard (progress, closed-day and shift-without-worker warnings, missed checks, repeated misses, recent submissions, setup issues) and every admin panel module: Quality Checks, Jobs, Exceptions, Reports (CSV and PDF), Plant Calendar with annual calendars and weekly rules, Workers & Users, Machines, Check Types, Parameters, Schedules, Departments, Shifts, Audit Logs and My Account. **Manager Access** is for the Super Admin only.
- **Manager:** a monitoring dashboard (today's progress, missed checks by worker, exceptions awaiting review, their own access) across every department, and only the modules the Super Admin enabled for the Manager role, as View or Manage.

Tabs and actions follow the permissions: a module without access is not shown, and edit/add/delete buttons only appear with Manage. Permissions are re-read every minute and when the app returns to the foreground. **The backend still checks every request**, so hidden screens are not the protection: Workers get 403 on every staff API, staff accounts get 403 on the worker APIs, Managers get 403 outside their modules and on Admin/Super Admin features (Admin accounts, passwords), and Admins and Managers get 403 on Manager Access.

**Mobile app access:** each account has a **Mobile app access** switch (Workers & Users → Edit, or Manager Access → Edit). When it is off, mobile sign-in is refused and an open mobile session is refused on its next request; the account's web panel session is not affected. The starter Super Admin starts with it off: turn it on in Workers & Users to use the app.

The screens live in `worker-mobile/src/staff/` (`StaffApp.tsx`, `screens/*`); the worker screens in `worker-mobile/src/worker/WorkerApp.tsx`. Login sends `app: 'mobile'`; older worker app versions (`app: 'worker'`) keep working for Workers.

## 2. Admin panel

```bash
cd admin-web
npm install
npm run dev                 # http://localhost:5173
```

The panel calls the backend on port 4000 of the same host. Set `VITE_API_URL` to use a different address.

To use it from a phone on the factory network, open `http://<PC address>:5173` (start.bat already runs Vite with `--host`).

### Page addresses

Every page has its own address (react-router-dom), so pages can be bookmarked, refreshed, shared and opened in a new tab, and the browser's Back and Forward buttons work. The routes are defined in `admin-web/src/lib/routes.ts`.

| Page | Address |
|---|---|
| Quality Monitoring · Overview | `/dashboard` |
| Quality Monitoring · Checks / one check | `/quality-checks` / `/quality-checks/<check id>` |
| Quality Monitoring · Jobs | `/jobs` |
| Exceptions | `/exceptions` |
| Reports | `/reports` |
| Parameters | `/parameters` |
| Check Types | `/check-types` |
| Machines | `/machines` |
| Schedules | `/schedules` |
| Plant Calendar | `/plant-calendar` |
| Workers & Users | `/workers` |
| Departments | `/departments` |
| Shifts | `/shifts` |
| Audit Logs | `/audit-logs` |
| Manager Access | `/manager-access` |
| My Account | `/account` |
| Sign in | `/login` |

**Quality Monitoring is one menu entry with three tabs**: Overview (the plant dashboard), Checks (every check with its filters, CSV and evidence) and Jobs. Each tab keeps its own address, so older links and bookmarks still open the right tab, and the menu entry opens the first tab the account may see. The tabs follow the existing modules and nothing was merged in the permission system: Overview needs the **Dashboard** module, Checks and Jobs the **Quality Checks** module, and a user who may see only one of them simply gets no tabs. The backend checks every request as before.

- `/` opens the first page the signed-in user may see (Quality Monitoring for admins).
- Signed out, any page goes to `/login?next=<page>` and returns to that page after sign-in. A deliberate sign-out opens a plain `/login`.
- A page the user has no permission for redirects to their first permitted page. An unknown address shows "Page not found" inside the panel.

The dev server (`npm run dev`) and `npm run preview` already serve `index.html` for every address. If the built panel (`npm run build` → `dist/`) is hosted by another web server, that server must also answer unknown paths with `index.html` (for example nginx `try_files $uri /index.html;`), otherwise refreshing a page such as `/reports` returns 404.

### Phones and tablets

The admin panel works from 375px phones up. Desktop (1024px and wider) keeps the compact layout; below that:

- The sidebar becomes a menu opened from the ☰ button in the header, which also shows the page title.
- Controls are touch-sized (40px inputs, 36px small buttons) and the root font is 16px instead of 13.5px. Components get this through `lg:` variants: write the touch size first and the desktop size with `lg:`, e.g. `h-[40px] lg:h-8`. Use pixel values for touch heights, because rem values are based on the 13.5px desktop root.
- Tables choose one of two phone layouts with a class on `<table>`:
  - `stack-sm`: list tables. Below 768px each row becomes a card, with the column name in front of every value. Labels are copied from the `<th>` cells automatically (`src/lib/responsiveTables.ts`), and cells showing only "—" are left out of the card.
  - `pin-first`: numeric comparison tables. They keep their columns and scroll sideways inside their card, with the first column pinned.
- The page itself never scrolls sideways; wide content scrolls inside its own container.

## 3. Mobile app

```bash
cd worker-mobile
npm install
npx expo start
```

Open it with Expo Go on a phone connected to the same Wi-Fi as the PC. In development the app automatically uses the PC running Expo as the backend (`http://<pc-ip>:4000`). For a fixed server set `EXPO_PUBLIC_API_URL`, e.g. `EXPO_PUBLIC_API_URL=http://192.168.0.10:4000`. Allow port 4000 through the Windows firewall if the phone cannot connect.

**Changing the server address without a new app:** on the sign-in screen tap **Server settings**, enter the server's address (for example `192.168.1.15:4000` or `http://192.168.1.15:4000`) and tap **Save & Connect**. The app checks that the Quality Monitoring server answers there (`/api/health`) before saving it; every request, photo, video and download then goes to the new address, and it is kept on the phone after a restart. **Use the built-in address** goes back to the address the APK was built with (`EXPO_PUBLIC_API_URL` in `eas.json`). If the app cannot reach its server when it starts, the error screen has the same **Server settings** button. A saved sign-in stays when only the server's IP address changed; another server simply asks to sign in again.

Android builds allow plain `http://` (`expo-build-properties` → `usesCleartextTraffic` in `app.json`), because the server on the plant network is reached over HTTP at the address set in the app.

## Who does each check

Every quality check is stored with the worker responsible for it, and the admin panel, reports, worker app and alerts all use that worker. That worker is **whoever started the job running on the machine** (`jobs.assigned_worker_id`):

1. the worker picks any running machine in the app and starts a job on it (a planned job, or a new job with its Item Code and PO No.; the Item Code decides the department, see "Departments" below);
2. from then on every check of that machine — the job's start, its interval checks and its end — belongs to them, and their phone is the one alerted;
3. a **handover** passes the job and its open checks to another worker;
4. ending the job releases the machine: anyone can pick it up next.

A machine with no running job is not being monitored: **no checks are created for it**, nothing is alerted and nothing can be missed. There is no permanent worker-machine assignment; the plant decides what is monitored by starting and ending jobs.

## Monitoring setup: what each parameter needs

Check Types, Machines and Schedules decide what a worker must do; nothing in the worker app is hardcoded. Both the admin panel and the mobile staff app show the same screens.

**Per parameter** (Check Types → parameter row): Required, **Photo**, **Video**, **Allow N/A**, and **Only while a job is running**. A parameter can need a photo, a video, both or neither, so a worker is never asked for evidence a reading does not need. For example: Viscosity photo only, Printing Quality photo and video, Machine Condition video only. The check type also keeps optional **Overall check photo/video** for one picture of the whole check, and **Allow manual submission**.

**Per machine and check type** (Schedules): the **monitoring interval**, the shift, the optional time window, the assigned worker and the **monitoring mode**:

- **Every interval** — the check is due every N minutes during the shift.
- **Job-based** — checks run only while a job is running on that machine.
- **Manual only** — no schedule; the worker submits when needed.

**A dropdown may ask something first** (Parameters → a Dropdown → *First choice*). **Corona Treatment** uses it: the worker picks the material (BOPP 38 / PET 56), and only then the dyne — **38, 40 and 56 Dyne, always all three, whichever material was chosen**. Both answers are recorded together as one reading, "BOPP 38, 40 Dyne", so the check detail, history, CSV and PDF show them without any change. The separate *Treatment* parameter is merged into it and is no longer on any check type; readings already taken against it keep their own snapshot. Leave *First choice* empty and the dropdown behaves exactly as before.

**Dropdown parameters** (Parameters → a Dropdown → *Allow multiple selection*) are single select by default, exactly as before. Turn the setting on and the worker can tap several options instead of one; they are recorded together as one comma-separated reading ("GMG, Pantone"), so the check detail, history, CSV and PDF show them without any change. The options themselves are never touched by the setting, an existing dropdown stays single select until an admin changes it, and an older worker app that knows nothing about the setting simply sends the one option it can choose.

**Per department** (Parameters → *Departments*, and Check Types → *Department*): a quality parameter can be used by **several departments** — Viscosity by Pouch and Label, a Nail Test by Sleeve alone. A check type then only offers the parameters of its own department, so the Label check type lists Viscosity and the Sleeve one does not. A parameter with **no** department is unassigned and every check type can use it, which is how every parameter behaved before. The departments a parameter serves are stored in `parameter_departments`, and the Parameters list shows them as one column ("Pouch, Label", or "Unassigned").

**Per department** (Check Types → Department): a check type that names a department is done **only on that department's jobs**, and a job's department comes from its Item Code (see "Departments" below). A Label job (Item Code RMLA…) gets the **Label** check type, a Sleeve job the **Sleeve** one, never the other's, whoever the worker is; a check type with **no department** belongs to the whole plant and every job gets it. This is enforced by the backend (`services/checkTypeScope.ts`), not by the app: the worker app is only ever sent the running job's check types, starting another department's check on the job answers **403**, and neither the shift schedules nor the job scheduler create a check of another department for a job. Staff screens still show every check type. The plant ships with two of them:

| Check type | Department | Parameters |
| --- | --- | --- |
| **Label** | Label | Artwork, Corona Treatment, Label, White Window Test, Deep Punching, Registration, Print Pressure Value, Addition, Text Matter, Direction, Treatment, Shared Card, Ink Photo |
| **Sleeve** | Sleeve | Artwork, Corona Treatment, Label, Nail Test, Deep Punching, Registration, Print Pressure Value, Addition, Text Matter, Duration, Shared Card, Ink Photo |

Label uses the **White Window Test** and Sleeve the **Nail Test**, in place of the older Tape Test. They are created once, on start-up (`backend/src/db/ensureCheckTypes.ts`), reusing the parameters and departments the plant already has; everything an admin changes afterwards stays as they set it.

**Not Applicable reasons** are configurable (**Check Types → N/A reasons**, in the admin panel and the mobile staff app alike; "Other" requires a remark). A parameter marked Not Applicable is recorded with its reason, never counted as Missed or Failed, and the check still counts as Completed.

**Exception reasons** are configurable too (admin panel: **Quality Setup → Exception Configuration**; mobile staff app: **Check Types → Exception reasons**). A worker picks one when a whole check cannot be done; the reason that needs an explanation ("Other") is marked *Requires remark*, and the worker app shows the active ones in their sort order. Deactivating a reason only takes it off that list: exceptions already recorded keep the text they were given.

Changing this configuration needs **Manage** on the module (Check Types, Schedules); Admins and the Super Admin always have it.

## Photo and video storage

Every photo and video is compressed before it is stored, so storage, uploads and loading stay small while inspection detail (fine print, registration, scratches, colour) stays clear. The compressed file replaces the upload; originals are not kept twice.

| | On the phone / in the browser | On the backend (stored file) |
|---|---|---|
| **Photo** | Resized to at most 3072 px on the longest side, JPEG 85 %, upright (Android/iOS app; web app for camera-app photos) | Photos not already that small are made upright, resized to at most 3072 px and saved as JPEG quality 80 (mozjpeg, full colour resolution), camera metadata (GPS, device) removed. An already compressed photo is stored as it is, never compressed twice |
| **Video** | Recorded at 480p (854 × 480 on Android and the web app, 640 × 480 on iPhones), 1.5 Mbit/s, H.264, compressed by the phone's encoder while recording (no second pass on the phone). The camera has a torch switch and zoom − / + buttons that work while recording | Compressed in the background after the check is saved: H.264 MP4 (plays in every browser and phone), at most 1280 px (720p), at most 30 fps, upright, no audio, fast start for streaming; CRF 23, at most 4 Mbit/s. The worker never waits for it |

Measured on phone photos from the plant and on test material (an inspection sheet with 10 px print, registration marks 1-2 px out, hairline scratches and colour patches differing by Delta-E 0.4-3.6; phone-like videos):

- Phone photo 2.2 MB (1864x4032) → 342 KB, SSIM 0.92 against the original; inspection sheet 1.4 MB → 318 KB with fine print, registration marks and scratches kept (SSIM 0.953-0.961 against the sheet, the phone's own file 0.960-0.971) and colour within Delta-E 0.6, differences between patches within 0.4 (2.3 is the smallest visible difference). 2560 px or less made the 10 px print blur, so 3072 px is kept.
- Video, 20 s 720p: Android-like 24 MB → 2.9 MB, iPhone HEVC 12 MB → 2.5 MB, 1080p 41 MB → 3.0 MB; VMAF 97 (above 93 shows no visible difference). A 60 s 1080p video: 122 MB → 8.8 MB, compressed in 42 s. With the app's 480p, 1.5 Mbit/s recording a minute is about 11 MB to upload (was about 31 MB at 720p) and about 6 MB stored. The API servers allow an upload 20 minutes (Node's default is 5), longer than the app's own 15-minute limit.

A file that cannot be compressed (unreadable, unusual format) is stored as uploaded, and the check still goes through. Videos waiting when the backend stops are compressed when it starts again. The admin panel shows each file's stored size and resolution; hovering it shows the size it was uploaded at. Re-sending a photo or video that was already used is still refused, whether it is the original or the stored copy. Settings: `MEDIA_*` in `backend/.env.example`.

## Monitoring timer: the next check starts from the last submission

The interval is counted from **the actual submission**, not from the previous notification (`backend/src/services/checkGenerator.ts`, `services/monitoringTimer.ts`):

- Interval 1 hour, check due 10:00, notification sent.
- The worker submits at 10:50, before the shift or job ends.
- The next check is due at **11:50**, and the 11:00 slot is never created or notified.

Only one check per machine and check type is open at a time (a database rule, not just app logic), so a notification is never sent twice. A missed check keeps the cadence: the next one is due an interval after the missed one. Each submission stores its time and the next monitoring time (`schedule_timers`, and `next_due_at` on the check) for audit. Times are stored in UTC; shift start and end are resolved in the plant timezone (`PLANT_TIMEZONE`, default `Asia/Kolkata`), so the server can run in any timezone.

**Manual submission:** the worker opens the machine and taps **Start check** at any time, without waiting for a notification. Manual submissions follow exactly the same required fields, evidence rules and limits, are marked **Manual** in the check, reports and CSV, and reset the timer the same way.

**Jobs (shift schedules in Job-based mode):** on a machine with job-based schedules the worker taps **Start job** (PO No.) and **End job**. Those checks are due from the job start and then every interval; nothing is due, and nothing is Missed, when no job is running. Parameters set to "Only while a job is running" are skipped automatically with the reason "No job running" when there is no job.

## Job-based check types: every parameter on its own frequency

A check type set to **Job-based** (Check Types → When it is checked) is checked per job, not per shift. Each parameter has its own **When checked**: Job start, Every 1 hour, Every 2 hours, Every 3 hours, a custom interval (5–1440 minutes), or Job end. There is no frequency for the check type as a whole; its **Grace** only says how long a scheduled check stays open before it counts as Missed (`backend/src/services/jobMonitoring.ts`).

1. **Start Job** (a job planned by an Admin/Manager on the **Jobs** page, or a new job: Item Code and PO No.): the backend works out the department from the Item Code, then the Job Start check asks for every Job start parameter of that department once. The job becomes active when it is submitted.
2. **Scheduled checks:** every interval parameter runs on its own clock, counted from the job start and then from its own last submission. A check (and its notification) asks for **only the parameters due at that time**; parameters due at the same time (within a minute, or already overdue) share one check. Example with Viscosity every 1 h, Print Quality and Tape Test every 2 h, Registration every 3 h: 11:00 Viscosity; 12:00 Viscosity, Print Quality and Tape Test; 13:00 Viscosity and Registration.
3. After each scheduled check the worker is asked **Continue the job or end the job?**. **End Job** is also a button on the machine screen.
4. **End Job** withdraws every scheduled check of the job that is not submitted yet (they are never notified and never count as Missed) and opens the **Job End check** with all Job end parameters. The job is **Completed** only when it is submitted.
5. **Handover Job** moves the running job and its open checks to the next worker, who is notified; the history stays with the job.

Scheduled checks are linked to their job and are created only for an **active** job, with the job row locked, so a job being ended at the same moment never gets a new one. Notifications are claimed in one statement that checks the job again (a scheduled check only while the job is active, the Job Start check while it is starting, the Job End check while it is ending), so a notification that was due but not yet sent is dropped when the job ends first, and no notification is ever sent twice. A completed or force-closed job never gets another check or notification.

Admins follow every job, its worker, start/end check, pending, missed and overdue checks and handovers on **Jobs** (web panel and mobile app), and can plan, hand over or force-close jobs there.

## Plant Calendar (closed days)

**Admin → Plant Calendar** marks days when the plant does not run, as **Plant Closed**, **Holiday** or **Shutdown**, with an optional reason. It has a month view with previous/next navigation. You can mark one date or a range of days, then edit, move or remove a closed day. On a closed date, taken as the local date of each check's scheduled time:

- no scheduled checks are generated, and checks already generated for that date but never submitted are removed;
- no due alerts are sent to workers (Android app or web app);
- nothing is marked **Missed**; closing a past date also removes that date's Missed checks from monitoring and reports;
- Completed and Exception records already submitted are kept;
- a test check cannot be created on the date.

**Weekly off.** The plant is normally closed on **Thursdays**. Every Thursday is treated as a closed day (no checks, no alerts, nothing Missed) unless that date has its own calendar entry. The weekly off days can be changed on the Plant Calendar page (Weekly off card). For each date the most specific setting wins:

1. a calendar entry for that date: **Adjustment Working Day** opens the plant, while Plant Closed, Holiday or Shutdown closes it;
2. otherwise the weekly off days are closed;
3. every other day is open.

A night shift that starts on an open day runs into the weekly off until its own end (Wednesday **Shift B** to Thursday 08:30, **Shift E** to Thursday 06:00). A shift that starts on the weekly off is not worked. After the weekly off every worker continues on their previous shift; nobody is moved automatically. If a worker chooses another shift at sign-in, the Pending and Missed checks left from the shift they just worked move to the new shift and stay open for its whole length.

So a Thursday marked as an Adjustment Working Day runs normally with checks and alerts, and all other Thursdays stay closed. Removing an Adjustment Working Day from a Thursday closes that date again and removes its open checks.

**Adjustment Working Day** is a fourth entry type. It marks a date the plant works although it would otherwise be closed, such as a Thursday worked in place of a holiday. The plant runs normally on those dates: checks are scheduled, workers get alerts and Missed checks count as usual.

**2026 company calendar.** The Gujarat Print Pack Publication 2026 calendar sheet is loaded into the Plant Calendar the first time the backend starts (`backend/src/db/holidayCalendar2026.ts`). It has 13 holidays: Uttarayan, Republic Day, Dhuleti, Independence Day, Rakshabandhan, Janmashtami, Navratri Ashtami, Navratri Nom, Bestu Varas, Bhai Dooj, and Padatar Divas on 11–13 Nov. It also has 8 adjustment working days, all Thursdays, each labelled with the holiday it replaces: 29/01, 06/08, 20/08, 01/10, 08/10, 22/10, 29/10 and 05/11. The import runs once per database, so later edits in the admin panel are kept, and any date that already had an entry is left unchanged. Missed checks already recorded on past holidays are removed. Databases that loaded an earlier, mistyped list of adjustment dates are corrected once; entries an admin created are left alone.

Removing a closed day (or moving it to another date) reopens the old date, and its checks are generated again from the schedules. The Dashboard and the worker app show "Plant closed today". Access is the **Plant Calendar** module in Manager Access: view shows the calendar, and manage marks, edits and removes days. Every change is written to the audit log. The logic is in `backend/src/services/plantCalendar.ts`.

## Annual calendars (2027 onwards)

From **1 Jan 2027**, plant closures come from the database, so there is no yearly code or data entry. Dates up to **31 Dec 2026** keep the original Plant Calendar setup exactly as it is: the 2026 holidays and adjustment days, and the Thursday weekly off, which is now locked. As a result, 2026 check statuses, Missed counts and reports never change.

**Admin → Plant Calendar** has three tabs:

- **Calendar**: the month view. Every day shows whether the plant is open and why (holiday, adjustment working day, weekly off). A date from 2027 links to its annual calendar.
- **Annual calendars**: one calendar per year (2027, 2028, …).
  1. Create the year.
  2. **Import the company document.** Excel (.xlsx) and CSV are read exactly, and so is a PDF that contains text. Photos and scanned PDFs are read with **offline OCR** (Tesseract with English and Gujarati, running on this server, so the document never leaves it).
  3. **Review.** The document is shown next to the extracted dates. The admin can edit, add, delete or confirm every row.
  4. **Approve.** Only approved dates affect scheduling. Edits made after approval wait for the next approval, and the published dates stay in use until then.
- **Weekly rules**: recurring closures, e.g. *every Thursday from 2027-01-01, no end date*. Rules apply to every future year automatically. A rule can be added, ended or (before it starts) deleted, but a change can only take effect from today onwards, never earlier.

**Nothing is guessed.** OCR readings below 85% confidence, or dates that do not agree with a second digits-only reading, are marked *uncertain*. An unreadable date is left empty. Approval is blocked until every row is fixed or confirmed against the document. The review also detects conflicts:

- **Must be fixed:** a date listed twice, a date outside the year, a row with no date, and any change to a date that has already passed.
- **Must be confirmed:** the weekday printed on the document not matching the date; an adjustment working day that falls on a day that is already open, i.e. not a weekly off; an adjustment day without its holiday; and uncertain OCR readings.

**Priority for a date:** an approved Adjustment Working Day opens the plant; an approved Holiday, Plant Closed or Shutdown closes it; otherwise the weekly rules apply; otherwise the plant is open. Closed dates generate no checks and no alerts, and nothing on them is marked Missed. Adjustment working days run normally.

The code is in `backend/src/services/weeklyRules.ts`, `calendarYears.ts` (review, conflicts, approval), `calendarExtraction.ts` (Excel/PDF/OCR) and `calendarImport.ts` (rows → dates). Uploaded documents are stored in `backend/calendar-documents/` (not committed) and are only served to signed-in users with Plant Calendar access.

## Departments: the Item Code decides, and Managers see every department

**Machines and workers are shared: the department belongs to the work, and the Item Code names it.** The same machine runs Pouch work on one job and Label work on the next, and the same worker may do Pouch today and Sleeve tomorrow. The start of a job's Item Code (its **prefix**) says which department the job is for:

| Item Code starts with | Department |
| --- | --- |
| RMLA (e.g. RMLA12345, RMLA-001) | Label |
| RMPO (e.g. RMPO56789) | Pouch |
| RMSL (e.g. RMSL98765) | Sleeve |

- The mapping is kept in **one place**: the admin panel's **Workers & Departments → Department Configuration** page (`/department-configuration`, table `department_mappings`), and applied only by the backend (`services/itemCodeDepartment.ts`); the apps only show what it decided. A new prefix (e.g. RMXX → a new department added in the page's Departments list first) is added there, with no code change. Each mapping can be added, edited, activated / deactivated and deleted; a mapping already used by jobs cannot be deleted (deactivate it instead). Every change is written to the audit log (entity `DepartmentMapping`). The Departments list on the same page shows each department's active prefixes read only.
- Prefixes are unique and may not overlap (RM would swallow RMLA), so an Item Code matches at most one mapping; the longest prefix would win anyway. An **inactive mapping**, or a mapping to an **inactive department**, is refused with a clear message (e.g. "Item Code prefix RMSL (Sleeve) is inactive in Department Configuration, so jobs with this Item Code cannot be planned or started.") — the Item Code is never passed on to another department. An inactive mapping keeps its prefix reserved.
- A **new department** only gets its jobs' department from the mapping; its jobs cannot start until its check types and parameters are set up on the machines ("No quality checks are set up for … on this machine").
- API (Departments module: view to read, manage to change; Admins and the Super Admin always manage, Managers only when the Super Admin grants Departments → Manage, workers never): `GET /api/department-mappings`, `POST /api/department-mappings`, `PATCH /api/department-mappings/:id` (prefix and/or department), `PATCH /api/department-mappings/:id/status` (`{ isActive }`), `DELETE /api/department-mappings/:id`.
- Matching ignores upper/lower case and surrounding spaces: `rmla12345`, `RMLA12345` and `Rmla12345` are all Label. New Item Codes are stored in upper case.
- **Job Check Plan (before Start Job):** the worker enters the Item Code and PO and taps **Show Check Plan**. The backend names the department and returns that department's checks, grouped as **Before job start** (Job Start parameters), **During job / every N min** (interval parameters) and **At job end** (Job End parameters), straight from the Check Types configuration (`GET /api/worker/machines/:id/job-plan?itemCode=` or `?plannedJobId=`; read only, it creates no job, check or notification). Nothing about a department is written in the app. **Start Pre-Start Checks** then opens the Job Start check; the job only starts (interval checks, End Job) once every pre-start check is submitted, and the backend refuses anything else with "Please complete all required pre-start checks before starting the job." The running job's card shows the same plan with what is done, due now and next due (`checkPlan` on `GET /api/worker/machines`, worked out like the scheduler).
- **Start Job:** there is no department question. The worker app then shows the department, read only, on the **Current Job** card (Item Code, PO No., Department, Status), the job details, the open check's Job details, the History list and each history record. The backend works out the department and loads only its check types and parameters, from Job Start to Job End (`POST /api/worker/machines/:id/jobs`; the response names the department). An Item Code with no known prefix is refused with **"Unable to determine the job department from this Item Code. Please check the Item Code."** and no job starts; a department without quality checks on that machine is refused too.
- **Planning a job** (Jobs → Plan Job) needs the Item Code, and its department is worked out the same way; it is worked out again when the worker starts the job.
- A **job** keeps its department for good — a handover moves who is responsible, never which department the job belongs to or which checks it asks (`jobs.department_id`). Editing a mapping later never recalculates saved jobs or checks: they keep the department they were given.
- A **check** takes the department of the job it was done in, or of its check type when it was done outside a job (`quality_checks.department_id`), so earlier records never change when the worker's next job is for another department.

The department on a worker's account never decides a job's department. (It is only used for a shift check type started by hand while no job is running.)

**Managers see every department.** A Manager's Dashboard, Quality Checks, Exceptions, Jobs, Reports, Worker Performance and history cover Label, Pouch, Sleeve and any future department, with the same "All departments" / per-department filters an Admin has. What a Manager may open is decided only by the Manager role's module permissions (see "Roles and manager permissions"), never by a department on their account.

Workers are unaffected: they only ever see their own checks and their own performance.

## Worker Performance and the score

**Admin → Worker Performance** shows, for the chosen period, every worker's checks, how many were completed, taken as an exception, missed or still open, and the resulting score. Workers see only their own figures, under **My performance** on the Profile screen of the app.

Only checks whose time is over are counted: submitted, taken as an exception, Missed, or past the end of their window. A check still open inside its window is shown as **open** and is not counted yet, so nobody is marked down during a shift for a check that still has time left. An exception (a reasoned "could not do it" with a photo) counts as done; only **Missed** checks lower the score:

```
assigned     = checks whose time is over
done         = completed + exceptions
completion % = done / assigned x 100
score        = completion % - 100 = -(missed %)
```

So 10 counted checks with 8 done is 80% and a score of **-20%**; nothing missed is **0%**, everything missed is **-100%**, and a worker with no counted checks is **0%**. The score is a share, not a count. (The old "penalty per missed check" setting is no longer used and its Score Settings module has been removed; the `score_settings` table is kept only as history.)

**Filters:** date, date range, department, worker, machine, shift and PO No. The score is recalculated for whatever is selected, so "25/09/2026" scores only that day's checks.

**The department filter counts the work of that department**: the department recorded on each check (from its job's Item Code), not a department on the worker's account. So "Label" scores every worker on the Label checks they were given, and the same worker can appear under Pouch for their Pouch work.

**Who sees what** (enforced by the backend, `routes/performance.ts`):

| | See all workers | Filters |
| --- | --- | --- |
| **Super Admin / Admin** | Every department | Yes |
| **Manager** with the Worker Performance module | Every department | Yes |
| **Worker** | No (403) | Own period only |

A worker reads their own figures from `GET /api/worker/performance`, which takes the worker from the signed-in account: adding someone else's worker id to the request changes nothing. The Super Admin gives the Manager role **Worker Performance** (view only) in Manager Access.

## Quality Monitoring Report (PDF)

**Admin → Reports → Download Report (PDF)** builds the full IPQC-style report for the selected date range and filters. It is generated on the server (`backend/src/services/reportData.ts` assembles the data, `reportPdf.ts` lays it out), so every section is built from the database and reconciles with the detailed log.

Sections: report header, executive summary, result breakdown, machine-wise, worker-wise, shift-wise and date-wise summaries, the full check log (one row per scheduled check, with its Check ID), completed check details with each parameter reading, parameter readings outside limits, missed checks, exception checks, quality issues requiring attention, performance analysis, trends, evidence appendix with the captured photos, and a sign-off block. Every page is **A4 portrait** with the same margins, header and footer — there are no landscape pages. Wide tables are fitted to the portrait width by stacking related fields in one column (machine over code, worker over employee ID, date over time). Table headers repeat on every page and rows are never split.

`gridWidths()` in `reportPdf.ts` checks each table against the portrait budget and warns in the backend log if a table would print past the margin. pdfmake treats column `widths` as *content* widths and adds cell padding and rules on top, so the budget is `523 − columns × 6.4 − 0.4` points.

**Status and Result** of a check are only **Completed**, **Missed** or **Exception** (`backend/src/lib/result.ts`). They track whether the worker did the scheduled check, not whether the readings were good:

- **Completed** — the worker submitted the form with the evidence each parameter needs. Parameters marked **Not Applicable** (with their reason) are included; they are never counted as Missed or Failed.
- **Missed** — not completed or submitted within the required time.
- **Exception** — the check could not be done; the worker submitted exception details and photo/video.

A check that is not finished yet has no status and shows "—" (counted as *Open*). Parameter readings keep their own PASS/FAIL against the limits as separate data; a reading outside its limits never changes the status. **Completion Rate** = Completed ÷ Scheduled.

Fields the system does not record (corrective action, CAPA reference, a reason for a missed check) print as "Not Available" or "Reason not provided" rather than being invented. An optional plant name (the `plant` setting; no screen edits it any more, so it is set directly in the `settings` table) prints under the company name; leave it empty and no plant line is shown, in the report or in the Admin header. The company name comes from the `company` setting (`{ "name": ..., "department": ... }`), falling back to Gujarat Print Pack Publications Pvt. Ltd. and Quality / IPQC.

## Worker web app (iPhone and PC)

iPhones cannot install the Android APK, so the same worker app is also built for the web. It is the same code as the Android app (Expo + React Native Web), uses the same APIs, login, checks and notifications, and is served by the backend:

```bash
cd worker-mobile
npm run build:web          # writes worker-mobile/dist; start.bat does this for you
```

Open `http://<server>:4000/app/` on the phone or PC (the backend root `/` redirects there). Workers sign in with their employee ID, select their machine, then **Start check** (or open a check they were alerted about), capture the photo or video each parameter needs, fill the form and submit, exactly as in the Android app. A confirmation screen shows what was sent and when the next check is due.

Only a few device-specific pieces differ, in `*.web.tsx` / `*.web.ts` files next to the phone versions: the camera (browser camera), token storage (browser storage), dialogs, the date picker and notifications (Web Push).

### HTTPS: needed on iPhones for the live camera, Home Screen app and notifications

Browsers only allow these on HTTPS, with a certificate the device trusts:

| Over | Camera | Add to Home Screen | Notifications |
| --- | --- | --- | --- |
| Plain HTTP (`http://<server>:4000/app/`) | Opens the phone's camera for each photo | No | No |
| HTTPS with a trusted certificate (`https://<server>:4443/app/`) | Live camera preview inside the app | Yes | Yes (iPhone: from the Home Screen app, iOS 16.4+) |

The backend runs HTTPS **next to** HTTP: the Android app and the admin panel keep using port 4000, because Android apps do not trust a company certificate installed on the phone.

To turn HTTPS on with a company certificate authority (for example with [mkcert](https://github.com/FiloSottile/mkcert)) on the server PC:

```bash
mkcert -install
mkcert -cert-file backend/certs/server.pem -key-file backend/certs/server-key.pem 192.168.0.105 localhost
```

Use the server's LAN address (or its DNS name). Then set in `backend/.env`:

```
HTTPS_PORT=4443
HTTPS_CERT_FILE=certs/server.pem
HTTPS_KEY_FILE=certs/server-key.pem
```

Restart the backend; its log prints the `https://…/app/` address. Allow port 4443 through the Windows firewall. Each phone must trust the certificate authority once: copy `rootCA.pem` from `mkcert -CAROOT` to the phone, install it, and on iPhone also enable it under **Settings → General → About → Certificate Trust Settings**. A certificate from your company's domain avoids this step.

**iPhone workers, once:** open the `https://` address in Safari → **Share** → **Add to Home Screen**. Open **Quality Worker** from the Home Screen, sign in, go to **Profile** and tap **Turn on alerts**.

Photo rules are the same as in the Android app: photos are taken now, not picked from the gallery. Without HTTPS, where the page cannot show a live camera, the phone's camera opens instead and a file older than 10 minutes is refused. The backend still enforces its own 30-minute freshness check and rejects duplicate files.

## Phone alerts for due checks

The backend checks every minute for checks that have just become due and alerts the workers assigned to that machine. How the alert reaches the phone depends on how the app is running:

| Running as | How alerts arrive | Works when the app is closed |
| --- | --- | --- |
| **Expo Go** (development) | The app schedules the alerts on the phone itself from the check list it fetched | Yes, but only for checks it knew about the last time it was open |
| **Development or production build** | The backend sends them through Expo's push service | Yes, always |
| **Worker web app** (iPhone, Android browser, PC) | The backend sends them through Web Push; the browser's service worker shows them | Yes, needs HTTPS (see above). On iPhone only from the Home Screen app |

All three go to the same recipient (the worker running the job) and each check is notified once. **Admin → Workers & Users → Test alert** reaches phones and browsers alike.

Expo Go cannot receive server-sent push notifications (Expo removed that in SDK 53), which is why the app falls back to scheduling them locally during development. **The real setup is an installed APK with server push** — see `worker-mobile/PUSH_SETUP.md` for the full steps (Expo account, Firebase key, `eas build`, install, test).

The worker turns alerts on by allowing the permission the first time they sign in; **Profile → Alerts** shows the current state. Set `PUSH_DISABLED=1` in `backend/.env` to stop the backend sending anything, and run `npm run notify:once` in `backend/` to trigger one pass by hand.
