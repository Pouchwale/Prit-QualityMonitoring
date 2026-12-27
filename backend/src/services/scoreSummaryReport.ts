import pdfmake from 'pdfmake'
import type { Content, TDocumentDefinitions, TableCell } from 'pdfmake/interfaces'
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, departments, jobs, machines, qualityChecks, shifts, users } from '../db/schema'
import { addDays, dateKey, formatDateKey, formatLocalDate, formatLocalTime } from '../lib/time'
import { inCheckDays, rate, scoreOf } from './performance'
import { notTestAccount } from './testAccounts'
import { groupTasks, roundMachines } from './rounds'
import { getCompanyPlantName } from './automatedReports'
import { C, logoDataUri } from './crystalReportPdf'
import { approvedLeaveIn } from './leaveMarks'

pdfmake.addFonts({
  Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' }
})

/**
 * Worker Score Report (Reports → Score Summary): each worker's score and the tasks behind it, for a
 * period, optionally one worker. Text only: no photos.
 *
 * The score is the Performance page's (services/performance.ts), so every number matches it:
 *   assigned   = tasks whose time is over: completed + exceptions + missed
 *   missed     = marked Missed, or still open after its window closed
 *   completion = (completed + exceptions) ÷ assigned, as a whole percentage
 *   score      = completion − 100: 0 is every task done, −100 is none done
 * A Pouch or Lamination round over all its machines is one task (services/rounds.ts).
 * Each assigned task is worth 100 ÷ assigned points: a missed task deducts that, a completed or
 * exception task keeps it. Tasks still inside their window are pending and not counted yet; tasks
 * excused by an approved machine breakdown, Late Entry or Early Exit are never counted.
 */

/** A check submitted at least this long after its scheduled time is shown as late (as in the Missed Tasks Report). */
const LATE_AFTER_MS = 60_000

export type TaskOutcome = 'COMPLETED' | 'EXCEPTION' | 'MISSED'

export interface ScoreTask {
  id: string
  code: string
  task: string
  machine: string | null
  shift: string | null
  jobNo: string | null
  scheduledAt: Date
  /** End of the window to submit it: a missed task was not submitted by then. */
  dueBy: Date | null
  submittedAt: Date | null
  outcome: TaskOutcome
  /** Completed or exception tasks submitted a minute or more after their time; null otherwise. */
  lateMinutes: number | null
  /** Its effect on the score: +points kept (done) or −points deducted (missed), 2 decimals. */
  points: number
}

export interface WorkerScore {
  workerId: string
  name: string
  employeeId: string
  /** The worker's department (for grouping only); null when none is set. */
  department: string | null
  assigned: number
  completed: number
  exceptions: number
  missed: number
  /** Still inside their window: not counted yet. */
  pending: number
  /** Whole %. */
  completionRate: number
  /** Points one task is worth: 100 ÷ assigned (2 decimals; 0 without assigned tasks). */
  pointsPerTask: number
  /** Points lost to missed tasks: missed × points per task (2 decimals). */
  deduction: number
  /** The final score, as on the Performance page. */
  score: number
  /** Approved leave in the period ("Leave", "Half-day leave", "Leave, 2 days"); null when none. */
  leave: string | null
  /** Only with details: missed tasks, then completed and exception tasks, each in time order. */
  missedTasks?: ScoreTask[]
  completedTasks?: ScoreTask[]
}

export interface ScoreReport {
  /** Inclusive dates, YYYY-MM-DD (plant time). */
  from: string
  to: string
  /** The worker the report was filtered to, when exactly one; null otherwise. */
  worker: { id: string; name: string; employeeId: string } | null
  /** The workers it was filtered to (one or several); null for all workers. */
  pickedWorkers: { id: string; name: string; employeeId: string }[] | null
  /** The departments it was filtered to (names); null for every department. */
  departments: string[] | null
  totals: { workers: number; assigned: number; completed: number; exceptions: number; missed: number; pending: number; completionRate: number; score: number }
  /** Lowest score first. */
  workers: WorkerScore[]
}

const round2 = (n: number) => Math.round(n * 100) / 100

