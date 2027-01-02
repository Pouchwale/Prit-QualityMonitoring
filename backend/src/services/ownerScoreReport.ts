import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import pdfmake from 'pdfmake'
import type { Content, TDocumentDefinitions, TableCell } from 'pdfmake/interfaces'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { departments, users } from '../db/schema'
import { badRequest } from '../lib/http'
import { addDays, dateKey, formatDateKey, formatLocalDate, formatLocalTime } from '../lib/time'
import './crystalReportPdf' // the PDF library's rule: no file or URL may be opened while drawing
import { scoreReport, type WorkerScore } from './scoreSummaryReport'

/**
 * Owner Report (Dashboard → Owner Report, Super Admin): every department's score on one page, then a
 * page per department with its managers, its score and its workers. Text only: no photos.
 *
 * A worker's score is the Worker Score Report's (services/scoreSummaryReport.ts). A department's is
 * the average of its workers' scores, as a manager's own score is (admin-web MyScoreCard.tsx): a
 * worker without a counted task in the dates is listed and left out of the average.
 */
export interface OwnerDepartment {
  /** "none": workers without a department. */
  id: string
  name: string
  managers: string[]
  workerIds: string[]
}

export interface OwnerWorker {
  name: string
  assigned: number
  completed: number
  exceptions: number
  missed: number
  /** Null without a counted task. */
  score: number | null
  leave: string | null
}

export interface OwnerReport {
  from: string
  to: string
  departments: { id: string; name: string; managers: string[]; score: number | null; workers: OwnerWorker[] }[]
}

/** The departments with active workers, and the active managers set to each. */
export async function ownerDepartments(): Promise<OwnerDepartment[]> {
  const people = await db
    .select({ id: users.id, name: users.name, role: users.role, departmentId: users.departmentId, department: departments.name, chosenWorkers: users.visibleWorkerIds })
    .from(users)
    .leftJoin(departments, eq(departments.id, users.departmentId))
    .where(and(eq(users.isActive, true), eq(users.isTestAccount, false)))
    .orderBy(asc(departments.name), asc(users.name))
  const byId = new Map<string, OwnerDepartment>()
  for (const p of people) {
    if (p.role !== 'WORKER') continue
    const id = p.departmentId ?? 'none'
    const d = byId.get(id) ?? { id, name: p.department ?? 'No department', managers: [], workerIds: [] }
    d.workerIds.push(p.id)
    byId.set(id, d)
  }
  for (const p of people) {
    // A manager limited to chosen workers does not run the whole department.
    if (p.role === 'MANAGER' && p.departmentId && !p.chosenWorkers) byId.get(p.departmentId)?.managers.push(p.name)
  }
  return [...byId.values()]
}

/** The average with at most two decimals, as on the manager's own card; null without a score. */
const average = (scores: (number | null)[]) => {
  const counted = scores.filter((s): s is number => s !== null)
  return counted.length ? Number((counted.reduce((a, s) => a + s, 0) / counted.length).toFixed(2)) : null
}

/** `to` is exclusive. `departmentId`: only that department. */
export async function ownerReport(from: Date, to: Date, departmentId?: string): Promise<OwnerReport> {
  const all = await ownerDepartments()
  const wanted = departmentId ? all.filter((d) => d.id === departmentId) : all
  if (!wanted.length) throw badRequest(departmentId ? 'This department has no workers' : 'There are no workers yet')
  const ids = wanted.flatMap((d) => d.workerIds)
  const scores = new Map((await scoreReport(from, to, { workerIds: ids })).workers.map((w) => [w.workerId, w]))
  const names = new Map((await db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]))
  return {
    from: dateKey(from),
    to: dateKey(addDays(to, -1)),
    departments: wanted.map((d) => {
      const workers = d.workerIds
        .map((id): OwnerWorker => {
          const w: WorkerScore | undefined = scores.get(id)
          return {
            name: names.get(id) ?? '',
            assigned: w?.assigned ?? 0,
            completed: w?.completed ?? 0,
            exceptions: w?.exceptions ?? 0,
            missed: w?.missed ?? 0,
            score: w?.assigned ? w.score : null,
            leave: w?.leave ?? null
          }
        })
        // Best score first; workers without a counted task last.
        .sort((a, b) => (b.score ?? -101) - (a.score ?? -101) || a.name.localeCompare(b.name))
      return { id: d.id, name: d.name, managers: d.managers, score: average(workers.map((w) => w.score)), workers }
    })
  }
}

