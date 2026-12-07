// tests/loan-check.test.mts — the read-only Loan check, replayed on a real month.
//
// Run:  node --experimental-strip-types tests/loan-check.test.mts
//
// Session 375. November 2026 was checked BY HAND on 2026-12-04 against the
// lenders' own statements: 7 payments wrong in Xero, 3 right, EIDL unknowable
// until December's statement. Every Xero figure below is copied from xero-read
// responses taken that morning, BEFORE David fixed them, and every lender figure
// from the nine November PDFs as the dashboard parsers read them. The test asserts
// the module reaches the same verdicts the manual check did — then replays Xero
// as it stood AFTER the fixes and asserts everything turns green.

import { checkMonth, type CheckInput, type Txn } from '../supabase/functions/_shared/loan-check.ts'

let pass = 0, fail = 0
const ok = (label: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log(`  ok  ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}

const L = (id: string, code: string, name: string, extra: any = {}) => ({ id, code, name, ...extra })
const loans = [
  L('pcv', '254', 'PCV Good and Green Loan'),
  L('sba1', '243', 'BayFirst SBA Loan', { lender: 'BayFirst' }),
  L('sba2', '251', 'BayFirst SBA 2', { lender: 'BayFirst' }),
  L('e4', '244', 'E-Transit Loan E4 -9744', { lender: 'Ford Pro' }),
  L('e6', '338', 'E-Transit Loan E6-7410', { lender: 'Ford Pro' }),
  L('e5', '332', 'E-Transit Loan E5-4751', { lender: 'Ford Pro' }),
  L('t4140', '242', 'E-Transit Loan - 4140', { lender: 'Ford Pro' }),
  L('fc', '253', 'Funding Circle Loan', { lender: 'iBusiness Funding' }),
  L('verdant', '394', 'Verdant Capital Loan'),
  L('eidl', '299', 'EIDL SBA Loan', { lender: 'SBA' }),
  L('dexter', '233', 'Dexter Loan 2', { chosen_schedule_id: 'dex-new' }),
  L('stripe', '304', 'Stripe Capital Loan', { ingestion_method: 'automatic' }),
]
const S = (loan_id: string, statement_date: string, p: number, i: number, apd: string | null, per: string | null = null) =>
  ({ loan_id, statement_date, applied_principal: p, applied_interest: i, applied_payment_date: apd, applied_period: per ?? (apd ? apd.slice(0, 7) : null) })
const statements = [
  S('pcv', '2026-11-01', 5402.49, 1735.61, '2026-11-01'),
  S('sba1', '2026-11-05', 1056.12, 1024.01, '2026-11-05'),
  S('sba2', '2026-11-02', 785.69, 1341.01, '2026-11-02'),
  S('e4', '2026-11-19', 1017.84, 126.71, '2026-11-09'),
  S('e6', '2026-11-19', 481.54, 161.96, '2026-11-09'),
  S('e5', '2026-11-22', 812.00, 234.95, '2026-11-12'),
  S('t4140', '2026-11-27', 1120.72, 59.60, '2026-11-17'),
  S('fc', '2026-12-03', 1088.62, 945.15, null, '2026-11'),
  S('eidl', '2026-11-25', 0, 4791.00, '2026-10-22'),      // reports OCTOBER's payment
]
const row = (date: string, principal: number, interest: number) => ({ date, principal, interest, payment: principal + interest })
const schedules = [
  { id: 'ver-a', loan_id: 'verdant', source: 'client_parsed_verified', amort_type: 'amortization_schedule',
    rows: [row('2026-05-10', 2649.03, 1894.29), row('2026-10-10', 2747.37, 1795.95), row('2026-11-10', 2767.47, 1775.85)] },
  { id: 'ver-b', loan_id: 'verdant', source: 'claude_assisted_parse', amort_type: 'amortization_schedule',
    rows: [row('2026-11-10', 2767.47, 1775.85)] },
  { id: 'pcv-a', loan_id: 'pcv', source: 'client_parsed_verified', amort_type: 'amortization_schedule',
    rows: [row('2026-10-01', 5380.07, 1758.03), row('2026-11-01', 5402.49, 1735.61)] },
  { id: 'dex-old', loan_id: 'dexter', source: 'claude_assisted_parse', amort_type: 'amortization_schedule', rows: [row('2026-11-30', 3421.16, 389.10)] },
  { id: 'dex-new', loan_id: 'dexter', source: 'claude_assisted_parse', amort_type: 'amortization_schedule', rows: [row('2026-11-30', 3318.19, 638.65)] },
  // Our own arithmetic. Must never be used as evidence: if it were, 4140 would be
  // graded against 1120.91/59.41 here instead of the statement.
  { id: 'der-4140', loan_id: 't4140', source: 'derived_from_statements', amort_type: 'derived_daily_actual_365', rows: [row('2026-11-17', 1180.32, 0)] },
]
const T = (id: string, date: string, contact: string, lines: [string, number][]): Txn =>
  ({ id, date, contact, type: 'SPEND', status: 'AUTHORISED', total: Math.round(lines.reduce((s, l) => s + l[1], 0) * 100) / 100, lines: lines.map(([account, amount]) => ({ account, amount })) })
const before: Txn[] = [
  T('pcv', '2026-11-02', 'Pacific Community Ventures', [['254', 5380.07], ['800', 1758.03]]),
  T('amex', '2026-11-02', 'amex', [['800', 949.94]]),
  T('sba2', '2026-11-03', 'First Home Bank', [['243', 785.69], ['800', 1341.01]]),
  T('sba1', '2026-11-06', 'First Home Bank', [['243', 2080.13]]),
  T('e4', '2026-11-09', 'Ford Credit', [['244', 1017.84], ['800', 126.71]]),
  T('e6', '2026-11-09', 'Ford', [['338', 481.54], ['800', 161.96]]),
  T('ver', '2026-11-10', 'Verdant Capital', [['394', 2649.03], ['800', 1894.29]]),
  T('e5', '2026-11-12', 'Ford', [['332', 1046.95]]),
  T('own', '2026-11-12', 'David Macquart-Moulin', [['310', 1000]]),
  T('t4140', '2026-11-17', 'Ford Credit', [['242', 1180.32]]),
  T('fc', '2026-11-18', 'iBusiness Funding', [['253', 2033.77]]),
  T('eidl', '2026-11-23', 'SBA EIDL', [['800', 4791]]),
  T('dex', '2026-11-30', 'Dexter Financial', [['233', 3318.19], ['800', 638.65]]),
]
const base: CheckInput = { month: '2026-11', today: '2026-12-04', interestAccount: '800', loans, statements, schedules, txns: before, journals: [] }
const byLoan = (r: any) => Object.fromEntries(r.rows.map((x: any) => [x.code, x]))

console.log('November 2026, Xero BEFORE the fixes')
const a = checkMonth(base); const A = byLoan(a)
ok('7 to fix, 3 correct, 1 waiting', a.counts.fix === 7 && a.counts.ok === 3 && a.counts.wait === 1, JSON.stringify(a.counts))
ok('PCV: uses October’s split', A['254']?.status === 'fix' && A['254'].problem === 'Uses October’s split', A['254']?.problem)
ok('PCV is graded on the STATEMENT, not the schedule', A['254']?.source.startsWith('Statement'))
ok('SBA 2: principal on the other BayFirst loan', A['251']?.status === 'fix' && A['251'].problem === 'Principal is on BayFirst SBA Loan', A['251']?.problem)
ok('SBA 2: fix says move 243 → 251', /from 243 to 251/.test(A['251']?.action))
ok('SBA 1: not split, exact entry', A['243']?.problem === 'Not split' && A['243'].action === 'Edit the Nov 6 payment: $1,056.12 to 243, $1,024.01 to 800.', A['243']?.action)
ok('Verdant: uses May’s split', A['394']?.problem === 'Uses May’s split', A['394']?.problem)
ok('E5 / 4140 / Funding Circle: not split', ['332', '242', '253'].every(c => A[c]?.problem === 'Not split'))
ok('4140 graded on the statement, not our derived schedule', A['242']?.lender?.principal === 1120.72)
ok('Funding Circle matched by stated PERIOD (statement prints no date)', A['253']?.lender?.interest === 945.15)
ok('E4 / E6 correct', A['244']?.status === 'ok' && A['338']?.status === 'ok')
ok('Dexter: chosen schedule decides, correct', A['233']?.status === 'ok')
ok('EIDL: waits — the 11/25 statement is October’s', A['299']?.status === 'wait' && A['299'].lender === null, JSON.stringify(A['299']))
ok('Amex interest and owner draw do not appear', !a.rows.some((r: any) => r.txn_id === 'amex' || r.txn_id === 'own'))

console.log('Same month, Xero AFTER the fixes')
const after = before.map(t => ({
  pcv: T('pcv', '2026-11-02', 'PCV', [['254', 5402.49], ['800', 1735.61]]),
  sba2: T('sba2', '2026-11-03', 'First Home Bank', [['251', 785.69], ['800', 1341.01]]),
  sba1: T('sba1', '2026-11-06', 'First Home Bank', [['243', 1056.12], ['800', 1024.01]]),
  ver: T('ver', '2026-11-10', 'Verdant Capital', [['394', 2767.47], ['800', 1775.85]]),
  e5: T('e5', '2026-11-12', 'Ford', [['332', 812.00], ['800', 234.95]]),
  t4140: T('t4140', '2026-11-17', 'Ford Credit', [['242', 1120.72], ['800', 59.60]]),
  fc: T('fc', '2026-11-18', 'iBusiness', [['253', 1088.62], ['800', 945.15]]),
} as Record<string, Txn>)[t.id] ?? t)
const b = checkMonth({ ...base, txns: after })
ok('all correct except EIDL', b.counts.ok === 10 && b.counts.fix === 0 && b.counts.wait === 1, JSON.stringify(b.counts))

console.log('A transaction is never the whole answer (Verdant, July/August 2026)')
const vJul: CheckInput = {
  ...base, month: '2026-07', today: '2026-12-04',
  schedules: [{ id: 'v', loan_id: 'verdant', source: 'client_parsed_verified', amort_type: 'amortization_schedule', rows: [row('2026-07-10', 2687.94, 1855.38)] }],
  statements: [], txns: [T('vj', '2026-07-10', 'Verdant Capital', [['394', 4543.32]])],
  journals: [{ id: 'j1', date: '2026-07-10', status: 'POSTED', lines: [{ account: '394', amount: -1855.38 }, { account: '800', amount: 1855.38 }] }],
}
const c = checkMonth(vJul)
ok('unsplit payment + correcting journal = correct', c.rows[0]?.status === 'ok' && /Fixed by the Jul 10 journal/.test(c.rows[0].problem), c.rows[0]?.problem)
const d = checkMonth({ ...vJul, journals: [...vJul.journals, { ...vJul.journals[0], id: 'j2', date: '2026-08-31' }] })
ok('two journals each fixing it = corrected twice', d.rows[0]?.status === 'fix' && d.rows[0].problem === 'Corrected twice', d.rows[0]?.problem)
const e = checkMonth({ ...vJul, journals: [{ ...vJul.journals[0], status: 'VOIDED' }] })
ok('a VOIDED journal fixes nothing', e.rows[0]?.status === 'fix' && e.rows[0].problem === 'Not split', e.rows[0]?.problem)
const f = checkMonth({ ...vJul, journals: [{ id: 'j3', date: '2026-08-31', status: 'POSTED', lines: [{ account: '394', amount: -1835.75 }, { account: '800', amount: 1835.75 }] }] })
ok('a journal for a different amount is not this payment’s fix', f.rows[0]?.status === 'fix', f.rows[0]?.problem)

console.log('No document, no verdict')
const g = checkMonth({ ...base, statements: [], schedules: [] })
ok('without lender figures nothing is graded fix', g.counts.fix === 0, JSON.stringify(g.counts))
ok('…every loan payment waits instead', g.rows.filter((r: any) => r.status === 'wait').length === 10, String(g.rows.length))
const h = checkMonth({ ...base, loans: loans.map(l => l.id === 'dexter' ? { ...l, chosen_schedule_id: null } : l) })
const H = byLoan(h)
ok('two lender schedules that disagree, none chosen = wait', H['233']?.status === 'wait' && /disagree/.test(H['233'].problem), H['233']?.problem)

const k = checkMonth({ ...base, statements: statements.filter(x => x.loan_id !== 't4140') })
ok('4140 with no statement waits — our derived schedule is not evidence', byLoan(k)['242']?.status === 'wait', byLoan(k)['242']?.status)

console.log('Month-end true-up journal (Dexter, October 2026 — real Xero figures read 2026-12-07)')
// Ramona books the bank line whole, then posts ONE month-end journal bringing 233 to
// a schedule balance. That journal ($552.40) is not the payment's split ($664.55), so
// the per-payment test alone calls it "Not split". The balance tells the real story:
// Xero's $79,274.35 is the OLD schedule's Oct 31 balance; the current one says $79,500.44.
const dex = { id: 'dexter', code: '233', name: 'Dexter Loan 2', chosen_schedule_id: 'dB' }
const dexIn: CheckInput = {
  month: '2026-10', today: '2026-12-07', interestAccount: '800', loans: [dex], statements: [],
  schedules: [
    { id: 'dB', loan_id: 'dexter', source: 'claude_assisted_parse', amort_type: 'amortization_schedule',
      rows: [{ date: '2026-10-31', principal: 3292.29, interest: 664.55, payment: 3956.84, balance: 79500.44 }] },
    { id: 'dA', loan_id: 'dexter', source: 'claude_assisted_parse', amort_type: 'amortization_schedule',
      rows: [{ date: '2026-10-31', principal: 3404.44, interest: 405.82, payment: 3810.26, balance: 79274.35 }] },
  ],
  txns: [T('dx', '2026-10-30', 'Dexter Financial', [['233', 3956.84]])],
  journals: [{ id: 'jd', date: '2026-10-31', status: 'POSTED', narration: 'Dexter Loan 2', lines: [{ account: '800', amount: 552.40 }, { account: '233', amount: -552.40 }] }],
  bookBalances: [{ loan_id: 'dexter', as_of: '2026-10-31', balance: 79274.35 }],
}
const dx = checkMonth(dexIn).rows[0]
ok('true-up to the WRONG schedule is still a fix', dx?.status === 'fix', dx?.status)
ok('…named as an older schedule', dx?.problem === 'Books follow an older schedule', dx?.problem)
ok('…fix is the month-end journal for the $226.09 gap', /debit 800 \$226\.09, credit 233 \$226\.09/.test(dx?.action) && /\$79,500\.44/.test(dx?.action), dx?.action)
ok('…"In Xero now" counts the journal', dx?.xero?.principal === 3404.44 && dx?.xero?.interest === 552.40, JSON.stringify(dx?.xero))
ok('…working shows bank line, journal and both balances', dx?.working?.length >= 3 && dx.working.some((w: string) => /^Journal Oct 31/.test(w)), JSON.stringify(dx?.working))
// Inverse: the same journal, but it brought 233 to the CURRENT schedule's balance.
const dy = checkMonth({ ...dexIn, bookBalances: [{ loan_id: 'dexter', as_of: '2026-10-31', balance: 79500.44 }] }).rows[0]
ok('true-up to the right balance = correct', dy?.status === 'ok' && /Balance matches the lender on Oct 31, after the Oct 31 journal/.test(dy.problem), dy?.problem)
// Discrimination: without the month-end balance the old per-payment verdict comes back.
const dz = checkMonth({ ...dexIn, bookBalances: [] }).rows[0]
ok('no balance on file = old per-payment verdict, not a guess', dz?.status === 'fix' && dz.problem !== 'Books follow an older schedule', dz?.problem)
// A next-month statement balance is not this month's balance.
const dn = checkMonth({ ...dexIn, schedules: [dexIn.schedules[0]], bookBalances: [{ loan_id: 'dexter', as_of: '2026-10-31', balance: 79500.44 }],
  loans: [{ ...dex, chosen_schedule_id: null }] }).rows[0]
ok('balance tie works with a single schedule too', dn?.status === 'ok', dn?.problem)
// Two journals that only TOGETHER give the lender's split.
const dj = checkMonth({ ...dexIn, bookBalances: [], journals: [
  { id: 'j1', date: '2026-10-31', status: 'POSTED', lines: [{ account: '800', amount: 600 }, { account: '233', amount: -600 }] },
  { id: 'j2', date: '2026-10-31', status: 'POSTED', lines: [{ account: '800', amount: 64.55 }, { account: '233', amount: -64.55 }] }] }).rows[0]
ok('two journals that together fix it = correct', dj?.status === 'ok' && /journals$/.test(dj.problem), dj?.problem)

console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