export async function scoreReport(
  from: Date,
  to: Date,
  /** scopeWorkerIds: a Manager's workers (null: everyone), for the workers on leave without tasks. */
  opts: { where?: SQL; workerIds?: string[]; departmentIds?: string[]; details?: boolean; scopeWorkerIds?: string[] | null } = {}
): Promise<ScoreReport> {
  const conditions: SQL[] = [
    // A night shift counts whole in the day it started.
    inCheckDays(from, to),
    isNotNull(qualityChecks.workerId),
    sql`${qualityChecks.status} <> 'EXCUSED'`
  ]
  if (opts.where) conditions.push(opts.where)
  if (opts.workerIds?.length) conditions.push(inArray(qualityChecks.workerId, opts.workerIds))
  // Test accounts and deactivated accounts are left out unless asked for by name.
  else conditions.push(notTestAccount(qualityChecks.workerId), eq(users.isActive, true))
  // The worker's own department (as the report groups them); "none" = workers without one.
  const deptIds = (opts.departmentIds ?? []).filter((d) => d !== 'none')
  if (opts.departmentIds?.length) {
    const noDept = opts.departmentIds.includes('none')
    conditions.push(or(...(deptIds.length ? [inArray(users.departmentId, deptIds)] : []), ...(noDept ? [isNull(users.departmentId)] : []))!)
  }

  const rows = await db
    .select({
      id: qualityChecks.id,
      workerId: qualityChecks.workerId,
      name: users.name,
      employeeId: users.employeeId,
      department: departments.name,
      code: qualityChecks.code,
      task: activities.name,
      machineName: machines.name,
      machineCode: machines.code,
      shift: shifts.name,
      jobNo: sql<string | null>`coalesce(nullif(trim(${qualityChecks.jobNo}), ''), ${jobs.jobNo})`,
      status: qualityChecks.status,
      scheduledAt: qualityChecks.scheduledAt,
      windowEndsAt: qualityChecks.windowEndsAt,
      roundKey: qualityChecks.roundKey,
      submittedAt: qualityChecks.submittedAt
    })
    .from(qualityChecks)
    .innerJoin(users, eq(users.id, qualityChecks.workerId))
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .innerJoin(activities, eq(activities.id, qualityChecks.activityId))
    .leftJoin(machines, eq(machines.id, qualityChecks.machineId))
    .leftJoin(shifts, eq(shifts.id, qualityChecks.shiftId))
    .leftJoin(jobs, eq(jobs.id, qualityChecks.jobId))
    .where(and(...conditions))
    .orderBy(asc(qualityChecks.scheduledAt), asc(qualityChecks.code))

  type Acc = WorkerScore & { tasks: (Omit<ScoreTask, 'points'>)[] }
  const byWorker = new Map<string, Acc>()
  for (const { checks, state, round } of groupTasks(rows)) {
    // A round points at the machine missed, or at its first check.
    const r = (state === 'MISSED' && checks.find((c) => c.status !== 'COMPLETED' && c.status !== 'EXCEPTION')) || checks[0]
    let w = byWorker.get(r.workerId!)
    if (!w) {
      w = { workerId: r.workerId!, name: r.name, employeeId: r.employeeId, department: r.department ?? null, assigned: 0, completed: 0, exceptions: 0, missed: 0, pending: 0, completionRate: 100, pointsPerTask: 0, deduction: 0, score: 0, leave: null, tasks: [] }
      byWorker.set(r.workerId!, w)
    }
    if (state === 'OPEN') {
      w.pending++
      continue
    }
    w.assigned++
    const outcome: TaskOutcome = state === 'COMPLETED' || state === 'EXCEPTION' ? state : 'MISSED'
    if (outcome === 'COMPLETED') w.completed++
    else if (outcome === 'EXCEPTION') w.exceptions++
    else w.missed++
    // A round takes its whole window (machine after machine), so it is never late inside it.
    const late = !round && outcome !== 'MISSED' && r.submittedAt && r.submittedAt.getTime() - r.scheduledAt.getTime() >= LATE_AFTER_MS
    w.tasks.push({
      id: r.id,
      code: r.code,
      task: round ? `${round.name} round` : r.task,
      machine: round ? roundMachines(round) : r.machineName ? `${r.machineName}${r.machineCode ? ` (${r.machineCode})` : ''}` : null,
      shift: r.shift,
      jobNo: round ? [...new Set(checks.map((c) => c.jobNo).filter(Boolean))].join(', ') || null : r.jobNo,
      scheduledAt: r.scheduledAt,
      dueBy: r.windowEndsAt,
      submittedAt: outcome === 'MISSED' ? null : round ? new Date(Math.max(...checks.map((c) => +(c.submittedAt ?? 0)))) : r.submittedAt,
      outcome,
      lateMinutes: late ? Math.round((r.submittedAt!.getTime() - r.scheduledAt.getTime()) / 60_000) : null
    })
  }

  // Approved leave: marked on the workers listed, and active workers on leave without any task in
  // the period are listed too (with zeros), so the report says "Leave" rather than leaving them out.
  const leaveFor = opts.workerIds?.length ? opts.workerIds : (opts.scopeWorkerIds ?? null)
  const leave = await approvedLeaveIn(dateKey(from), dateKey(addDays(to, -1)), leaveFor)
  const missing = [...leave.keys()].filter((id) => !byWorker.has(id))
  if (missing.length) {
    const people = await db
      .select({ id: users.id, name: users.name, employeeId: users.employeeId, department: departments.name, departmentId: users.departmentId })
      .from(users)
      .leftJoin(departments, eq(departments.id, users.departmentId))
      .where(and(inArray(users.id, missing), eq(users.role, 'WORKER'), eq(users.isActive, true), eq(users.isTestAccount, false)))
    for (const p of people) {
      if (opts.departmentIds?.length && !(p.departmentId ? deptIds.includes(p.departmentId) : opts.departmentIds.includes('none'))) continue
      byWorker.set(p.id, { workerId: p.id, name: p.name, employeeId: p.employeeId, department: p.department ?? null, assigned: 0, completed: 0, exceptions: 0, missed: 0, pending: 0, completionRate: 100, pointsPerTask: 0, deduction: 0, score: 0, leave: null, tasks: [] })
    }
  }
  for (const [id, mark] of leave) {
    const w = byWorker.get(id)
    if (w) w.leave = mark.label
  }

  const workers: WorkerScore[] = [...byWorker.values()].map(({ tasks, ...w }) => {
    const done = w.completed + w.exceptions
    const pointsPerTask = w.assigned ? round2(100 / w.assigned) : 0
    const out: WorkerScore = {
      ...w,
      completionRate: rate(done, w.assigned),
      pointsPerTask,
      deduction: w.assigned ? round2((w.missed * 100) / w.assigned) : 0,
      score: scoreOf(done, w.assigned)
    }
    if (opts.details) {
      const withPoints = tasks.map((t) => ({ ...t, points: t.outcome === 'MISSED' ? -pointsPerTask : pointsPerTask }))
      out.missedTasks = withPoints.filter((t) => t.outcome === 'MISSED')
      out.completedTasks = withPoints.filter((t) => t.outcome !== 'MISSED')
    }
    return out
  })
  workers.sort((a, b) => a.score - b.score || b.missed - a.missed || a.name.localeCompare(b.name))

  const sum = (k: 'assigned' | 'completed' | 'exceptions' | 'missed' | 'pending') => workers.reduce((n, w) => n + w[k], 0)
  const assigned = sum('assigned')
  const done = sum('completed') + sum('exceptions')
  const pickedWorkers = opts.workerIds?.length
    ? (await db.select({ id: users.id, name: users.name, employeeId: users.employeeId }).from(users).where(inArray(users.id, opts.workerIds))).sort((a, b) => a.name.localeCompare(b.name))
    : null
  const worker = pickedWorkers?.length === 1 ? pickedWorkers[0] : null
  let departmentNames: string[] | null = null
  if (opts.departmentIds?.length) {
    const rows = deptIds.length ? await db.select({ name: departments.name }).from(departments).where(inArray(departments.id, deptIds)) : []
    departmentNames = [...rows.map((r) => r.name).sort((a, b) => a.localeCompare(b)), ...(opts.departmentIds.includes('none') ? ['No department'] : [])]
  }
  return {
    from: dateKey(from),
    to: dateKey(addDays(to, -1)),
    worker,
    pickedWorkers,
    departments: departmentNames,
    totals: {
      workers: workers.length,
      assigned,
      completed: sum('completed'),
      exceptions: sum('exceptions'),
      missed: sum('missed'),
      pending: sum('pending'),
      completionRate: rate(done, assigned),
      score: scoreOf(done, assigned)
    },
    workers
  }
}

