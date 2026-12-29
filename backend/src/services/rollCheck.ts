import { randomBytes } from 'node:crypto'
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, qualityChecks, rollChangeRows, settings } from '../db/schema'
import { badRequest } from '../lib/http'
import { decryptPassword, encryptPassword } from '../lib/passwordVault'
import { addDays, dateKey } from '../lib/time'

/**
 * Roll Check: the roll changes of each PO in the production Google Sheet against how many times the
 * PO's Printing check was completed here.
 *
 * The sheet stays private. A separate Apps Script project (appsScript below, made by the Super Admin,
 * so scripts the sheet already has are not touched) answers with its newest rows when it is called with the secret key; this server calls it every
 * hour, because Google cannot reach a server on the factory network.
 */

const SHEET_ID = '129_-dojx_JtuF_ZWiqtmoAoqbkuyyO-J-k19TMOL1oQ'
/** The sheet's tab (its gid) and the columns read, found by their header so columns may move. */
const SHEET_GID = 0
const COLUMNS = ['Actual Date', 'M/C', 'Operator Name', 'PO no', 'FG Code', 'System Run mtr', 'Roll Change'] as const
/** Rows this many days back are read again each time: late entries and corrections are picked up. */
const WINDOW_DAYS = 90
const SYNC_EVERY_MS = 60 * 60_000
const SETTINGS_KEY = 'roll_check'
/** The check type compared with the sheet: Printing. */
const PRINTING_CODE = 'POUCH-PRINTING-IPQC'

interface Connection {
  url: string | null
  keyEncrypted: string
  lastTryAt?: string
  lastSyncAt?: string
  lastError?: string | null
}

async function loadConnection(): Promise<Connection | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, SETTINGS_KEY))
  return (row?.value as Connection | undefined) ?? null
}

async function saveConnection(value: Connection) {
  await db.insert(settings).values({ key: SETTINGS_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
}

/** The script the Super Admin pastes into a new Apps Script project. */
export const appsScript = (key: string) => `// PouchWale Quality Monitoring: Roll Check. Reads the printing sheet only; it changes nothing.
const KEY = '${key}';
const COLUMNS = ${JSON.stringify(COLUMNS)};

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  if (body.key !== KEY) return answer({ error: 'Wrong key. Copy the script again from Roll Check.' });
  const sheet = SpreadsheetApp.openById('${SHEET_ID}').getSheets().filter(s => s.getSheetId() === ${SHEET_GID})[0];
  const values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getDisplayValues();
  const header = values[0].map(h => h.trim());
  const at = COLUMNS.map(name => header.indexOf(name));
  const missing = COLUMNS.filter((name, i) => at[i] < 0);
  if (missing.length) return answer({ error: 'Column not found in the sheet: ' + missing.join(', ') });
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const d = values[i][at[0]].split('/'); // DD/MM/YYYY
    if (d.length === 3 && d[2] + '-' + d[1] + '-' + d[0] >= body.from) rows.push(at.map(c => values[i][c]));
  }
  return answer({ rows: rows });
}

function answer(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
`

/** The connection for the Super Admin's setup card; the key is made the first time. */
export async function connectionForSetup() {
  let connection = await loadConnection()
  if (!connection) {
    connection = { url: null, keyEncrypted: encryptPassword(randomBytes(24).toString('base64url')) }
    await saveConnection(connection)
  }
  const key = decryptPassword(connection.keyEncrypted)
  if (!key) throw badRequest('The stored key cannot be read on this server')
  return { url: connection.url, script: appsScript(key) }
}

/** Only Google Apps Script web apps: the server must not be made to call any other address. */
const SCRIPT_URL = /^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+|macros)\/s\/[\w-]+\/exec$/

export async function setScriptUrl(url: string) {
  if (!SCRIPT_URL.test(url)) throw badRequest('Paste the Web app URL from Apps Script. It starts with https://script.google.com/ and ends with /exec')
  await connectionForSetup()
  await saveConnection({ ...(await loadConnection())!, url })
}

export type CallScript = (url: string, body: { key: string; from: string }) => Promise<unknown>

const callScript: CallScript = async (url, body) => {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) })
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    // Google answers with a web page when the script asks for a sign-in or failed.
    throw new Error('Google did not return data. In Apps Script, deploy as Web app with "Execute as: Me" and "Who has access: Anyone".')
  }
}

/** One sheet row as stored; null for a row without a date or PO. */
function parseRow(row: unknown) {
  if (!Array.isArray(row)) return null
  const [date, machine, operator, po, itemCode, metres, rolls] = row.map((v) => String(v ?? '').trim())
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date)
  if (!d || !po) return null
  const number = (v: string) => Number(v.replace(/,/g, '')) || 0
  return { date: `${d[3]}-${d[2]}-${d[1]}`, machine, operator, po, itemCode, runMetres: number(metres), rollChanges: Math.round(number(rolls)) }
}

let syncing = false

