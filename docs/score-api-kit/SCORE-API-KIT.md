# PouchWale Quality: Score API kit

This file is written for the AI agent (or developer) that builds the integration. It lets an online app show the quality scores of the plant's workers for **any date range** and **any department** the app's user picks.

## 1. What you were given

| Item | Value |
|---|---|
| Endpoint (base URL) | `QUALITY_API_URL`, for example `https://<address given by the owner>` with no `/` at the end |
| API key | `QUALITY_API_KEY`, starts with `qm_` |
| This kit | the addresses, the fields, a ready client and the checklist below |

The key can only **read scores**. It cannot change anything, and every other part of the system answers 403.

## 2. Rules you must follow

1. Keep `QUALITY_API_KEY` in the server-side secrets (environment variables). Never put it in browser code, in the repository or in a log. Browsers are blocked by CORS as well, so call the API only from your server.
2. Send the key in the `X-API-Key` header on every request. Only GET is allowed.
3. Dates are `YYYY-MM-DD` in India time (Asia/Kolkata), and both the first and the last day are included.
4. Do not type department ids into the code. Read them from `/api/performance/filter-values`.
5. Show the scores as they come. Do not work out your own.
6. Cache each answer for 1 to 5 minutes and use a timeout of 15 seconds. When the plant's server cannot be reached, show the last saved answer with its time and a "Try again" button, not an empty page or zeros.

## 3. Addresses

### Departments (for the dropdown)

`GET /api/performance/filter-values`

Use `departments`: `[{ "id": "<uuid>", "name": "IPQC (Print)" }]`. The same answer has `workers` (`id`, `name`, `employeeId`, `departmentId`), `shifts`, `machines` and `activities` (check types), if you want more filters later.

### Scores for a date range

`GET /api/performance/workers?from=2026-12-01&to=2026-12-07&departmentId=<uuid>`

| Parameter | Needed | Meaning |
|---|---|---|
| `from`, `to` | no | First and last day. Without them: today |
| `departmentId` | no | One id, or several with commas. Without it: all departments. It filters by the department of the **work**, not of the worker |
| `workerId`, `shiftId`, `machineId`, `activityId` | no | One id, or several with commas |

```json
{
  "from": "2026-11-30T18:30:00.000Z",
  "to": "2026-12-07T18:30:00.000Z",
  "totals": { "workers": 2, "assigned": 192, "completed": 121, "missed": 46, "exceptions": 25, "open": 3, "score": -24, "completionRate": 76 },
  "workers": [
    { "workerId": "<uuid>", "workerName": "Sample Worker", "employeeId": "GP3-0000", "assigned": 92, "completed": 21, "missed": 46, "missedChecks": 46, "exceptions": 25, "open": 0, "score": -50, "completionRate": 50 }
  ]
}
```

`from` and `to` in the answer are exact times in UTC, and `to` is the end of the last day. For a page title use the dates you sent. The answer has a `scope` field too: ignore it. Workers come worst score first.

### Scores day by day for one week

`GET /api/performance/weekly?week=2026-12-07&departmentId=<uuid>`

`week` is any day of the week (Sunday to Saturday). Each row has `name`, `employeeId`, `department`, `days` (one entry for each date in the top-level `days`) and `week` (the total). A day with no counted work has `"score": null`: show it as "-", not as 0.

### Score since the worker started

`GET /api/performance/overall?departmentId=<uuid>`

Each row has `name`, `employeeId`, `department`, `since` and `overall` (with `score`).

## 4. What the numbers mean

- `score` = finished work in percent, rounded down, minus 100. **0 is the best**, -100 is the worst. It is never above 0.
- `completed` and `exceptions` both count as finished. Only `missed` lowers the score.
- `assigned` = `completed` + `exceptions` + `missed`. `open` is work whose time is not over yet: it is not counted.
- `completionRate` = `score` + 100.
- A night shift counts for the day it started.
- The plant is closed on Thursdays, so a Thursday can be empty. That is not an error.

Colours, if you want them: 0 green, -1 to -20 amber, below -20 red.

## 5. Answers other than 200

| Status | Meaning | What to do |
|---|---|---|
| 400 | A date or an id is written wrongly | Fix the request; `error` says what |
| 401 | The key is missing, wrong or switched off | Ask the owner for the key |
| 403 | Not a score address, or not a GET | Use only the addresses above |
| 5xx, timeout | The plant's server or its internet is down | Show the last saved answer, try again later |

Errors look like `{ "error": "text" }`.

## 6. Ready client (Node 18 or newer, no packages)

Save as `quality-scores.mjs` on the server side.

```js
const BASE = (process.env.QUALITY_API_URL ?? '').replace(/\/+$/, '')
const KEY = process.env.QUALITY_API_KEY ?? ''
const FRESH_MS = 2 * 60_000
const saved = new Map() // address -> { at, data }

async function get(path, query = {}) {
  if (!BASE || !KEY) throw new Error('Set QUALITY_API_URL and QUALITY_API_KEY')
  const url = new URL(BASE + path)
  for (const [k, v] of Object.entries(query)) if (v?.length) url.searchParams.set(k, Array.isArray(v) ? v.join(',') : v)
  const old = saved.get(url.href)
  if (old && Date.now() - old.at < FRESH_MS) return { ...old, stale: false }
  let res
  try {
    res = await fetch(url, { headers: { 'X-API-Key': KEY }, signal: AbortSignal.timeout(15_000) })
  } catch {
    if (old) return { ...old, stale: true }
    throw new Error('The plant server cannot be reached')
  }
  if (res.status >= 500 && old) return { ...old, stale: true }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `Score API answered ${res.status}`), { status: res.status })
  const entry = { at: Date.now(), data }
  if (saved.size > 500) saved.clear()
  saved.set(url.href, entry)
  return { ...entry, stale: false }
}

/** [{ id, name }] for the dropdown. */
export const getDepartments = async () => (await get('/api/performance/filter-values')).data.departments

/** from, to: 'YYYY-MM-DD', both days included. departmentIds: [] for all. */
export async function getScores({ from, to, departmentIds = [] }) {
  const { at, stale, data } = await get('/api/performance/workers', { from, to, departmentId: departmentIds })
  return { from, to, updatedAt: new Date(at).toISOString(), stale, totals: data.totals, workers: data.workers }
}

/** Day by day for the week of the given date. */
export const getWeek = async ({ week, departmentIds = [] }) => (await get('/api/performance/weekly', { week, departmentId: departmentIds })).data
```

## 7. What to build in the online app

1. Two secrets: `QUALITY_API_URL`, `QUALITY_API_KEY`.
2. A server route, for example `GET /quality/scores?from=&to=&departmentId=`, that needs the app's own sign-in, checks the inputs and calls `getScores`. The scores are about named people, so never leave this route open to everyone.
3. A page with: From and To dates (start with today, plus quick buttons Today, Yesterday, This week, This month), a department dropdown (All, then `getDepartments()`), the total score large at the top, and a table: name, employee ID, done, exceptions, missed, score.
4. Show "Updated at" and, when `stale` is true, "The plant server cannot be reached, showing the last saved scores".

## 8. Check before you say it is done

- [ ] `getDepartments()` lists the departments.
- [ ] Changing the dates changes the numbers, and one department shows fewer rows than All.
- [ ] A date range with no work shows "No checks in these dates", not an error.
- [ ] A wrong key shows a clear message and does not crash the page.
- [ ] The key is not in the browser's network tab, the page source or the repository.
- [ ] Someone who is not signed in to the online app cannot see the scores.