// ---------------------------------------------------------------------------- PDF

/** YYYY-MM-DD as DD/MM/YYYY, as on the screen. */
const dmy = (key: string) => key.split('-').reverse().join('/')



/** The report's own colours, as on the Score Summary screen (title band and score bars). */
const BAND_BG = '#E8F4FB'
const BAND_LINE = '#9CD2EA'
const BAR_COLORS = ['#D52A6C', '#0E7BAB', '#9333EA', '#B92F06', '#047857', '#6D28D9', '#DB3E0B', '#0F766E', '#BE185D', '#1D4ED8']

/** Best score first, then most tasks done, then name: the screen's order. */
const bestFirst = (a: WorkerScore, b: WorkerScore) => b.score - a.score || b.completed + b.exceptions - (a.completed + a.exceptions) || a.name.localeCompare(b.name)

/** Workers by department (A–Z, "No department" last), best first inside each. */
function byDepartment(workers: WorkerScore[]): [string, WorkerScore[]][] {
  const groups = new Map<string, WorkerScore[]>()
  for (const w of [...workers].sort(bestFirst)) {
    const d = w.department ?? 'No department'
    groups.set(d, [...(groups.get(d) ?? []), w])
  }
  return [...groups.entries()].sort(([a], [b]) => (a === 'No department' ? 1 : b === 'No department' ? -1 : a.localeCompare(b)))
}

