// ─────────────────────────────────────────────────────────────────────────────
// loan-check.ts — the READ-ONLY loan advisor (session 375, 2026-12-04).
//
// For one month: every loan payment in Xero, compared with what the LENDER says
// that payment was made of. Each payment gets one of three verdicts:
//
//   ok    Xero's principal / interest agree with the lender (within 5¢), once
//         every later journal that corrects this payment is counted.
//   fix   they disagree; the row carries the exact entry to make by hand.
//   wait  nothing the lender issued speaks for this payment, so no verdict.
//
// Pure: no Supabase, no Xero, no network, no clock. The function that calls it
// (loan-check/index.ts) gathers the inputs; tests/loan-check.test.mts replays
// real months through it.
//
// THE RULES IT EXISTS TO KEEP (PROJECT-NOTES-BOOKKEEPING.md):
//   * No document, no verdict (s245, s262). A lender figure is a lender
//     statement's own "applied to" line, or a row of the lender's own
//     amortization schedule (isContractualSchedule). A schedule WE derived from
//     statements is our arithmetic and is never evidence here.
//   * A transaction is never the whole answer (s232). Journals dated after the
//     payment that move exactly the needed amount count as its correction;
//     two that each do it are reported as corrected twice.
//   * A typed number is never evidence (s230): scheduled_monthly_payment and
//     interest_rate are not read.
//   * It never writes. It has no Xero access of its own.
// ─────────────────────────────────────────────────────────────────────────────

import { isContractualSchedule } from './schedule-provenance.ts'

export type Line = { account: string | null; amount: number; description?: string | null }
export type Txn = { id: string; date: string; contact?: string | null; total: number; type?: string; status?: string; lines: Line[] }
export type Journal = { id: string; date: string; status?: string; narration?: string | null; lines: Line[] }
export type Loan = { id: string; name: string; code: string; lender?: string | null; ingestion_method?: string | null; chosen_schedule_id?: string | null }
export type Statement = {
  loan_id: string; statement_date: string
  applied_principal: number | null; applied_interest: number | null
  applied_payment_date: string | null; applied_period: string | null
}
export type ScheduleRow = { date: string; principal: number | null; interest: number | null; payment: number | null }
export type Schedule = { id: string; loan_id: string; source?: string | null; amort_type?: string | null; rows: ScheduleRow[] }

export type Verdict = 'ok' | 'fix' | 'wait'
export type CheckRow = {
  status: Verdict
  loan_id: string | null; loan: string; code: string | null
  date: string; paid: number | null; payments?: number
  txn_id: string | null
  xero: { principal: number; interest: number; other: Line[] } | null
  lender: { principal: number; interest: number } | null
  source: string
  problem: string
  action: string
}

