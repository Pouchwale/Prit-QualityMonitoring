/**
 * Requests the report service handles (src/microservices/report/main.ts): the ones that build a PDF
 * or an Excel file, or read one (holiday calendar import). Building them is CPU work that holds the
 * process's event loop: a month's Quality Monitoring PDF (hundreds of photos) took 111 s and kept the
 * API from answering anyone for up to 23 s. The API forwards exactly these; everything else stays.
 */
const REPORT_ROUTES: [method: string, path: RegExp][] = [
  ['GET', /^\/api\/reports\/quality-monitoring\.pdf$/],
  ['GET', /^\/api\/reports\/score-summary\.pdf$/],
  ['GET', /^\/api\/leave\/time-report\.pdf$/],
  ['GET', /^\/api\/performance\/weekly\.xlsx$/],
  ['GET', /^\/api\/reports\/sharing\/preview-pdf$/],
  ['POST', /^\/api\/reports\/sharing\/send-now$/],
  ['POST', /^\/api\/reports\/sharing\/daily-report\/resend$/],
  ['POST', /^\/api\/calendar-years\/[^/]+\/import$/]
]

export const isReportRoute = (method: string, path: string) => REPORT_ROUTES.some(([m, re]) => m === method && re.test(path))