// ---------------------------------------------------------------------------- PDF

// The brand fonts go in from memory: the library may open no file (crystalReportPdf.ts). Its types miss `virtualfs`.
const memory = (pdfmake as unknown as { virtualfs: { writeFileSync(name: string, data: Buffer): void } }).virtualfs
const asset = (file: string) => fs.readFileSync(fileURLToPath(new URL(`../../assets/${file}`, import.meta.url)))
for (const file of ['Mada-Black.ttf', 'Mulish-Medium.ttf', 'Mulish-ExtraBold.ttf']) memory.writeFileSync(file, asset(`fonts/${file}`))
pdfmake.addFonts({
  Mada: { normal: 'Mada-Black.ttf', bold: 'Mada-Black.ttf' },
  Mulish: { normal: 'Mulish-Medium.ttf', bold: 'Mulish-ExtraBold.ttf' }
})
const LOGO = `data:image/png;base64,${asset('gujarat-print-pack.png').toString('base64')}`

const INK = '#111111'
const MUTED = '#4A4A4A'
const BARS = ['#FE4587', '#149EDA', '#FF561D', '#F3E33F']
const MARGIN = 38
const WIDTH = 595.28 - 2 * MARGIN

/** The score bands of the Dashboard: nothing missed, down to −20%, below. */
const bandOf = (score: number | null) =>
  score === null ? { label: 'No tasks', color: MUTED } : score === 0 ? { label: 'On track', color: '#1B8A4B' } : score >= -20 ? { label: 'Watch', color: '#8A6D00' } : { label: 'Action needed', color: '#C81E1E' }
const percent = (score: number | null) => (score === null ? '–' : `${score}%`)
const periodOf = (r: OwnerReport) => (r.from === r.to ? formatDateKey(r.from) : `${formatDateKey(r.from)} – ${formatDateKey(r.to)}`)

/** Each page's top: the logo, the report's name and its dates, then the page's title. */
const pageTop = (title: string, period: string, newPage: boolean): Content[] => [
  {
    pageBreak: newPage ? 'before' : undefined,
    columns: [
      { image: LOGO, width: 170 },
      {
        stack: [
          { text: 'Quality Score Report', bold: true, fontSize: 14 },
          { text: period, fontSize: 13, color: MUTED }
        ],
        alignment: 'right'
      }
    ]
  },
  { canvas: [{ type: 'line', x1: 0, y1: 0, x2: WIDTH, y2: 0, lineWidth: 3, lineColor: INK }], margin: [0, 10, 0, 0] },
  { text: title.toUpperCase(), font: 'Mada', fontSize: 34, lineHeight: 0.9, margin: [0, 18, 0, 12] }
]

/** One department on the first page. */
const departmentCard = (d: OwnerReport['departments'][number], i: number): Content => {
  const band = bandOf(d.score)
  const h = 92
  return {
    unbreakable: true,
    margin: [0, 0, 0, 14],
    stack: [
      {
        canvas: [
          { type: 'rect', x: 0, y: 0, w: WIDTH, h, r: 12, color: BARS[i % BARS.length] },
          { type: 'rect', x: 16, y: 0, w: WIDTH - 16, h, r: 12, color: '#FFFFFF' },
          { type: 'rect', x: 16, y: 0, w: 30, h, color: '#FFFFFF' },
          { type: 'rect', x: 0, y: 0, w: WIDTH, h, r: 12, lineWidth: 2, lineColor: INK }
        ]
      },
      {
        margin: [32, -h + 16, 18, 0],
        columns: [
          {
            stack: [
              { text: d.name, bold: true, fontSize: 18 },
              { text: `Manager: ${d.managers.join(', ') || 'Not set'}`, fontSize: 11.5, color: MUTED },
              { text: `${d.workers.length} ${d.workers.length === 1 ? 'worker' : 'workers'}`, fontSize: 11.5, color: MUTED }
            ]
          },
          {
            width: 150,
            alignment: 'right',
            stack: [
              { text: percent(d.score), font: 'Mada', fontSize: 36, lineHeight: 0.85, color: band.color },
              { text: band.label, bold: true, fontSize: 12, color: band.color }
            ]
          }
        ]
      },
      { text: '', margin: [0, 0, 0, 10] }
    ]
  }
}

