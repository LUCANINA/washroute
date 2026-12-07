// loan-check — the read-only Loan check (session 375, 2026-12-04).
//
// POST { month: 'YYYY-MM' }  →  { counts, rows, checked_at, ... }
//
// One row per loan payment in Xero that month, graded against the lender's own
// figure: ok / fix (with the exact entry to make by hand) / wait (no document).
// The grading is _shared/loan-check.ts, which is pure and replayed by
// tests/loan-check.test.mts.
//
// READ-ONLY BY CONSTRUCTION. This function holds no Xero credentials and never
// calls Xero: it asks `xero-read` (GET-only, fixed endpoint table) over HTTP with
// the internal secret, and writes nothing to the database either. Nothing here
// can post a journal, which is the whole product promise.
//
// Callers: admin, manager, cpa (reading is advisory -- same set as xero-read).
// verify_jwt: TRUE (deploy with NO flag). Every caller is a signed-in dashboard user
// presenting their own JWT; the role check below is on top of the gateway, not instead.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkMonth, type Txn, type Journal } from "../_shared/loan-check.ts"

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json',
}
const INTEREST_ACCOUNT = '800'   // Interest Expense on this book; every split posts interest here
const JOURNAL_DAYS = 75          // keep in step with loan-check.ts

const admin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors })
const addDays = (d: string, k: number) => new Date(Date.parse(d + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10)
const pacificToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date())

async function callerRole(req: Request): Promise<string | null> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  if (!token) return null
  try {
    const anon = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!)
    const { data } = await anon.auth.getUser(token)
    if (!data?.user) return null
    const { data: prof } = await admin().from('profiles').select('role').eq('id', data.user.id).single()
    return prof?.role ?? null
  } catch (_) { return null }
}