/** A light-blue band across the page, like the screen's title and department headers. */
function band(left: string, right: string | null, size: number, margin: [number, number, number, number]): Content {
  return {
    table: {
      widths: ['*', 'auto'],
      body: [[
        { text: left, bold: true, fontSize: size, color: C.ink },
        { text: right ?? '', fontSize: size - 1.5, color: C.muted, alignment: 'right', margin: [0, (size - (size - 1.5)) / 2, 0, 0] }
      ]]
    },
    layout: {
      hLineWidth: () => 0.8,
      vLineWidth: (i: number) => (i === 0 || i === 2 ? 0.8 : 0),
      hLineColor: () => BAND_LINE,
      vLineColor: () => BAND_LINE,
      fillColor: () => BAND_BG,
      paddingLeft: () => 9,
      paddingRight: () => 9,
      paddingTop: () => 6,
      paddingBottom: () => 6
    },
    margin
  } as Content
}

/** The four summary cards of the screen: total workers, average score, tasks done, best performer. */
function summaryCards(report: ScoreReport): Content {
  // Workers on leave without tasks have no score: not in the average or the best performer.
  const ranked = report.workers.filter((w) => !onLeaveOnly(w)).sort(bestFirst)
  const best = ranked[0]
  const average = ranked.length ? round2(ranked.reduce((s, w) => s + w.score, 0) / ranked.length) : 0
  const t = report.totals
  const card = (label: string, value: string, meta: string | null, highlight = false): TableCell => ({
    stack: [
      { text: label.toUpperCase(), fontSize: 7, bold: true, color: highlight ? C.warn : C.muted, characterSpacing: 0.4, alignment: 'center' },
      { text: value, fontSize: value.length > 16 ? 11 : 15, bold: true, color: highlight ? C.warn : C.ink, alignment: 'center', margin: [0, 4, 0, 0] },
      ...(meta ? [{ text: meta, fontSize: 7.5, color: C.muted, alignment: 'center', margin: [0, 3, 0, 0] }] : [])
    ],
    fillColor: highlight ? C.warnBg : C.band
  }) as unknown as TableCell
  return {
    table: {
      widths: ['*', '*', '*', '*'],
      body: [[
        card('Total workers', String(t.workers), null),
        card('Average score', average.toFixed(2), 'mean of worker scores'),
        card('Tasks done', String(t.completed + t.exceptions), `of ${t.assigned} assigned · ${t.missed} missed`),
        card('Best performer', best?.name ?? '—', best ? `${best.employeeId} · Score: ${best.score}` : null, true)
      ]]
    },
    layout: {
      hLineWidth: () => 0.8,
      vLineWidth: () => 0.8,
      hLineColor: () => C.hair,
      vLineColor: () => C.hair,
      paddingLeft: () => 6,
      paddingRight: () => 6,
      paddingTop: () => 9,
      paddingBottom: () => 9
    }
  } as Content
}