/** The department's managers and its score. */
const managerCard = (d: OwnerReport['departments'][number]): Content => {
  const names = d.managers.length ? d.managers : ['Not set']
  const h = Math.max(78, 44 + names.length * 19)
  return {
    stack: [
      { canvas: [{ type: 'rect', x: 0, y: 0, w: WIDTH, h, r: 12, lineWidth: 2, lineColor: INK, color: '#FAF1A6' }] },
      {
        margin: [18, -h + 12, 18, 0],
        columns: [
          { stack: [{ text: names.length > 1 ? 'Managers' : 'Manager', fontSize: 11.5, color: MUTED }, ...names.map((name) => ({ text: name, bold: true, fontSize: 15 }))] },
          {
            width: 190,
            alignment: 'right',
            stack: [
              { text: 'Team score', fontSize: 11.5, color: MUTED },
              { text: percent(d.score), font: 'Mada', fontSize: 40, lineHeight: 0.85, color: bandOf(d.score).color }
            ]
          }
        ]
      }
    ],
    // The text ends above the card's lower edge: this much is left under it.
    margin: [0, 0, 0, h - 12 - Math.max(15 + names.length * 19, 52)]
  }
}

const workerTable = (workers: OwnerWorker[]): Content => {
  const head = (text: string, i: number): TableCell => ({ text, bold: true, fontSize: 11.5, alignment: i ? 'right' : 'left' })
  return {
    margin: [0, 16, 0, 0],
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: ['*', 44, 44, 62, 50, 54],
      body: [
        ['Worker', 'Tasks', 'Done', 'Exception', 'Missed', 'Score'].map(head),
        ...workers.map((w): TableCell[] => [
          { text: [{ text: w.name, bold: true }, ...(w.leave ? [{ text: '   ' }, { text: ` ${w.leave} `, fontSize: 10.5, bold: true, background: '#F3E33F' }] : [])] },
          { text: String(w.assigned), alignment: 'right' },
          { text: String(w.completed), alignment: 'right' },
          { text: String(w.exceptions), alignment: 'right' },
          { text: String(w.missed), alignment: 'right', bold: w.missed > 0, color: w.missed ? '#C81E1E' : INK },
          { text: percent(w.score), alignment: 'right', bold: true, fontSize: 14, color: bandOf(w.score).color }
        ])
      ]
    },
    layout: {
      hLineWidth: (i) => (i === 0 ? 0 : i === 1 ? 2 : 0.8),
      vLineWidth: () => 0,
      hLineColor: (i) => (i === 1 ? INK : '#D0D0D0'),
      paddingLeft: () => 4,
      paddingRight: () => 4,
      paddingTop: () => 7,
      paddingBottom: () => 7
    }
  }
}

/** The report as an A4 PDF: all departments on the first page (left out for one department), then each one. */
export async function renderOwnerReportPdf(report: OwnerReport): Promise<Buffer> {
  const period = periodOf(report)
  const summary = report.departments.length > 1
  const made = new Date()
  const notes = '0% = all tasks done. -100% = no task done.\nDepartment score = average score of its workers.'
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [MARGIN, 34, MARGIN, 44],
    defaultStyle: { font: 'Mulish', fontSize: 12.5, color: INK },
    info: { title: `Owner Report ${period}` },
    footer: (page, pages) => ({
      margin: [MARGIN, 14, MARGIN, 0],
      fontSize: 9,
      color: MUTED,
      columns: [{ text: `Made on ${formatLocalDate(made)}, ${formatLocalTime(made)}` }, { text: `Page ${page} of ${pages}`, alignment: 'right' }]
    }),
    content: [
      ...(summary ? [...pageTop('All departments', period, false), ...report.departments.map(departmentCard), { text: notes, fontSize: 11.5, color: MUTED, lineHeight: 1.25, margin: [0, 6, 0, 0] } as Content] : []),
      ...report.departments.flatMap((d, i) => [...pageTop(d.name, period, summary || i > 0), managerCard(d), workerTable(d.workers)]),
      ...(summary ? [] : [{ text: notes, fontSize: 11.5, color: MUTED, lineHeight: 1.25, margin: [0, 16, 0, 0] } as Content])
    ]
  }
  return (await pdfmake.createPdf(doc).getBuffer()) as unknown as Buffer
}