/** Reads the sheet's newest rows and replaces the stored ones of the same days. */
export async function syncRollSheet(call: CallScript = callScript) {
  if (syncing) throw badRequest('The sheet is being read already. Try again in a minute.')
  syncing = true
  try {
    const connection = await loadConnection()
    if (!connection?.url) throw badRequest('Connect the Google Sheet first')
    const lastTryAt = new Date().toISOString()
    try {
      const from = dateKey(addDays(new Date(), -WINDOW_DAYS))
      const answer = (await call(connection.url, { key: decryptPassword(connection.keyEncrypted) ?? '', from })) as { error?: string; rows?: unknown[] }
      if (answer.error) throw new Error(answer.error)
      const rows = (answer.rows ?? []).map(parseRow).filter((r) => r !== null && r.date >= from) as NonNullable<ReturnType<typeof parseRow>>[]
      // An empty answer is a fault (90 days always have production): the stored rows are kept.
      if (!rows.length) throw new Error('The sheet returned no rows')
      await db.transaction(async (tx) => {
        await tx.delete(rollChangeRows).where(gte(rollChangeRows.date, from))
        for (let i = 0; i < rows.length; i += 1000) await tx.insert(rollChangeRows).values(rows.slice(i, i + 1000))
      })
      await saveConnection({ ...connection, lastTryAt, lastSyncAt: new Date().toISOString(), lastError: null })
      return rows.length
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await saveConnection({ ...connection, lastTryAt, lastError: message })
      throw badRequest(message)
    }
  } finally {
    syncing = false
  }
}

/** The scheduler's part (index.ts): reads the sheet once an hour while it is connected. */
export async function syncRollSheetIfDue() {
  if (syncing) return
  const connection = await loadConnection()
  if (!connection?.url || (connection.lastTryAt && Date.now() - Date.parse(connection.lastTryAt) < SYNC_EVERY_MS)) return
  await syncRollSheet()
}

export type RollState = 'OK' | 'SHORT' | 'NO_ROLL'

/**
 * The POs that ran on a date (or, with `po`, the POs whose number contains it, on any date). Both
 * numbers are the PO's totals over all its days, so a job across two shifts is compared whole.
 */
export async function rollCheckReport(filter: { date?: string; po?: string }) {
  const connection = await loadConnection()
  const [{ upTo }] = await db.select({ upTo: sql<string | null>`max(${rollChangeRows.date})::text` }).from(rollChangeRows)
  const date = filter.date ?? upTo ?? dateKey(new Date())
  // Only real jobs: maintenance, samples and other entries (PM…, SP…, SC…) are not FG items.
  const isJob = sql`${rollChangeRows.itemCode} ilike 'FG%'`
  const picked = db
    .selectDistinct({ po: rollChangeRows.po })
    .from(rollChangeRows)
    .where(and(isJob, filter.po ? sql`position(${filter.po} in ${rollChangeRows.po}) > 0` : eq(rollChangeRows.date, date)))
  const sheet = await db
    .select({
      po: rollChangeRows.po,
      itemCode: sql<string>`min(${rollChangeRows.itemCode})`,
      machines: sql<string[]>`array_agg(distinct ${rollChangeRows.machine})`,
      operators: sql<string[]>`array_agg(distinct ${rollChangeRows.operator})`,
      firstDate: sql<string>`min(${rollChangeRows.date})::text`,
      lastDate: sql<string>`max(${rollChangeRows.date})::text`,
      runMetres: sql<number>`round(sum(${rollChangeRows.runMetres}))::float`,
      rollChanges: sql<number>`sum(${rollChangeRows.rollChanges})::int`
    })
    .from(rollChangeRows)
    .where(and(isJob, inArray(rollChangeRows.po, picked)))
    .groupBy(rollChangeRows.po)
    .orderBy(sql`max(${rollChangeRows.date}) desc`, rollChangeRows.po)
    .limit(500)

  const pos = sheet.map((r) => r.po)
  const counted = pos.length
    ? await db
        .select({
          po: sql<string>`trim(${qualityChecks.jobNo})`,
          completed: sql<number>`(count(*) filter (where ${qualityChecks.status} = 'COMPLETED'))::int`,
          exceptions: sql<number>`(count(*) filter (where ${qualityChecks.status} = 'EXCEPTION'))::int`
        })
        .from(qualityChecks)
        .innerJoin(activities, eq(activities.id, qualityChecks.activityId))
        .where(and(eq(activities.code, PRINTING_CODE), lte(qualityChecks.scheduledAt, new Date()), inArray(sql`trim(${qualityChecks.jobNo})`, pos)))
        .groupBy(sql`trim(${qualityChecks.jobNo})`)
    : []
  const byPo = new Map(counted.map((c) => [c.po, c]))
  const rows = sheet.map((r) => {
    const completed = byPo.get(r.po)?.completed ?? 0
    const state: RollState = !r.rollChanges ? 'NO_ROLL' : completed >= r.rollChanges ? 'OK' : 'SHORT'
    return { ...r, completed, exceptions: byPo.get(r.po)?.exceptions ?? 0, state }
  })
  return {
    date,
    upTo,
    connected: !!connection?.url,
    lastSyncAt: connection?.lastSyncAt ?? null,
    lastError: connection?.lastError ?? null,
    rows
  }
}