/** Width of the bar area beside the names, in points (A4 content width minus the name column). */
const BAR_AREA = 372
const NAME_COL = 104

/** The centred title pill at the top, as in the reference report. */
function titlePill(text: string): Content {
  return {
    table: { widths: ['*'], body: [[{ text: text.toUpperCase(), bold: true, fontSize: 10.5, color: '#1E3A5F', alignment: 'center', characterSpacing: 0.6 }]] },
    layout: {
      hLineWidth: () => 0.8,
      vLineWidth: () => 0.8,
      hLineColor: () => BAND_LINE,
      vLineColor: () => BAND_LINE,
      fillColor: () => BAND_BG,
      paddingTop: () => 7,
      paddingBottom: () => 7
    },
    margin: [62, 14, 62, 12]
  } as Content
}

/**
 * One worker's bar, centred: longer for a better completion (half the area at 0%, all of it at
 * 100%), with the score and the tasks written on it.
 */
function centredBar(w: WorkerScore, color: string): TableCell {
  const width = Math.round(BAR_AREA * (0.5 + (0.5 * w.completionRate) / 100))
  const x = Math.round((BAR_AREA - width) / 2)
  return {
    stack: [
      { canvas: [{ type: 'rect', x, y: 0, w: width, h: 17, r: 3, color }] },
      {
        text: `SCORE: ${w.score}   ·   DONE: ${w.completed + w.exceptions}/${w.assigned}   ·   MISSED: ${w.missed}`,
        bold: true,
        fontSize: 7,
        color: '#FFFFFF',
        alignment: 'center',
        characterSpacing: 0.2,
        margin: [0, -12.6, 0, 0]
      }
    ]
  } as unknown as TableCell
}

/** On leave and given no tasks in the period: shown as "Leave", not as a score. */
export const onLeaveOnly = (w: WorkerScore) => !!w.leave && !w.assigned && !w.pending

/** The bar of a worker on leave without tasks: a pale band with the leave written on it. */
function leaveBar(label: string): TableCell {
  const width = Math.round(BAR_AREA / 2)
  const x = Math.round((BAR_AREA - width) / 2)
  return {
    stack: [
      { canvas: [{ type: 'rect', x, y: 0, w: width, h: 17, r: 3, color: '#FEF3C7' }] },
      { text: label.toUpperCase(), bold: true, fontSize: 7, color: '#92400E', alignment: 'center', characterSpacing: 0.2, margin: [0, -12.6, 0, 0] }
    ]
  } as unknown as TableCell
}

/**
 * One department as in the reference report: a card with a centred blue header
 * ("PRINTING — WORKER SCORE | dates"), then each worker's name on the left and a centred bar, best first.
 */