const TOL = 0.05          // cents of rounding treated as agreement
const EXACT = 0.005       // amounts that must match to the cent
const STMT_DAYS = 5       // bank date vs the date the lender prints
const SCHED_DAYS = 7      // bank date vs the schedule row's date
const JOURNAL_DAYS = 75   // how far after a payment a correcting journal may sit
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const r2 = (n: number) => Math.round(n * 100) / 100
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const days = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000)
const addDays = (d: string, k: number) => new Date(Date.parse(d + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10)
export const money = (v: number) => (v < 0 ? '−' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const short = (d: string) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`
const monthName = (ym: string) => `${MONTH[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`
const sumOn = (lines: Line[], code: string) => r2(lines.filter(l => String(l.account) === code).reduce((s, l) => s + n(l.amount), 0))

type Evidence = { loan: Loan; date: string; principal: number; interest: number; kind: 'statement' | 'schedule'; dated: boolean; label: string; conflict?: string; totals?: number[] }

export type CheckInput = {
  month: string                 // 'YYYY-MM'
  today: string                 // 'YYYY-MM-DD' (Pacific), for "has this payment happened yet"
  interestAccount: string       // '800' on this book
  loans: Loan[]
  statements: Statement[]       // this loan's recent statements (any month: older ones only teach payment amounts)
  schedules: Schedule[]
  txns: Txn[]                   // Xero SPEND transactions dated in the month, with lines
  journals: Journal[]           // Xero manual journals from the month's start to JOURNAL_DAYS past its end
}

export function checkMonth(inp: CheckInput): { rows: CheckRow[]; counts: Record<Verdict, number> } {
  const { month, interestAccount: INT } = inp
  const start = month + '-01'
  const end = addDays(addDays(start, 32).slice(0, 7) + '-01', -1)
  const loanByCode = new Map(inp.loans.map(l => [String(l.code), l]))
  const loanById = new Map(inp.loans.map(l => [l.id, l]))
  const inMonth = (d: string) => d >= start && d <= end
  const txns = inp.txns.filter(t => inMonth(t.date) && (t.status ?? 'AUTHORISED') === 'AUTHORISED' && (t.type ?? 'SPEND') === 'SPEND')
  const journals = inp.journals.filter(j => (j.status ?? 'POSTED') === 'POSTED')

  // ── 1. What the lenders say happened this month ───────────────────────────
  const evidence: Evidence[] = []
  for (const s of inp.statements) {
    const loan = loanById.get(s.loan_id)
    if (!loan || s.applied_principal == null || s.applied_interest == null) continue
    const d = s.applied_payment_date
    const covers = d ? (d >= addDays(start, -STMT_DAYS) && d <= addDays(end, STMT_DAYS)) : s.applied_period === month
    if (!covers) continue
    evidence.push({ loan, date: d ?? start, dated: !!d, principal: r2(n(s.applied_principal)), interest: r2(n(s.applied_interest)), kind: 'statement', label: `Statement, ${short(s.statement_date)}` })
  }
  for (const loan of inp.loans) {
    let scheds = inp.schedules.filter(s => s.loan_id === loan.id && isContractualSchedule(s))
    if (loan.chosen_schedule_id) scheds = scheds.filter(s => s.id === loan.chosen_schedule_id)
    const byDate = new Map<string, ScheduleRow[]>()
    for (const s of scheds) for (const r of s.rows) {
      if (!inMonth(r.date) || r.principal == null || r.interest == null) continue
      const k = r.date; byDate.set(k, [...(byDate.get(k) ?? []), r])
    }
    for (const [d, rs] of byDate) {
      const distinct = new Map(rs.map(r => [`${r2(n(r.principal))}|${r2(n(r.interest))}`, r]))
      const r = rs[0]
      evidence.push({
        loan, date: d, dated: true, principal: r2(n(r.principal)), interest: r2(n(r.interest)), kind: 'schedule',
        label: 'Lender’s amortization schedule',
        conflict: distinct.size > 1 ? 'Two lender schedules disagree on this payment' : undefined,
        // Disagreeing schedules may not even agree on the AMOUNT; match on any of them.
        totals: [...distinct.values()].map(x => r2(n(x.principal) + n(x.interest))),
      })
    }
  }

  // ── 2. Match each lender figure to the Xero payment it describes ──────────
  const used = new Map<string, Loan>()            // txn id -> loan that claimed it
  const pairs: { ev: Evidence; t: Txn }[] = []
  const unmatched: Evidence[] = []
  const order = [...evidence].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'statement' ? -1 : 1))
  for (const ev of order) {
    const totals = ev.totals ?? [r2(ev.principal + ev.interest)]
    const fits = (t: Txn) => totals.some(total => Math.abs(n(t.total) - total) <= EXACT)
      && (ev.kind === 'statement' ? (ev.dated ? Math.abs(days(ev.date, t.date)) <= STMT_DAYS : true)
        : Math.abs(days(ev.date, t.date)) <= SCHED_DAYS)
    const pick = (pool: Txn[]) => pool
      .sort((a, b) => Number(b.lines.some(l => String(l.account) === ev.loan.code)) - Number(a.lines.some(l => String(l.account) === ev.loan.code))
        || Math.abs(days(ev.date, a.date)) - Math.abs(days(ev.date, b.date)))[0]
    const t = pick(txns.filter(t => fits(t) && !used.has(t.id)))
    if (t) { used.set(t.id, ev.loan); pairs.push({ ev, t }); continue }
    // Already claimed by this same loan's statement: the schedule says the same thing.
    if (ev.kind === 'schedule' && txns.some(t => fits(t) && used.get(t.id) === ev.loan)) continue
    unmatched.push(ev)
  }

  const rows: CheckRow[] = []
  const xeroOf = (t: Txn, loan: Loan) => {
    const principal = sumOn(t.lines, loan.code), interest = sumOn(t.lines, INT)
    const other = t.lines.filter(l => String(l.account) !== loan.code && String(l.account) !== INT && Math.abs(n(l.amount)) > EXACT)
    return { principal, interest, other }
  }

  // ── 3. Grade each matched payment ─────────────────────────────────────────
  for (const { ev, t } of pairs) {
    const loan = ev.loan
    const x = xeroOf(t, loan)
    const base = {
      loan_id: loan.id, loan: loan.name, code: loan.code, date: t.date, paid: r2(n(t.total)), txn_id: t.id,
      xero: x, lender: { principal: ev.principal, interest: ev.interest }, source: ev.label,
    }
    const editAction = `Edit the ${short(t.date)} payment: ${money(ev.principal)} to ${loan.code}, ${money(ev.interest)} to ${INT}.`
    if (ev.conflict) {
      rows.push({ ...base, status: 'wait', lender: null, problem: ev.conflict, action: 'Choose which schedule is current on the Loans page.' })
      continue
    }
    const agrees = (p: number, i: number, other: Line[]) => Math.abs(p - ev.principal) <= TOL && Math.abs(i - ev.interest) <= TOL && other.length === 0
    const cents = (p: number) => Math.round(Math.abs(p - ev.principal) * 100)

    if (agrees(x.principal, x.interest, x.other)) {
      const c = cents(x.principal)
      rows.push({ ...base, status: 'ok', problem: c ? `Matches, ${c}¢ rounding` : 'Matches', action: 'Nothing to do.' })
      continue
    }

    // A later journal that moves exactly the difference is this payment's correction.
    const window = journals.filter(j => j.date >= t.date && j.date <= addDays(t.date, JOURNAL_DAYS)
      && j.lines.some(l => String(l.account) === loan.code))
    const fixers = window.filter(j => {
      const p = r2(x.principal + sumOn(j.lines, loan.code)), i = r2(x.interest + sumOn(j.lines, INT))
      return Math.abs(p - ev.principal) <= TOL && Math.abs(i - ev.interest) <= TOL && x.other.length === 0
    })
    if (fixers.length === 1) {
      const j = fixers[0]
      const c = cents(r2(x.principal + sumOn(j.lines, loan.code)))
      rows.push({ ...base, status: 'ok', problem: `Fixed by the ${short(j.date)} journal${c ? `, ${c}¢ off` : ''}`, action: 'Nothing to do.' })
      continue
    }
    if (fixers.length > 1) {
      rows.push({ ...base, status: 'fix', problem: 'Corrected twice', action: `Journals on ${fixers.map(j => short(j.date)).join(' and ')} each fix this payment. Reverse all but one.` })
      continue
    }

    // Name what went wrong, most specific first.
    const wrongLoan = x.other.find(l => loanByCode.has(String(l.account)) && Math.abs(n(l.amount) - ev.principal) <= TOL)
    if (wrongLoan && Math.abs(x.interest - ev.interest) <= TOL) {
      const other = loanByCode.get(String(wrongLoan.account))!
      rows.push({ ...base, status: 'fix', problem: `Principal is on ${other.name}`, action: `Edit the ${short(t.date)} payment: move the ${money(ev.principal)} principal line from ${wrongLoan.account} to ${loan.code}.` })
      continue
    }
    let problem = 'Split doesn’t match the lender'
    if (Math.abs(x.interest) <= EXACT && Math.abs(x.principal - n(t.total)) <= EXACT) problem = 'Not split'
    else if (Math.abs(x.principal) <= EXACT && Math.abs(x.interest - n(t.total)) <= EXACT) problem = 'All coded to interest'
    else if (Math.abs(x.principal) <= EXACT && Math.abs(x.interest) <= EXACT) problem = 'Coded to another account'
    else {
      const sched = inp.schedules.filter(s => s.loan_id === loan.id && isContractualSchedule(s)).flatMap(s => s.rows)
      const hit = sched.find(r => r.principal != null && r.interest != null && r.date.slice(0, 7) !== t.date.slice(0, 7)
        && Math.abs(n(r.principal) - x.principal) <= EXACT && Math.abs(n(r.interest) - x.interest) <= EXACT)
      if (hit) problem = `Uses ${MONTH[Number(hit.date.slice(5, 7)) - 1]}${hit.date.slice(0, 4) !== t.date.slice(0, 4) ? ' ' + hit.date.slice(0, 4) : ''}’s split`
    }
    rows.push({ ...base, status: 'fix', problem, action: editAction })
  }

  // ── 4. Payments nobody has a lender figure for ───────────────────────────
  // A payment belongs to a loan when it touches the loan's account, or when its
  // amount equals a payment the lender has stated for that loan before (EIDL's
  // November payment was coded entirely to interest and never touched 299).
  const knownTotals = new Map<string, Set<string>>()
  const remember = (loanId: string, p: number, i: number) => {
    const k = r2(p + i).toFixed(2); knownTotals.set(loanId, (knownTotals.get(loanId) ?? new Set()).add(k))
  }
  for (const s of inp.statements) if (s.applied_principal != null && s.applied_interest != null) remember(s.loan_id, n(s.applied_principal), n(s.applied_interest))
  const automatic: Record<string, Txn[]> = {}
  for (const t of txns) {
    if (used.has(t.id)) continue
    let loan = t.lines.map(l => loanByCode.get(String(l.account))).find(Boolean) as Loan | undefined
    if (!loan) loan = inp.loans.find(l => knownTotals.get(l.id)?.has(r2(n(t.total)).toFixed(2)))
    if (!loan) continue
    // Fixed-fee financing (Stripe Capital): the fee was booked when the loan was
    // drawn, so a repayment is all principal by design and there is nothing to split.
    if (loan.ingestion_method === 'automatic' && t.lines.every(l => String(l.account) === loan!.code)) {
      (automatic[loan.id] ??= []).push(t); continue
    }
    rows.push({
      status: 'wait', loan_id: loan.id, loan: loan.name, code: loan.code, date: t.date, paid: r2(n(t.total)), txn_id: t.id,
      xero: xeroOf(t, loan), lender: null, source: 'No statement or schedule for this payment',
      problem: 'Can’t confirm yet',
      action: `Upload the ${loan.lender ?? loan.name} statement that shows the ${short(t.date)} payment.`,
    })
  }
  for (const [loanId, ts] of Object.entries(automatic)) {
    const loan = loanById.get(loanId)!
    const total = r2(ts.reduce((s, t) => s + n(t.total), 0))
    rows.push({
      status: 'ok', loan_id: loan.id, loan: loan.name, code: loan.code, date: ts.map(t => t.date).sort()[0], paid: total, payments: ts.length,
      txn_id: null, xero: { principal: total, interest: 0, other: [] }, lender: null,
      source: 'Fixed-fee loan: fee booked when drawn', problem: `${ts.length} repayments, all principal`, action: 'Nothing to do.',
    })
  }

  // ── 5. Payments the lender reports that Xero does not have ────────────────
  for (const ev of unmatched) {
    if (ev.date > inp.today) continue          // not due yet
    rows.push({
      status: 'wait', loan_id: ev.loan.id, loan: ev.loan.name, code: ev.loan.code, date: ev.dated ? ev.date : start,
      paid: r2(ev.principal + ev.interest), txn_id: null, xero: null,
      lender: ev.conflict ? null : { principal: ev.principal, interest: ev.interest }, source: ev.label,
      problem: 'Not found in Xero',
      action: `The lender shows a ${money(r2(ev.principal + ev.interest))} payment ${ev.dated ? 'on ' + short(ev.date) : 'in ' + monthName(month)}. Check the bank line is coded in Xero.`,
    })
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.loan.localeCompare(b.loan))
  const counts = { ok: 0, fix: 0, wait: 0 } as Record<Verdict, number>
  for (const r of rows) counts[r.status]++
  return { rows, counts }
}