// Every page of one xero-read list. `page` matters twice: it is how Xero pages, and
// a paged request is the one that returns LINE ITEMS on both BankTransactions and
// ManualJournals (measured 2026-12-04: 54 of 54 journals came back with lines).
async function readAll(secret: string, body: Record<string, unknown>): Promise<any[]> {
  const url = Deno.env.get('SUPABASE_URL') + '/functions/v1/xero-read'
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!
  const out: any[] = []
  for (let page = 1; page <= 20; page++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wr-internal': secret, apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      body: JSON.stringify({ ...body, page }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) throw new Error(`Xero read failed (${res.status}): ${data.error ?? 'no detail'}`)
    const rows = data.results ?? []
    out.push(...rows)
    if (rows.length < 100) return out
  }
  throw new Error('Xero returned more than 20 pages; refusing to grade a partial month.')
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)
  const role = await callerRole(req)
  if (!role || !['admin', 'manager', 'cpa'].includes(role)) {
    return json({ error: `Loan check needs an admin, manager or cpa account (role: ${role ?? 'none'}).` }, 403)
  }
  try {
    const b = await req.json().catch(() => ({}))
    const month = String(b.month ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return json({ error: 'month must be YYYY-MM' }, 400)
    const today = pacificToday()
    const start = month + '-01'
    const end = addDays(addDays(start, 32).slice(0, 7) + '-01', -1)
    if (start > today) return json({ error: 'That month has not started yet.' }, 400)

    const db = admin()
    const { data: loansRaw, error: le } = await db.from('loan_accounts')
      .select('id, lender, xero_account_code, xero_account_name, ingestion_method, chosen_schedule_id')
      .eq('status', 'active').not('xero_account_code', 'is', null)
    if (le) throw new Error(le.message)
    const loans = (loansRaw ?? []).map((l: any) => ({
      id: l.id, name: l.xero_account_name || l.lender, code: String(l.xero_account_code),
      lender: l.lender, ingestion_method: l.ingestion_method, chosen_schedule_id: l.chosen_schedule_id,
    }))
    const ids = loans.map(l => l.id)

    // Lender-stated splits: this month's, plus six months back so a payment coded
    // entirely away from its loan can still be recognised by its usual amount.
    const { data: stmts, error: se } = await db.from('loan_statements')
      .select('loan_account_id, statement_date, applied_to_principal, applied_to_interest, applied_payment_date, applied_period, principal_balance, source')
      .in('loan_account_id', ids).not('applied_to_principal', 'is', null).not('applied_to_interest', 'is', null)
      .gte('statement_date', addDays(start, -200)).lte('statement_date', addDays(end, 60))
    if (se) throw new Error(se.message)

    const { data: scheds, error: she } = await db.from('loan_amortization_schedules')
      .select('id, loan_account_id, source, amort_type').in('loan_account_id', ids)
    if (she) throw new Error(she.message)
    const schedIds = (scheds ?? []).map((s: any) => s.id)
    const rows: any[] = []
    // Batched: .in() with a long list fails opaquely (CLAUDE.md).
    for (let i = 0; i < schedIds.length; i += 100) {
      const { data, error } = await db.from('loan_amortization_rows')
        .select('schedule_id, row_date, principal, interest, payment, balance')
        .in('schedule_id', schedIds.slice(i, i + 100))
        .gte('row_date', addDays(start, -400)).lte('row_date', addDays(end, 400))
      if (error) throw new Error(error.message)
      rows.push(...(data ?? []))
    }
    const num = (v: unknown) => (v == null ? null : Number(v))
    const schedules = (scheds ?? []).map((s: any) => ({
      id: s.id, loan_id: s.loan_account_id, source: s.source, amort_type: s.amort_type,
      rows: rows.filter(r => r.schedule_id === s.id).map(r => ({ date: String(r.row_date), principal: num(r.principal), interest: num(r.interest), payment: num(r.payment), balance: num(r.balance) })),
    }))

    // Session 376: Xero's own month-end balance per loan, rebuilt nightly from bank
    // lines AND journals by reconciliation-run. Only for a finished month: a
    // mid-month figure is not the balance the CPA's month-end journal aims at.
    let bookBalances: { loan_id: string; as_of: string; balance: number; computed_at: string | null }[] = []
    if (end < today) {
      const { data: bb, error: be } = await db.from('loan_book_balances')
        .select('loan_account_id, as_of, balance, computed_at').in('loan_account_id', ids)
        .eq('as_of', end).eq('basis', 'xero_rebuild')
      if (be) throw new Error(be.message)
      bookBalances = (bb ?? []).map((r: any) => ({ loan_id: r.loan_account_id, as_of: String(r.as_of), balance: Number(r.balance), computed_at: r.computed_at }))
    }

    const { data: sec } = await db.from('wr_internal_auth').select('secret').maybeSingle()
    if (!sec?.secret) throw new Error('internal secret missing')
    const jEnd = [addDays(end, JOURNAL_DAYS), today].sort()[0]
    const [txns, journals] = await Promise.all([
      readAll(sec.secret, { mode: 'bank_transactions', where: `Date >= DateTime(${start.replace(/-0?/g, ',')}) AND Date <= DateTime(${end.replace(/-0?/g, ',')}) AND Type == "SPEND" AND Status == "AUTHORISED"` }),
      readAll(sec.secret, { mode: 'manual_journals', from: start, to: jEnd }),
    ])

    const result = checkMonth({
      month, today, interestAccount: INTEREST_ACCOUNT, loans,
      statements: (stmts ?? []).map((s: any) => ({
        loan_id: s.loan_account_id, statement_date: String(s.statement_date),
        applied_principal: num(s.applied_to_principal), applied_interest: num(s.applied_to_interest),
        applied_payment_date: s.applied_payment_date, applied_period: s.applied_period,
        principal_balance: num(s.principal_balance), source: s.source,
      })),
      schedules,
      txns: txns as Txn[],
      journals: journals as Journal[],
      bookBalances,
    })
    return json({ ok: true, month, checked_at: new Date().toISOString(), journals_through: jEnd, xero_payments_read: txns.length, balances_read_at: bookBalances.map(b => b.computed_at).filter(Boolean).sort()[0] ?? null, ...result })
  } catch (e) {
    return json({ error: String((e as any)?.message ?? e) }, 500)
  }
})