function departmentSection(name: string, workers: WorkerScore[], period: string, colorStart: number): Content[] {
  const rows: TableCell[][] = workers.map((w, i) => [
    {
      stack: [
        { text: w.name.toUpperCase(), bold: true, fontSize: 8, color: C.ink, alignment: 'right' },
        { text: w.employeeId, fontSize: 6.5, color: C.muted, alignment: 'right', margin: [0, 1, 0, 0] },
        ...(w.leave ? [{ text: w.leave.toUpperCase(), bold: true, fontSize: 6.5, color: '#92400E', alignment: 'right', margin: [0, 1, 0, 0] }] : [])
      ]
    } as unknown as TableCell,
    onLeaveOnly(w) ? leaveBar(w.leave!) : centredBar(w, BAR_COLORS[(colorStart + i) % BAR_COLORS.length])
  ])
  return [
    {
      table: {
        widths: ['*'],
        dontBreakRows: true,
        headerRows: 1,
        body: [
          [{ text: `${name.toUpperCase()} — WORKER SCORE | ${period}`, bold: true, fontSize: 9.5, color: '#1E3A5F', alignment: 'center', characterSpacing: 0.5, fillColor: BAND_BG, margin: [0, 3, 0, 3] }],
          [
            {
              table: { widths: [NAME_COL, BAR_AREA], body: rows, dontBreakRows: true },
              layout: { hLineWidth: () => 0, vLineWidth: () => 0, paddingTop: () => 3, paddingBottom: () => 3, paddingLeft: () => 0, paddingRight: () => 8 },
              margin: [0, 6, 0, 6]
            }
          ]
        ]
      },
      layout: {
        hLineWidth: (i: number) => (i === 1 ? 0.6 : 0.8),
        vLineWidth: () => 0.8,
        hLineColor: () => BAND_LINE,
        vLineColor: () => BAND_LINE,
        paddingLeft: () => 8,
        paddingRight: () => 8,
        paddingTop: () => 4,
        paddingBottom: () => 4
      },
      margin: [0, 12, 0, 0]
    } as Content
  ]
}

/** The report as an A4 PDF: only the Score Summary (title, the four summary cards and each department's worker score bars). */
export async function renderScoreReportPdf(report: ScoreReport, generatedBy: string): Promise<Buffer> {
  const { company, plant } = await getCompanyPlantName()
  const period = report.from === report.to ? formatDateKey(report.from) : `${formatDateKey(report.from)} – ${formatDateKey(report.to)}`
  const scope = [
    report.worker ? `${report.worker.name} (${report.worker.employeeId})` : report.pickedWorkers?.length ? `${report.pickedWorkers.length} workers` : 'All workers', report.departments ? report.departments.join(', ') : null].filter(Boolean).join(' · ')
  const logo = logoDataUri()

  const content: Content[] = [
    {
      columns: [
        ...(logo ? [{ image: logo, fit: [44, 44] as [number, number], width: 52 }] : []),
        {
          stack: [
            { text: 'WORKER SCORE REPORT', fontSize: 17, bold: true, color: C.ink, characterSpacing: 0.4 },
            { text: `${company} · ${plant}`, fontSize: 9.5, color: C.muted, margin: [0, 2, 0, 0] }
          ]
        },
        {
          width: 'auto',
          stack: [
            { text: period, fontSize: 10, bold: true, alignment: 'right' },
            { text: scope, fontSize: 9, alignment: 'right', margin: [0, 2, 0, 0] },
            { text: `Generated ${formatLocalDate(new Date())}, ${formatLocalTime(new Date())} by ${generatedBy}`, fontSize: 7.5, color: C.muted, alignment: 'right', margin: [0, 2, 0, 0] }
          ]
        }
      ],
      columnGap: 10
    },
    { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1.5, lineColor: C.brand }], margin: [0, 10, 0, 0] },
    // Laid out like the reference report: title pill, four summary cards, one card per department.
    titlePill(`Worker Score Report — ${dmy(report.from)} to ${dmy(report.to)}${report.worker ? ` · ${scope}` : ''}`),
    summaryCards(report)
  ]
  const groups = byDepartment(report.workers)
  if (!groups.length) content.push({ text: 'No assigned tasks in this period.', color: C.muted, fontSize: 9, margin: [0, 6, 0, 0] })
  let colorStart = 0
  for (const [name, workers] of groups) {
    content.push(...departmentSection(name, workers, `${dmy(report.from)} – ${dmy(report.to)}`, colorStart))
    colorStart += workers.length
  }

  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [40, 44, 40, 48],
    defaultStyle: { font: 'Helvetica', fontSize: 9, color: C.ink },
    info: { title: `Worker Score Report ${period}` },
    footer: (page, pages) => ({
      columns: [
        { text: `${company} · Worker Score Report · ${period} · ${scope}`, fontSize: 7, color: C.muted },
        { text: `Page ${page} of ${pages}`, fontSize: 7, color: C.muted, alignment: 'right', width: 'auto' }
      ],
      margin: [40, 18, 40, 0]
    }),
    content
  }
  return (await pdfmake.createPdf(doc).getBuffer()) as unknown as Buffer
}
