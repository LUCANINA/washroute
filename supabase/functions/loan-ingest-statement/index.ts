import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { rederiveIfDerived, REAL_SOURCES } from "../_shared/derive-schedule.ts"
import { splitPairObjection, splitPairNote } from "../_shared/split-pair.ts"
import { effectiveCloseDate, isPeriodClosed, closedNote } from "../_shared/close-date.ts"
import { pairFeesToPayments, footingCheck, basisProvenBy } from '../_shared/statement-split-shape.ts'
import { resolvePeriodLabel } from '../_shared/period-label.ts'
import { canWriteBookkeeping } from '../_shared/bk-write-roles.ts'

// Ingests one pulled loan statement (Ford Pro CSV today; other lenders/methods later):
//   1. stores the raw CSV in the loan-statements bucket (permanent proof record)
//   2. upserts the loan_statements row
//   3. if there's a prior month's statement, computes principal/interest split
//      (principal = balance delta, interest = total_amount_due - principal)
//      and upserts a loan_splits row with status 'pending_review'
//   4. if an amortization schedule also exists for this loan, cross-checks the
//      computed split against the schedule's row for the same period -- on a
//      mismatch beyond tolerance, flags the split 'needs_attention' instead of
//      posting it as clean 'pending_review'
//
// Body: {
//   lender_account_number: string,       // e.g. '61564140' -- matched against loan_accounts
//   statement_date: 'YYYY-MM-DD',
//   principal_balance: number,
//   payoff_amount?: number,
//   payoff_good_thru?: 'YYYY-MM-DD',
//   total_amount_due?: number,
//   payment_due_date?: 'YYYY-MM-DD',
//   csv_filename: string,
//   csv_base64: string,                  // raw CSV file content, base64-encoded
//   pulled_by?: string,
//   transactions?: { payments: [{date, amount}], fees: [{date, amount}] },  // see v15
//   explicit_split?: { principal: number, interest: number },              // see v21
//   anchors_only?: boolean,              // see v22 -- statement row only, never a split
//   balance_basis?: 'principal_only',    // see v22 -- mark the anchor's basis explicitly
// }
//
// v22 (session 225, 2026-08-21): ANCHORS ONLY -- for full transaction-history
// documents (Ford Pro's FinSimple export is the live case: David's 4140 history,
// 45 payments back to Nov 2022). Each payment row becomes a loan_statements
// anchor so the Find-the-difference engine can walk the loan from day one, but
// NO loan_splits are created: a 45-payment backfill must not flood the approvals
// queue with periods the books already handled. balance_basis may be passed as
// 'principal_only' (whitelisted; anything else is ignored) because these
// documents label the column "Principal Balance" in so many words -- without it
// the row defaults to 'unknown' and the reconciliation walk can't use it.
//
// v21 (session 220 cont., 2026-08-18): EXPLICIT SPLIT -- a third split source,
// alongside statement_delta (diff two statements) and the transactions-based path
// (v15). Statement Ingestion Breadth's inventory pass found that BayFirst SBA,
// iBusiness Funding/FC Marketplace, and SBA EIDL statements all STATE their own
// principal/interest breakdown directly (BayFirst: "PRINCIPAL DUE" / "INTEREST DUE"
// plus a matching "Principal Payment Split Out" / "Interest Payment Split Out"
// transaction ledger; iBusiness: "Past Payment Summary -- Principal: $X / Interest:
// $Y"; SBA EIDL: "Applied to Principal" / "Applied to Interest"). Neither existing
// path fits: statement_delta requires diffing against a prior statement (unnecessary
// here -- the lender already did the math, and unhelpfully means the very FIRST
// statement uploaded for a loan can't get a split at all), and the transactions path
// is shaped for a line-of-credit's separate payment/fee rows, not a single stated
// split. New optional `explicit_split: {principal, interest}` carries the lender's
// own numbers verbatim -- this function's only job is the same amortization
// cross-check every other path already does, then upsert. Never re-derive or
// "correct" a lender-stated split; if it doesn't reconcile against the schedule,
// flag needs_attention and let a human resolve it, per this module's double-entry
// invariant (see PROJECT-NOTES-BOOKKEEPING.md).
//
// Deliberately additive: when explicit_split is absent (every existing caller --
// Ford Pro, Rapid Finance), behavior is byte-identical to v20. This path also does
// NOT require a prior statement to exist (unlike statement_delta below), so the
// first-ever statement uploaded for a portal_manual loan can still produce a split.
//
// If the statement also reports a total-due figure that includes something beyond
// principal+interest (e.g. BayFirst's "TOTAL CURRENT DUE" can in principle include
// escrow/late/other charges, all $0 in every sample seen so far), and it doesn't
// match principal+interest, this flags needs_attention rather than silently
// understating the total or violating the principal+interest=total invariant by
// forcing total_amount to the statement's figure.
//
// v5 (session 205 cont., 2026-08-05): CORS fix -- see loan-xero-post v8 for the full
// story (short version: this function is called directly from the browser but never
// handled the OPTIONS preflight, so every real browser call failed with "Failed to
// fetch" even though the function itself worked fine). Wrapped the untouched original
// handler so every response gets Access-Control-Allow-Origin merged on; no ingestion
// logic below changed.
//
// v15 (session 218 cont., 2026-08-17): TRANSACTION-BASED SPLITS. The existing split
// logic above (step 3) only fires when the statement has a total_amount_due figure --
// it diffs the balance delta against that one number. That works for loans like Ford
// Pro (one "amount due" per statement) but not a revolving line of credit like Rapid
// Finance, whose statement has no such figure at all -- instead it lists every
// individual Payment and Balance Fee as its own line item. Without total_amount_due,
// step 3 silently produces no split, which meant an otherwise-successful statement
// upload left nothing in the review queue -- discovered live the first time this was
// tested against a real Rapid Finance PDF (session 218).
//
// New optional `transactions` param carries that per-transaction detail (parsed
// client-side from the PDF -- see admin-dashboard's LOAN_PDF_PARSERS). When present,
// each payment becomes its own split (full amount as principal, $0 interest -- a
// line-of-credit payment has nothing embedded to reallocate), and each fee becomes a
// separate split on its own date (negative principal, positive interest, net zero --
// reclassifying the fee dollar-for-dollar out of principal into interest expense).
// Mirrors the exact pattern already established by hand on this loan's July splits.
//
// Safety: this INSERTS only -- it never upserts/overwrites. Before inserting, it reads
// which of the candidate dates already have a loan_splits row (any status, including
// 'posted') and skips those entirely. A re-upload of the same statement is therefore a
// safe no-op for periods already reviewed or posted; it only ever adds genuinely new
// periods. This deliberately does NOT touch the amortization-schedule cross-check in
// step 4 above -- that check is specific to the single total_amount_due-based split and
// doesn't apply to a per-transaction line-of-credit statement.
//
// v20 (session 220, 2026-08-18): DIRECT-SPLIT PAIRING AT INGESTION. Discovered live
// (testing loan-xero-post v24, the first Direct Transaction Split matching code):
// v15's per-transaction splits always create TWO separate loan_splits rows per real
// payment -- a payment-only row (interest_amount = 0) and a fee-only reclass row
// (total_amount = 0) -- and loan-xero-post's two earlier no-bank-match short circuits
// (v19: "$0 interest, nothing to reallocate" / "$0 total, pure reclass") intercept
// BOTH of those shapes before they ever reach direct-split matching code, which needs
// a single row with BOTH principal and interest nonzero (the actual shape of one real
// combined bank payment). So Direct Transaction Split could never fire against Rapid's
// real data under the old two-row model, even with direct_split_enabled = true and
// working matching code downstream -- confirmed against Rapid's real posted history
// before David decided how to fix it ("combine at ingestion", his call over the
// alternative of combining at posting time).
//
// Fix: for direct_split_enabled loans only, pair each genuinely-new fee (i.e. already
// past the existingLabels + live-Xero-duplicate checks below -- a fee already covered
// elsewhere must never be pulled into a new pairing) with its nearest not-yet-claimed
// payment candidate within +/-DIRECT_SPLIT_PAIR_WINDOW_DAYS days, closest date wins.
// A tie (2+ equally-close payments) or no in-window candidate leaves that fee (and
// every payment) unpaired -- falls through to the original separate-row behavior,
// unchanged. Every loan with direct_split_enabled = false (the default, and every
// loan except Rapid Credit Line as of this version) is completely unaffected -- this
// whole block is skipped and produces byte-identical output to v19.
// One paired {fee, payment} becomes ONE combined loan_splits row: period_label is the
// PAYMENT's date (the real bank-transaction date loan-xero-post will search against),
// principal_amount = payment.amount - fee.amount, interest_amount = fee.amount,
// total_amount = payment.amount -- this is exactly the shape loan-xero-post's v24
// direct-split matching code expects (principal_amount + interest_amount = total_amount,
// both nonzero).
//
// v19 (session 218 cont. yet further, 2026-08-17): FIX THE REAL BUG -- A SILENT XERO
// QUERY TRUNCATION, NOT A MATCHING-LOGIC PROBLEM. v18's "11 duplicates" conclusion was
// ALSO wrong, for a different reason than v17's "34" was wrong. `fetchLiveXeroWindow`'s
// BankTransactions call filtered by DATE ONLY, across every account in the company --
// Family Laundry has more bank transactions in a 10-month window than Xero's API
// returns in 10 pages (1,000), so the fetch silently truncated and never saw most of
// Rapid's real weekly transactions (which, per David directly checking Xero's own
// Account Transactions report, already carry the interest split EMBEDDED on the SAME
// bank transaction as the payment -- see the Jun 16, 2026 example: one $2,068.89 Spend
// Money transaction with two lines, $1,462.02 to Rapid Credit Line (247) and $606.87 to
// Interest Expense (800)). Fixed by scoping the BankTransactions query to this loan's
// own bank account (`BankAccount.AccountID`, from `loan_accounts.xero_bank_account_id`)
// in addition to date, and raising the page cap from 10 to 30. Re-verified against
// Rapid's real 42-fee list with the corrected, unscoped-no-more query: 40 of 42 already
// in Xero (31 via the single-fee embedded-bank-transaction check, 9 via the existing
// lump-sum journal check), leaving exactly 2 genuinely new -- 2026-08-03 and
// 2026-08-10. That matches exactly what David expected from the start ("we're only
// missing two splits"). The matching logic itself (feeAlreadyInXero,
// findLumpSumMatches) needed no changes -- once fed the complete data, it already
// produced the right answer.
//
// v18 (session 218 cont. even further, 2026-08-17): CATCH LUMP-SUM REALLOCATIONS TOO.
// v17's feeAlreadyInXero() only matched a fee whose amount, alone, equals an interest
// line on a nearby bank transaction or journal. Re-tested live against Rapid's FULL
// real fee list (extracted straight from the actual PDF, not a partial diagnostic) and
// found the earlier "34 duplicates" figure from tonight's investigation was wrong --
// the real count is 11: 2 single-fee exact matches (2026-01-05 embedded on a bank
// transaction, 2026-03-12 via its own journal) PLUS 9 covered by ONE lump-sum journal
// (`cc9e141c-...`, 2025-12-31, $11,029.84) that bundles 2025-11-03's $4,000 draw fee
// with the following 8 weekly fees (2025-11-10 through 2025-12-29) -- their sum is
// exactly $11,029.84 to the penny. v17's per-fee check structurally cannot see this:
// no single fee equals $11,029.84, so all 9 were still showing as "new." Added
// `findLumpSumMatches()`: for each journal with a clean interest/account offsetting
// pair, slide over the still-unmatched fee candidates (sorted by date, capped a few
// days past the journal's own date) looking for a CONTIGUOUS run whose sum matches the
// journal amount exactly -- if found, every fee in that run is a duplicate. Verified
// against Rapid's real 42-fee history before deploying: single-fee matching alone finds
// 2, lump-sum matching finds the other 9, total 11 -- leaving 31 genuinely new fee
// weeks, which matches the real gap (most of this loan's history was in fact never
// reallocated in Xero at all, not "already handled" as first assumed).
//
// v17 (session 218 cont. further, 2026-08-17): DON'T SURFACE WHAT'S ALREADY IN XERO.
// v15's insert-only guard only checks OUR OWN loan_splits table -- it has no way to
// know a period's interest was already reallocated in Xero itself by some earlier,
// different process. Discovered live against Rapid Credit Line's real history: an
// older workflow had already split many weeks' interest -- sometimes coded directly
// onto that week's bank transaction line items, sometimes swept into a single
// lump-sum correction journal covering several weeks at once. v15 had no visibility
// into either, so re-parsing the full statement created 38 "new" pending splits, of
// which 34 were exact-dollar duplicates of interest already sitting in Xero. Two were
// caught only after some had already been posted for real and needed voiding.
//
// The fix: before creating a FEE-type candidate row (the only shape with double-post
// risk -- a payment-type row always has $0 interest, nothing to duplicate), check live
// Xero for this exact amount:
//   (a) a live bank transaction near the fee's date whose own LineItems already
//       include an interest-account line matching this fee's amount to the penny
//       (the "embedded at entry time" pattern), or
//   (b) a live Manual Journal near the fee's date whose interest line matches this
//       fee's amount to the penny (the "separate reallocation journal" pattern).
// Deliberately amount-exact, not just date-nearby -- an amount-blind check is what
// made the lump-sum correction journal look like it covered every neighboring week
// (it doesn't; only the two checks above, tied to this fee's own dollar figure,
// reliably tell duplicate from genuine gap). If the Xero check itself fails for any
// reason (auth, rate limit, transient network), this does NOT block the ingestion --
// it falls back to the v15 behavior (create the row) and flags the failure in the
// response, so a Xero hiccup never silently loses a genuine actionable item.

// The basis values a CALLER may assert, i.e. the loan_statements.balance_basis
// CHECK constraint's set minus 'unknown'. 'unknown' is the column default and
// means "nobody has said" -- it is a state a row falls into, never one a caller
// declares, so admitting it here would let a request erase a basis somebody
// already established.
const INGESTIBLE_BALANCE_BASIS = ['principal_only', 'total_payback', 'payoff_quote']

// Session 284, Tech Debt #46. `balance_as_of` is the date the DOCUMENT ITSELF
// states its balance is true -- SBA EIDL prints "Last Payment Date", three
// weeks behind the due date it files the statement under. It is a MEASUREMENT,
// so it is accepted only as a bare YYYY-MM-DD and is never computed here from a
// due date, a period label or our own books (session 245: a date is measured or
// asked for, never inferred). An unparseable value keeps the column NULL, which
// means "the document did not say" and hands the question back to the loan's
// statement_date_basis -- the safe direction, and the same shape as the basis
// allowlist above.
const asMeasuredDate = (v: unknown): string | null => {
  const d = String(v ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null
}

// Session 375: the lender's applied split, persisted on the statement row.
// Empty object (columns untouched) unless BOTH figures are finite numbers.
function appliedFields(split: any, paymentDate: unknown, splitPeriod: string): Record<string, unknown> {
  const p = split != null ? Number(split.principal) : NaN
  const i = split != null ? Number(split.interest) : NaN
  if (!Number.isFinite(p) || !Number.isFinite(i)) return {}
  const d = asMeasuredDate(paymentDate)
  return {
    applied_to_principal: Math.round(p * 100) / 100,
    applied_to_interest: Math.round(i * 100) / 100,
    applied_payment_date: d,
    // A period is recorded without a printed date ONLY when the caller stated it
    // (split_period_label). Falling back to statement_date's month would file the
    // SBA's 11/25 statement -- which reports the 10/22 payment -- under November.
    applied_period: d ? d.slice(0, 7) : (splitPeriod || null),
  }
}

const MISMATCH_TOLERANCE = 2.00 // dollars
const AMOUNT_TOLERANCE = 0.02   // dollars -- for exact-dollar Xero matching
const INTEREST_ACCOUNT_CODE = '800'
const DIRECT_SPLIT_PAIR_WINDOW_DAYS = 2 // v20 -- same window as loan-xero-post's own +/-2-day match
const money = (n: number) => Math.round(n * 100) / 100
// Explicit T00:00:00Z on both sides -- a bare 'YYYY-MM-DD' is parsed as UTC but a
// date-time without a zone is parsed as LOCAL, and mixing the two is an off-by-one
// day that silently moves a payment into the wrong month.
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(String(b).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T00:00:00Z')) / 86400000)

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function admin() {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )
}

// Storage object keys are not a free-text field. Session 230: David photographed
// the Ford portal and macOS named it "Screenshot 2026-08-24 at 2.30.19 PM.png";
// dropped into the path verbatim it produced a key with spaces and repeated dots
// that Storage refused, and the whole import failed with a bare "Storage upload
// failed" AFTER the figures had been read and checked -- the most frustrating
// possible place to stop, since everything hard had already succeeded.
//
// Uploads have only ever come from parsers producing tidy names, so this never
// showed. Now that a human's own file names reach it, the key gets built rather
// than concatenated: the extension is preserved (it is what contentTypeFor reads),
// everything else is reduced to letters, digits, dot, dash and underscore, and the
// length is capped so a long name cannot push the key past Storage's limit.
function safeObjectName(filename: string): string {
  const raw = String(filename || 'upload').trim()
  const lastDot = raw.lastIndexOf('.')
  const ext = lastDot > 0 ? raw.slice(lastDot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) : ''
  const stem = (lastDot > 0 ? raw.slice(0, lastDot) : raw)
    .replace(/[^A-Za-z0-9._-]+/g, '-')   // spaces and punctuation become dashes
    .replace(/\.+/g, '.')                // no runs of dots
    .replace(/-+/g, '-')                 // no runs of dashes
    .replace(/^[-.]+|[-.]+$/g, '')       // never lead or trail with one
    .slice(0, 80)
  const base = stem || 'upload'
  return ext ? `${base}.${ext}` : base
}

function contentTypeFor(filename: string) {
  const ext = (filename.split('.').pop() || '').toLowerCase()
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'csv') return 'text/csv'
  return 'application/octet-stream'
}

// Ingesting is a write action -- 'cpa' accounts (read-only) may not call this.
async function callerRole(req: Request) {
  const authHeader = req.headers.get('Authorization') || ''
  const token = authHeader.replace(/^Bearer\s+/i, '')
  const anon = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!)
  const { data: { user } } = await anon.auth.getUser(token)
  if (!user) return null
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const { data: profile } = await admin.from('profiles').select('role').eq('id', user.id).single()
  return profile?.role || null
}

// ── Xero (v17) ───────────────────────────────────────────────────────────────
// Minimal, read-only. Mirrors reconciliation-run's isLive()/norm() conventions so
// behavior stays consistent across every place this codebase reads Xero.

function normXeroDate(dateString: any, dateRaw: any): string {
  if (typeof dateString === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateString)) return dateString.slice(0, 10)
  const m = String(dateString || dateRaw || '').match(/\/Date\((-?\d+)/)
  if (m) return new Date(Number(m[1])).toISOString().slice(0, 10)
  return String(dateString || dateRaw || '').slice(0, 10)
}

async function getXeroToken() {
  const clientId = Deno.env.get('XERO_CLIENT_ID')!
  const clientSecret = Deno.env.get('XERO_CLIENT_SECRET')!
  const res = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${btoa(`${clientId}:${clientSecret}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  })
  const j = await res.json()
  if (!res.ok) throw new Error(`Xero token request failed: ${JSON.stringify(j).slice(0, 300)}`)
  return j.access_token as string
}

async function fetchXeroPaged(url: string, token: string, tenantId: string, key: string, maxPages = 30) {
  const all: any[] = []
  const headers = { 'Authorization': `Bearer ${token}`, 'Xero-tenant-id': tenantId, 'Accept': 'application/json' }
  for (let page = 1; page <= maxPages; page++) {
    const sep = url.includes('?') ? '&' : '?'
    const res = await fetch(`${url}${sep}page=${page}`, { headers })
    if (!res.ok) throw new Error(`Xero ${key} fetch failed: ${res.status}`)
    const j = await res.json()
    const items = j[key] || []
    all.push(...items)
    if (items.length < 100) break
  }
  return all
}

// Fetches live BankTransactions + ManualJournals touching `accountCode`, in a window
// covering `fromDate`..`toDate` (padded a few days each side). Returns normalized,
// LIVE-ONLY (AUTHORISED / POSTED) rows -- see reconciliation-run's isLive() for why
// this filter matters (Xero returns DELETED/VOIDED from the same endpoints).
//
// v19 (session 218 cont. yet further, 2026-08-17): FIX A SILENT PAGINATION TRUNCATION
// THAT MADE EVERY PRIOR VERSION OF THIS CHECK WRONG. The BankTransactions query below
// used to filter by DATE ONLY, company-wide -- every bank transaction on every account,
// not just this loan's. Family Laundry has far more than 1,000 bank transactions in a
// 10-month window, and fetchXeroPaged capped at 10 pages x 100 = 1,000, so the fetch
// silently truncated and the real embedded-interest-split transactions (most of them
// dated later in the window) were never even seen. This is what made v17/v18's "34
// duplicates, then 11 duplicates" conclusions both wrong -- the real number, once the
// query is scoped correctly and NOT truncated, is 40 of 42 fees already in Xero
// (confirmed live against Rapid's real bank account), leaving exactly 2 genuinely new
// (2026-08-03, 2026-08-10) -- exactly what David expected from the start. Fix: pass
// `bankAccountId` and add `BankAccount.AccountID==Guid("...")` to the where clause so
// Xero only returns this loan's own transactions (a few hundred, not 1,700+
// company-wide), and raised fetchXeroPaged's page cap from 10 to 30 as defense in
// depth. ManualJournals has no per-account "where" filter available and stayed well
// under 1,000 in testing (230), so it's left as a date-only fetch.
async function fetchLiveXeroWindow(accountCode: string, bankAccountId: string | null, fromDate: string, toDate: string) {
  const token = await getXeroToken()
  const tenantId = Deno.env.get('XERO_TENANT_ID')!
  const pad = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
  const from = pad(fromDate, -10)
  const to = pad(toDate, 10)
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  const dateClause = `Date>=DateTime(${fy},${fm},${fd})&&Date<=DateTime(${ty},${tm},${td})`
  const btWhere = encodeURIComponent(bankAccountId ? `BankAccount.AccountID==Guid("${bankAccountId}")&&${dateClause}` : dateClause)
  const mjWhere = encodeURIComponent(dateClause)

  const [btRaw, mjRaw] = await Promise.all([
    fetchXeroPaged(`https://api.xero.com/api.xro/2.0/BankTransactions?where=${btWhere}&order=Date`, token, tenantId, 'BankTransactions'),
    fetchXeroPaged(`https://api.xero.com/api.xro/2.0/ManualJournals?where=${mjWhere}&order=Date`, token, tenantId, 'ManualJournals'),
  ])

  const bt = btRaw
    .filter((x: any) => x.Status === 'AUTHORISED')
    .map((x: any) => ({
      date: normXeroDate(x.DateString, x.Date),
      lines: (x.LineItems || []).map((l: any) => ({ code: l.AccountCode, amt: Number(l.LineAmount) })),
    }))
  const mj = mjRaw
    .filter((x: any) => x.Status === 'POSTED')
    .map((x: any) => ({
      date: normXeroDate(x.DateString, x.Date),
      lines: (x.JournalLines || []).map((l: any) => ({ code: l.AccountCode, amt: Number(l.LineAmount) })),
    }))
  return { bt, mj, accountCode }
}

// Is this fee amount already reflected in Xero, either embedded on a nearby bank
// transaction's own line items or via a separate reallocation journal? Amount-exact
// (see the v17 header note for why a date-only/amount-blind check is unsafe here).
function feeAlreadyInXero(feeAmount: number, xero: { bt: any[], mj: any[], accountCode: string }) {
  const embeddedBt = xero.bt.find((t: any) =>
    t.lines.some((l: any) => l.code === xero.accountCode) &&
    t.lines.some((l: any) => l.code === INTEREST_ACCOUNT_CODE && Math.abs(l.amt - feeAmount) < AMOUNT_TOLERANCE))
  if (embeddedBt) return { matched: true, via: 'bank_transaction', date: embeddedBt.date }

  const matchingJournal = xero.mj.find((j: any) =>
    j.lines.some((l: any) => l.code === INTEREST_ACCOUNT_CODE && Math.abs(l.amt - feeAmount) < AMOUNT_TOLERANCE) &&
    j.lines.some((l: any) => l.code === xero.accountCode && Math.abs(l.amt + feeAmount) < AMOUNT_TOLERANCE))
  if (matchingJournal) return { matched: true, via: 'manual_journal', date: matchingJournal.date }

  return { matched: false }
}

// Lump-sum match (v18): a single journal whose interest-account total equals the sum
// of a CONTIGUOUS run of still-unmatched fee candidates (sorted by date), ending on or
// before the journal's own date (+5 days' slack for posting lag). Catches "one
// correction journal covering several weeks at once" -- see the v18 header note for
// why per-fee exact matching alone structurally cannot see this pattern, and the real
// Rapid case ($11,029.84 covering 9 weeks) this was built and verified against.
function findLumpSumMatches(
  fees: { date: string, amount: number }[],
  xero: { mj: any[], accountCode: string },
  alreadyMatched: Set<string>,
) {
  const lumpMatches = new Map<string, { via: string, id: string }>()
  const sorted = fees.filter(f => !alreadyMatched.has(f.date)).slice().sort((a, b) => a.date.localeCompare(b.date))
  for (const j of xero.mj) {
    const interestLines = j.lines.filter((l: any) => l.code === INTEREST_ACCOUNT_CODE)
    const acctLines = j.lines.filter((l: any) => l.code === xero.accountCode)
    if (!interestLines.length || !acctLines.length) continue
    const interestSum = interestLines.reduce((s: number, l: any) => s + l.amt, 0)
    const acctSum = acctLines.reduce((s: number, l: any) => s + l.amt, 0)
    if (interestSum <= 0 || Math.abs(interestSum + acctSum) > AMOUNT_TOLERANCE) continue // not a clean offsetting pair
    const jDatePad = new Date(j.date + 'T00:00:00Z'); jDatePad.setUTCDate(jDatePad.getUTCDate() + 5)
    const cutoff = jDatePad.toISOString().slice(0, 10)
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].date > cutoff) break
      let running = 0
      for (let k = i; k < sorted.length; k++) {
        if (sorted[k].date > cutoff) break
        running = Math.round((running + sorted[k].amount) * 100) / 100
        if (Math.abs(running - interestSum) < AMOUNT_TOLERANCE) {
          for (let m = i; m <= k; m++) lumpMatches.set(sorted[m].date, { via: 'manual_journal_lump_sum', id: j.id })
          break
        }
        if (running > interestSum + AMOUNT_TOLERANCE) break
      }
    }
  }
  return lumpMatches
}

async function handleRequest(req: Request): Promise<Response> {
  try {
    if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'POST only' }), { status: 405 })
    const body = await req.json()
    const {
      lender_account_number, statement_date, principal_balance,
      payoff_amount, payoff_good_thru, total_amount_due, payment_due_date,
      csv_filename, csv_base64, pulled_by, transactions, explicit_split,
      anchors_only, balance_basis, balance_as_of, allow_settled_loan_write,
      split_period_label, allow_duplicate_document, applied_payment_date,
    } = body

    if (!lender_account_number || !statement_date || principal_balance == null || !csv_base64) {
      return new Response(JSON.stringify({ error: 'lender_account_number, statement_date, principal_balance, csv_base64 are required' }), { status: 400 })
    }

    // ── THE STATEMENT'S DATE AND THE SPLIT'S MONTH ARE TWO FACTS (session 281) ──
    //
    // They coincide on every lender whose statement prints one date and describes
    // that date's balance, which is why one value served both for twenty-odd
    // versions. They do NOT coincide on a monthly BILLING statement, which states a
    // balance current as of the billing date while its "past payment summary"
    // describes the month just ended. iBusiness is exactly that shape: a 09/03
    // statement carrying a 09/03 balance and August's applied split.
    //
    // The client used to reconcile the two by dating the whole ROW a month back
    // (`YYYY-MM-01`) -- putting the split in the right period by putting the BALANCE
    // on the wrong date, and a balance's date is what every lender comparison
    // anchors on. One row cannot carry two as-of dates. So the caller may now state
    // the split's period explicitly and the statement keeps its own real date.
    //
    // DERIVED WHEN ABSENT, so every existing caller is byte-for-byte unchanged.
    // VALIDATED, never trusted: `loan_splits` is keyed on (loan_account_id,
    // period_label), so a malformed label does not fail -- it silently creates a
    // split in a period nobody is looking at.
    const splitPeriod = String(split_period_label ?? '') || String(statement_date).slice(0, 7)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(splitPeriod)) {
      return new Response(JSON.stringify({
        error: `split_period_label must be YYYY-MM, got "${String(split_period_label ?? '')}"`,
      }), { status: 400 })
    }

    const role = await callerRole(req)
    if (!canWriteBookkeeping(role)) {
      return new Response(JSON.stringify({ error: 'Not authorized -- ingesting statements requires an admin or manager account.' }), { status: 403 })
    }

    const supa = admin()

    const { data: loanAcct, error: loanErr } = await supa
      .from('loan_accounts')
      .select('id, xero_account_id, xero_account_code, xero_bank_account_id, status, direct_split_enabled, interest_arrives_as_fee')
      .eq('lender_account_number', lender_account_number)
      .single()
    if (loanErr || !loanAcct) {
      return new Response(JSON.stringify({ error: `No loan_accounts row for lender_account_number ${lender_account_number}. Add it first.`, details: loanErr?.message }), { status: 404 })
    }

    // ── A SETTLED LOAN DOES NOT RECEIVE NEW STATEMENTS (session 269) ──
    //
    // On 2026-09-04 PayPal 2's payment-history CSV was filed against the PAID-OFF
    // PayPal 1 (UNKNOWN-280, settled at $0.00 on 2026-01-22): 38 statements and 3
    // approval-ready splits, six of them landing on dates that already carried that
    // loan's own real balance, so it ended up asserting ~$15k and ~$154k on the same
    // day. `status` was already being selected here and simply never read -- session
    // 231's rule in its purest form: the check did not exist on the branch that needed
    // it, on the ONE branch every ingest path converges on.
    //
    // The rule is "no CHANGE to a settled loan's history", not "no writes at all":
    // an identical re-file stays a no-op (idempotency is load-bearing everywhere else
    // in this module and must not become an error here), and a deliberate historical
    // backfill -- which is how this very loan's own 90 rows were filed in August --
    // passes `allow_settled_loan_write`. What is refused is a statement that would ADD
    // to or CONTRADICT the record of a loan that is already closed, which is the only
    // shape the misroute could take.
    if (loanAcct.status === 'paid_off' && allow_settled_loan_write !== true) {
      const { data: onFile } = await supa
        .from('loan_statements')
        .select('statement_date, principal_balance')
        .eq('loan_account_id', loanAcct.id)
        .eq('statement_date', statement_date)
      const same = (onFile ?? []).some((r: any) =>
        Math.abs(Number(r.principal_balance) - Number(principal_balance)) < 0.005)
      if (!same) {
        const { data: settled } = await supa
          .from('loan_statements')
          .select('statement_date')
          .eq('loan_account_id', loanAcct.id)
          .eq('principal_balance', 0)
          .order('statement_date', { ascending: false })
          .limit(1)
        const payoffDate = settled?.[0]?.statement_date ?? null
        return new Response(JSON.stringify({
          error: `That loan is marked PAID OFF${payoffDate ? ` -- it settled at $0.00 on ${payoffDate}` : ''}, so this statement dated ${statement_date} was NOT filed. A statement for a loan that is still running almost always means the wrong account was picked -- check the loan you selected. If you really are filing history against a closed loan, resend with allow_settled_loan_write.`,
          refused: 'settled_loan',
          loan_account_id: loanAcct.id,
          payoff_date: payoffDate,
          statement_date,
        }), { status: 409, headers: { 'Content-Type': 'application/json' } })
      }
    }

    // 1. Upload the raw CSV to storage (permanent proof record)
    const storagePath = `${loanAcct.id}/${statement_date}-${safeObjectName(csv_filename)}`
    const csvBytes = Uint8Array.from(atob(csv_base64), c => c.charCodeAt(0))
    // ── THE SAME DOCUMENT, FILED TWICE, UNDER TWO DATES (session 282) ────────
    //
    // loan_statements.file_sha256 has existed since the column was added and this
    // function never wrote it, so it was null on all 914 rows and the duplicate
    // check the dashboard already performs against it (bkIntake) could never fire.
    // iBusiness/FC's 08/03 statement was filed FOUR times, twice as a statement
    // row: once at 2026-07-01 under the loan's period_start convention and once at
    // its literal billing date 2026-08-03. The 08-03 row then outranked the real
    // August statement and dated August's close on July's balance.
    //
    // THE GUARD IS DELIBERATELY NARROW, because "same file, different date" is
    // ALSO the shape of a legitimate bulk import: Ford Pro's transaction-history
    // PDF is one document that backs 45 statement rows, filed one period at a
    // time, and refusing those would break the importer. What is never legitimate
    // is the same file filed twice reporting the SAME BALANCE on two dates -- that
    // is one reading of the loan wearing two dates, and exactly one of them can be
    // right. So: same loan + same bytes + same balance + different date = refused,
    // nameable and overridable, rather than silently creating a second anchor.
    const fileSha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', csvBytes)))
      .map(b => b.toString(16).padStart(2, '0')).join('')
    if (allow_duplicate_document !== true) {
      const { data: sameFile } = await supa
        .from('loan_statements')
        .select('id, statement_date, principal_balance, storage_path')
        .eq('loan_account_id', loanAcct.id)
        .eq('file_sha256', fileSha)
      const clash = (sameFile ?? []).find((r: any) =>
        r.statement_date !== statement_date &&
        Math.abs(Number(r.principal_balance) - Number(principal_balance)) < 0.005)
      if (clash) {
        return new Response(JSON.stringify({
          error: `This is the same document already on file for ${clash.statement_date}, reporting the same balance of $${Number(principal_balance).toFixed(2)} -- byte for byte the same file. Filing it again under ${statement_date} would create a second balance for one reading of this loan, and whichever is newer would outrank the other on the closing band. Check which date this document actually reports; if it belongs on ${statement_date}, correct the existing row instead. If you really do mean to file it twice, resend with allow_duplicate_document.`,
          refused: 'duplicate_document',
          loan_account_id: loanAcct.id,
          existing: clash,
          statement_date,
          file_sha256: fileSha,
        }), { status: 409, headers: { 'Content-Type': 'application/json' } })
      }
    }
    const { error: uploadErr } = await supa.storage
      .from('loan-statements')
      .upload(storagePath, csvBytes, { contentType: contentTypeFor(csv_filename), upsert: true })
    if (uploadErr) {
      return new Response(JSON.stringify({ error: 'Storage upload failed', details: uploadErr.message, attempted_path: storagePath }), { status: 500 })
    }

    // 2. Upsert the statement row
    const { data: stmt, error: stmtErr } = await supa
      .from('loan_statements')
      .upsert({
        loan_account_id: loanAcct.id,
        statement_date,
        principal_balance,
        payoff_amount: payoff_amount ?? null,
        payoff_good_thru: payoff_good_thru ?? null,
        total_amount_due: total_amount_due ?? null,
        payment_due_date: payment_due_date ?? null,
        storage_path: storagePath,
        file_sha256: fileSha,
        source: 'portal_manual_pull',
        pulled_by: pulled_by ?? null,
        // v22: only a whitelisted value ever lands; everything else keeps the
        // column's default. Never let a caller invent a basis.
        //
        // v47 (session 278): the allowlist is the CHECK constraint's own set minus
        // 'unknown', which is the column default and is never something a caller
        // asserts. Until now only 'principal_only' was accepted, so the intake
        // form could not report a total-payback or payoff-quote balance even when
        // the person uploading knew which it was -- the row landed 'unknown' and
        // dropped out of every lender comparison. Widening the allowlist is what
        // lets the form ASK instead of guess; it does not weaken the rule, because
        // an unrecognised value still falls through to the default rather than
        // being written. Deliberately still an allowlist and not a pass-through.
        ...(INGESTIBLE_BALANCE_BASIS.includes(String(balance_basis ?? ''))
          ? { balance_basis: String(balance_basis) } : {}),
        // Same discipline, one line down: written only when it parses as a
        // date, omitted otherwise so the column keeps its NULL rather than
        // being set to something nobody measured.
        ...(asMeasuredDate(balance_as_of) ? { balance_as_of: asMeasuredDate(balance_as_of) } : {}),
        // Session 375 (Loan check). The lender's own applied split lands on the
        // STATEMENT, closed period or not -- session 289 added these columns for
        // exactly this and nothing wrote them, so in a closed month the lender's
        // figure was read and dropped. applied_payment_date is what the document
        // PRINTS for that payment (measured, never computed); applied_period is
        // its month, or the split's stated period when the document prints none
        // (iBusiness "Last Month"). Both written only alongside a real split.
        ...appliedFields(explicit_split, applied_payment_date, split_period_label ? splitPeriod : ''),
      }, { onConflict: 'loan_account_id,statement_date,source' })
      .select()
      .single()
    if (stmtErr) {
      return new Response(JSON.stringify({ error: 'loan_statements upsert failed', details: stmtErr.message }), { status: 500 })
    }

    // ── THE CLOSE DATE (session 230) ─────────────────────────────────────────
    // A period the CPA has closed is settled. Creating a split inside it asks for
    // an approval nobody can act on -- the adjustment has been made and the period
    // is locked -- so the statement is still stored (it is evidence, and every
    // balance check depends on it) but no work is raised. Note this deliberately
    // sits ABOVE every split path, including the anchors-only one: the rule is
    // about the PERIOD, not about which route the statement arrived by.
    const closeDate = await effectiveCloseDate(supa)
    const closedFor = (label: string) => isPeriodClosed(label, closeDate.date)
    // Session 281: keyed on splitPeriod, NOT statement_date. Identical for every
    // caller that does not pass split_period_label. It has to be the split's own
    // period or the guard checks a month the work was never going to land in --
    // a 09/03 statement whose split belongs to August would sail past a gate on an
    // August close and raise the approval this block exists to prevent. The comment
    // above already says the rule is about the PERIOD; this makes the code say it.
    if (closeDate.date && closedFor(splitPeriod)) {
      return new Response(JSON.stringify({
        ok: true,
        statement: { id: stmt.id, statement_date: stmt.statement_date, principal_balance: stmt.principal_balance },
        closed_period: true,
        splits_created: [],
        note: closedNote(closeDate, splitPeriod),
      }), { headers: { 'Content-Type': 'application/json' } })
    }

    // v22: anchors_only -- the statement row above IS the deliverable. Skip every
    // split path (delta, explicit, transactions, backfill) so a bulk history
    // import creates zero approvals.
    //
    // v24 (session 230) -- ONE narrow exception, because v22 turned out to have a
    // permanent side effect nobody intended. Ford statements only ever arrive
    // through this path, so those four loans stopped getting splits ENTIRELY: 4140
    // took its regular 2026-08 payment and there was no entry for it anywhere, so
    // $110.03 of interest sat in the loan account instead of interest expense, and
    // the same would have happened every month forever.
    //
    // The exception is deliberately the narrowest thing that fixes it: a row that
    // carries the lender's OWN principal AND interest figures, for a period we have
    // not already accounted for, at or after the newest period already posted.
    // Everything about v22's original reason survives -- importing a 2022-2026
    // history still creates zero approvals, because every one of those periods is
    // older than the newest posted one.
    //
    // Four conditions, each earning its place:
    //   1. explicit principal AND interest, both > 0 -- nothing is inferred here.
    //      This also excludes a lump-sum row (principal only, no interest), which
    //      is loan-record-principal-payment's job and is keyed by DATE not month.
    //   2. no split already exists for that month -- never overwrite, never
    //      duplicate.
    //   3. no principal_payment split already recorded on that exact date -- the
    //      lump David booked by hand this morning must not come back as a second
    //      entry when the same history is re-uploaded.
    //   4. the period is not older than the newest posted/already_in_xero period.
    //      A loan with no posted period at all stays anchors-only: without a
    //      cutoff there is nothing to stop a full history becoming 45 approvals,
    //      which is precisely what v22 was written to prevent.
    if (anchors_only) {
      const exP = explicit_split != null ? Number((explicit_split as any).principal) : NaN
      const exI = explicit_split != null ? Number((explicit_split as any).interest) : NaN
      const hasExplicit = Number.isFinite(exP) && Number.isFinite(exI) && exP > 0 && exI > 0

      // ── v46: A PAYMENT'S MONTH COMES FROM THE MONEY, NOT THE PAPER (session 277) ──
      // The rule itself lives in _shared/period-label.ts, with its own reasoning and
      // its own tests; this is only the part that has to happen here -- fetching the
      // window to hand it. `resolvePeriodLabel` decides, and records in
      // period_label_basis whether the month was MEASURED from the money or ASSUMED
      // from the statement's date, so a reader is never left to infer which.
      //
      // The fetch is gated on the cutoff, and that is a cost decision with a rule
      // behind it rather than an arbitrary window: a bulk history upload of 2022-2026
      // would otherwise make one Xero round trip per row, to relabel periods that are
      // filed as history and never become work. Only a period at or after the newest
      // posted month can produce a split here at all, so only those are worth asking
      // the money about.
      //
      // A Xero outage is passed through as `windowError`, never swallowed: the label
      // falls back to the statement date, and SAYS it did. An outage must not silently
      // change how a period is labelled.
      const { data: doneSplitsPre } = await supa.from('loan_splits')
        .select('period_label').eq('loan_account_id', loanAcct.id).in('status', ['posted', 'already_in_xero'])
      const doneMonths = (doneSplitsPre || [])
        .map((r: any) => String(r.period_label).slice(0, 7))
        .filter((m: string) => /^\d{4}-\d{2}$/.test(m)).sort()
      const cutoff = doneMonths.length ? doneMonths[doneMonths.length - 1] : null

      let xeroWindow: any[] | null = null
      let xeroWindowError: string | null = null
      if (hasExplicit && loanAcct.xero_account_code && cutoff && statement_date.slice(0, 7) >= cutoff) {
        try {
          const win = await fetchLiveXeroWindow(
            loanAcct.xero_account_code, loanAcct.xero_bank_account_id ?? null, statement_date, statement_date)
          xeroWindow = win.bt || []
        } catch (e) {
          xeroWindowError = String((e as any)?.message || e)
        }
      }
      const labelled = resolvePeriodLabel({
        statementDate: statement_date,
        principal: exP,
        interest: exI,
        loanAccountCode: String(loanAcct.xero_account_code || ''),
        window: xeroWindow,
        windowError: xeroWindowError,
      })
      const periodLabel = labelled.label
      const periodLabelBasis = labelled.basis
      const periodLabelNote = labelled.note

      let anchorSplit: any = null
      let anchorNote = 'Filed as a reconciliation history anchor -- no split was generated.'

      if (!hasExplicit) {
        anchorNote = 'Filed as a reconciliation history anchor -- this row carries no lender principal/interest split, so no entry was generated.'
      } else {
        const { data: sameMonth } = await supa.from('loan_splits')
          .select('id, status').eq('loan_account_id', loanAcct.id).eq('period_label', periodLabel).maybeSingle()
        const { data: sameDay } = await supa.from('loan_splits')
          .select('id, status').eq('loan_account_id', loanAcct.id).eq('period_label', statement_date).maybeSingle()
        // ── v46: THE DUPLICATE CHECK MUST NOT KEY ON THE LABEL IT JUST COMPUTED ──
        // (session 277.) `sameMonth` above asks "is there already a row for the month
        // I derived from this statement's date?" -- so the moment a human CORRECTS a
        // label, the corrected row becomes invisible to this check and the next
        // re-ingest files the same payment again under the original month.
        //
        // That is not hypothetical. BayFirst SBA 2's 2026-08-03 payment was filed as
        // 2026-07 (its statement is dated 7/31, the bank drafts on 8/3); session 258
        // corrected the label to 2026-08; the re-ingest of 2026-09-03 recomputed
        // 2026-07, found nothing there, and created it a second time. Two rows, one
        // payment, both citing Xero transaction e895f420, and July's close
        // rollforward counting $858.66 of principal that belongs to August.
        //
        // The document is the identity, not the label. This statement row IS one
        // lender transaction line, so if it has already produced an explicit_split
        // carrying these same figures, it must never produce a second one -- whatever
        // month either row is now labelled.
        //
        // Deliberately narrow, because one statement legitimately produces MANY
        // splits elsewhere on this book (PayPal 2 and Dexter file one per weekly
        // payment row, day-labelled, sourced statement_delta). Matching on source
        // AND both amounts cannot reach those.
        const { data: sameDoc } = await supa.from('loan_splits')
          .select('id, status, period_label, principal_amount, interest_amount')
          .eq('loan_account_id', loanAcct.id)
          .eq('current_statement_id', stmt.id)
          .eq('source', 'explicit_split')
        const sameDocDupe = (sameDoc || []).find((r: any) =>
          Math.abs(Number(r.principal_amount) - exP) < AMOUNT_TOLERANCE &&
          Math.abs(Number(r.interest_amount) - exI) < AMOUNT_TOLERANCE)
        if (sameDocDupe) {
          anchorNote = `Filed as a history anchor -- this statement has already produced a ${sameDocDupe.status} entry `
            + `($${exP.toFixed(2)} principal + $${exI.toFixed(2)} interest, filed as ${sameDocDupe.period_label}), so nothing was added. `
            + `The existing row's label differs from the ${periodLabel} computed here (basis: ${periodLabelBasis}), `
            + `which is why the month-based check above does not see it.`
        } else if (sameMonth) {
          anchorNote = `Filed as a history anchor -- a ${sameMonth.status} entry already exists for ${periodLabel}, so nothing was added.`
        } else if (sameDay) {
          anchorNote = `Filed as a history anchor -- an entry dated ${statement_date} already exists (${sameDay.status}), so nothing was added.`
        } else if (!cutoff) {
          anchorNote = 'Filed as a history anchor -- this loan has no posted period yet, so the whole history stays anchors-only.'
        } else if (periodLabel < cutoff) {
          anchorNote = `Filed as a history anchor -- ${periodLabel} is older than the newest posted period (${cutoff}), so it is history rather than new work.`
        } else {
          const p = money(exP), i = money(exI)
          const t = money(exP + exI)
          const { data: created, error: createErr } = await supa.from('loan_splits').insert({
            loan_account_id: loanAcct.id,
            period_label: periodLabel,
            current_statement_id: stmt.id,
            prior_statement_id: null,
            source: 'explicit_split',
            principal_amount: p, interest_amount: i, total_amount: t,
            status: 'pending_review',
            period_label_basis: periodLabelBasis,
            review_notes: `Taken from the lender's own transaction history for ${statement_date}: principal $${p.toFixed(2)} + interest $${i.toFixed(2)}. Both figures are the lender's, not computed from a balance difference.${periodLabelNote}`,
          }).select().single()
          if (createErr) {
            anchorNote = `Filed as a history anchor, but the entry for ${periodLabel} could not be created: ${createErr.message}`
          } else {
            anchorSplit = created
            anchorNote = `Filed as a history anchor, and the ${periodLabel} payment was entered from the lender's own principal/interest split.`
          }
        }
      }

      // A new real anchor can also move a derived projection -- same reasoning as
      // the ordinary ingest path below.
      let rederivedAnchor: any = { skipped: 'not a real lender statement' }
      if (REAL_SOURCES.includes(String(stmt?.source ?? ''))) {
        rederivedAnchor = await rederiveIfDerived(supa, loanAcct.id, `new lender statement dated ${stmt.statement_date}`)
      }

      return new Response(JSON.stringify({
        ok: true,
        statement: { id: stmt.id, statement_date: stmt.statement_date, principal_balance: stmt.principal_balance },
        anchors_only: true,
        split: anchorSplit,
        splits_created: anchorSplit ? [anchorSplit] : [],
        rederived: rederivedAnchor,
        note: anchorNote,
      }), { headers: { 'Content-Type': 'application/json' } })
    }

    // 3. Find the prior statement (most recent before this one) to compute a split
    const { data: priorStmts } = await supa
      .from('loan_statements')
      .select('*')
      .eq('loan_account_id', loanAcct.id)
      .lt('statement_date', statement_date)
      .order('statement_date', { ascending: false })
      .limit(1)
    const prior = priorStmts?.[0]

    // ══════════════════════════════════════════════════════════════════════
    //  SESSION 290 — TWO REASONS A STATEMENT PAIR CANNOT PRODUCE A SPLIT
    // ══════════════════════════════════════════════════════════════════════
    // Funding Circle's 2026-08 split was built from `prior` = the 2026-07-01
    // statement and `current` = the 2026-08-03 one. Both report $66,215.03,
    // because they are the SAME PDF -- identical bytes, 51,673 of them, the July
    // statement re-dated. A person established that months ago and wrote it into
    // `anchor_exclusion_reason`.
    //
    // With no measurable movement between them, the explicit-split branch below
    // fell back to the document's own stated breakdown -- July's, $1,025.71 /
    // $1,008.06 -- and filed it as AUGUST. The lender applied $1,041.09 to
    // principal that month. That $15.38 is the variance on David's Loans row,
    // and the same shape has been running every month: our books book the prior
    // month's principal, and since the principal portion of an amortising loan
    // grows, so does the gap (14.72, 14.92, 15.14, 15.38).
    //
    // ⚠️ THE GUARD ALREADY EXISTED, ONE BRANCH AWAY -- session 231, third time on
    // this same document. The statement_delta branch refuses exactly this shape
    // ("The balance did not fall between X and Y (both $...)"), because it
    // COMPUTES from the delta and a zero delta is visible to it. The explicit
    // branch never computes a delta, so it never noticed there was not one.
    //
    // ⚠️ AND NOTHING ELSE CAUGHT IT. That branch's one cross-check is against the
    // amortization schedule, and the schedule of the day started at 2026-09-03 --
    // no August row at all, so `schedRows.length` was 0 and the comparison
    // silently did nothing. A missing comparison read as agreement (s247: a null
    // is not a zero). Guard 3 below makes that silence speak.
    // Compared off the STORED hashes rather than this request's `fileSha`, so the
    // test holds however the row arrived -- a re-ingest, a backfill, a row filed
    // without a document. Both sides are loan_statements rows and both carry the
    // column, so there is no path where only one side is checkable.
    // s290: the predicate lives in _shared/split-pair.ts so it can be tested
    // without a Supabase client -- see that file's header for the measurement.
    // Both split branches below read THIS, so they cannot come to disagree about
    // which pairs are admissible (s231).
    const pairObjection = splitPairObjection(prior as any, stmt as any)

    // ── A REAL STATEMENT MAY REFINE A PROJECTION, NEVER CLOBBER BOOKED WORK ──
    // Session 231. The two split upserts below key on (loan_account_id, period_label)
    // and set status='pending_review' outright. Every OTHER writer to that key checks
    // first -- loan-generate-schedule-split hard-409s (Tech Debt #21, closed v3/v4),
    // staging-next walks past (rule 4, written "not to repeat it"),
    // loan-record-principal-payment refuses anything but an unposted row. These two
    // never got it, and the backfill path a few hundred lines down already encodes the
    // right nuance with isUnconsumedProjection.
    //
    // Two ways it bites:
    //
    //   STAGED  -- a live WR-STAGE transaction is sitting in Xero. The upsert resets
    //   the row to pending_review while leaving matched_xero_bank_transaction_id,
    //   stage_reference and staged_at intact. The sweep selects .eq('status','staged'),
    //   so it never looks at that row again: the transaction stays in Xero, gets
    //   matched, and nothing ever marks it posted. The loan silently stops producing
    //   staging cards. Nothing in the codebase reconciles that.
    //
    //   POSTED  -- status resets to pending_review but xero_manual_journal_id survives.
    //   Approve then 409s ("use revert"), and revert 409s ("not posted -- nothing to
    //   revert"). Both guards work exactly as designed and together form a trap that
    //   only manual SQL escapes.
    //
    // The rule is NOT "never touch an existing split". A real lender statement is
    // better evidence than a projection and SHOULD refine it -- pending_review and
    // needs_attention stay freely updatable. It is booked or in-flight work that is
    // off limits. Skipping is reported, never silent: the statement itself still
    // records normally, and the response names the period and why it was left alone.
    const SPLIT_BOOKED_STATUSES = ['staged', 'posted', 'already_in_xero', 'closed_period']
    const splitsSkippedBooked: any[] = []
    async function bookedSplitBlocking(loanAccountId: string, periodLabel: string) {
      const { data: rows } = await supa
        .from('loan_splits')
        .select('id, status, source, period_label, xero_manual_journal_id, matched_xero_bank_transaction_id')
        .eq('loan_account_id', loanAccountId)
        .eq('period_label', periodLabel)
        .in('status', SPLIT_BOOKED_STATUSES)
        .limit(1)
      const row = (rows || [])[0]
      if (!row) return null
      splitsSkippedBooked.push({
        period_label: periodLabel, split_id: row.id, status: row.status, source: row.source,
        why: row.status === 'staged'
          ? `A pre-split transaction for ${periodLabel} is live in Xero. Overwriting this split would orphan it -- the sweep only watches rows still marked staged, so it would never be marked posted when the payment matches. Unstage it first if this statement should replace it.`
          : `${periodLabel} is already ${row.status} in Xero. Overwriting it would reset the record while leaving the Xero entry in place, which puts the split in a state neither Approve nor Revert can resolve. Revert it first if this statement should replace it.`,
      })
      return row
    }

    let split = null
    let scheduleComparison = null

    if (explicit_split && explicit_split.principal != null && explicit_split.interest != null) {
      // v21: EXPLICIT SPLIT -- see the version note at the top of this file. Runs
      // instead of (not in addition to) the statement_delta path below, and does not
      // require `prior` to exist.
      const periodLabel = splitPeriod // session 281: statement date, or the caller's stated period
      const principalAmount = money(Number(explicit_split.principal))
      const interestAmount = money(Number(explicit_split.interest))
      const totalAmount = money(principalAmount + interestAmount)

      let status = 'pending_review'
      let reviewNotes: string | null = `From the lender statement's own stated principal/interest breakdown (not computed by diffing against a prior statement).`
      let amortizationRowId: string | null = null

      // ── s290: A PAIR THAT CANNOT MOVE CANNOT MEASURE A MOVEMENT ───────────
      // The statement is still STORED either way -- it is evidence, and something
      // has to hold its own period's record. What it may not do is silently
      // decide what a DIFFERENT month's principal and interest were.
      if (pairObjection) {
        status = 'needs_attention'
        reviewNotes = splitPairNote(pairObjection, periodLabel)
      }

      const { data: schedules } = await supa
        .from('loan_amortization_schedules')
        .select('id')
        .eq('loan_account_id', loanAcct.id)
        .order('schedule_generated_date', { ascending: false })
        .limit(1)
      if (schedules?.length) {
        const monthStart = `${periodLabel}-01`
        const [y, m] = periodLabel.split('-').map((x: string) => parseInt(x, 10))
        const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
        const { data: schedRows } = await supa
          .from('loan_amortization_rows')
          .select('*')
          .eq('schedule_id', schedules[0].id)
          .eq('row_type', 'payment')
          .gte('row_date', monthStart)
          .lt('row_date', nextMonth)
        if (schedRows?.length) {
          const schedPrincipal = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.principal || 0), 0) * 100) / 100
          const schedInterest = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.interest || 0), 0) * 100) / 100
          amortizationRowId = schedRows[0].id
          const principalDiff = Math.abs(schedPrincipal - principalAmount)
          const interestDiff = Math.abs(schedInterest - interestAmount)
          scheduleComparison = { schedPrincipal, schedInterest, principalDiff, interestDiff }
          if (principalDiff > MISMATCH_TOLERANCE || interestDiff > MISMATCH_TOLERANCE) {
            status = 'needs_attention'
            reviewNotes += ` Mismatch vs. amortization schedule for ${periodLabel}: statement shows principal $${principalAmount.toFixed(2)} / interest $${interestAmount.toFixed(2)}, schedule expects principal $${schedPrincipal.toFixed(2)} / interest $${schedInterest.toFixed(2)}.`
          }
        } else {
          // ── s290 GUARD 3: A COMPARISON THAT DID NOT HAPPEN IS NOT AGREEMENT
          // This is the only cross-check the explicit branch has, and on Funding
          // Circle's August split it found NOTHING: the schedule of that day
          // began at 2026-09-03, so there was no August row and this block was
          // skipped in silence. A reader saw a clean pending_review split and no
          // reason to doubt it. s247's rule -- an unmeasured input must never be
          // walked as though it were a measured zero -- applied to a check
          // rather than to a figure.
          reviewNotes += ` NOT CROSS-CHECKED: the current amortization schedule has no row inside ${periodLabel}, so nothing independent confirms this breakdown.`
        }
      }

      // If the statement also reports a total-due figure and it doesn't match
      // principal+interest, flag it rather than silently drop the discrepancy --
      // total_amount stays principal+interest either way (the invariant this module
      // enforces everywhere: principal_amount + interest_amount = total_amount), the
      // mismatch just becomes a human review item instead of a posted number.
      if (total_amount_due != null) {
        const statedTotal = money(Number(total_amount_due))
        if (Math.abs(statedTotal - totalAmount) > MISMATCH_TOLERANCE) {
          status = 'needs_attention'
          reviewNotes += ` Statement's total due ($${statedTotal.toFixed(2)}) doesn't match principal+interest ($${totalAmount.toFixed(2)}) -- likely escrow/late/other charges not captured; review before posting.`
        }
      }

      const blocked1 = await bookedSplitBlocking(loanAcct.id, periodLabel)
      const { data: splitRow, error: splitErr } = blocked1 ? { data: null, error: null } : await supa
        .from('loan_splits')
        .upsert({
          loan_account_id: loanAcct.id,
          period_label: periodLabel,
          prior_statement_id: prior ? prior.id : null,
          current_statement_id: stmt.id,
          source: 'explicit_split',
          amortization_row_id: amortizationRowId,
          principal_amount: principalAmount,
          interest_amount: interestAmount,
          total_amount: totalAmount,
          status,
          review_notes: reviewNotes,
        }, { onConflict: 'loan_account_id,period_label' })
        .select()
        .single()
      if (splitErr) {
        return new Response(JSON.stringify({ error: 'loan_splits upsert failed', details: splitErr.message, statement: stmt }), { status: 500 })
      }
      split = splitRow
    } else if (prior) {
      const principalPaid = Math.round((Number(prior.principal_balance) - Number(stmt.principal_balance)) * 100) / 100
      const totalDue = stmt.total_amount_due != null ? Number(stmt.total_amount_due) : null
      const interestPaid = totalDue != null ? Math.round((totalDue - principalPaid) * 100) / 100 : null

      if (totalDue && totalDue > 0) {
        const periodLabel = splitPeriod // session 281: statement date, or the caller's stated period

        // 4. Cross-check against an amortization schedule for this loan+period, if one exists.
        let status = 'pending_review'
        let reviewNotes: string | null = null
        let amortizationRowId: string | null = null

        // ── TWO STATEMENTS IN ONE MONTH (session 231) ─────────────────────────
        // period_label is the statement's MONTH, so every statement in a month
        // writes the same key and the last one uploaded wins. That is not a corner
        // case: Ford's portal is pulled twice a month (rate-fit.ts says so in as
        // many words), and all four Ford loans use month labels with 5-8 months
        // carrying multiple statements each.
        //
        // The failure is arrival order, not arithmetic. Upload 08-22 then the older
        // 08-10 and `prior` for the second run is JULY's statement, so the balance
        // has not moved between them: principalPaid = 0, and interestPaid becomes
        // the WHOLE payment. On a $1,180.32 Ford payment that books $0.00 principal
        // and $1,180.32 interest over the correct $1,070.29 / $110.03 -- interest
        // overstated by $1,070.29. The split invariant still holds (0 + 1180.32 =
        // 1180.32), so nothing downstream objects, and it sits one Approve click
        // from Xero. Upload the same two files in the other order and the result is
        // right. Nothing but sequence separates them.
        //
        // Two things are wrong and each is worth refusing on its own:
        //
        //   (a) A period where the balance did not fall, or fell by more than the
        //       payment, is not an ordinary payment period. It may be legitimate
        //       (interest-only, a fee-only month) but it is never something to book
        //       unreviewed.
        //   (b) Overwriting a split that was computed from a WIDER window with one
        //       computed from a narrower or empty one is always a downgrade.
        //
        // Both become needs_attention rather than a silent clean overwrite. The
        // number is still recorded -- a human sees what was computed and why it is
        // suspect, instead of the queue quietly holding a wrong figure.
        const priorGap = daysBetween(prior.statement_date, stmt.statement_date)
        if (principalPaid <= 0) {
          status = 'needs_attention'
          reviewNotes = `The balance did not fall between ${prior.statement_date} and ${stmt.statement_date} (both $${Number(stmt.principal_balance).toFixed(2)}${principalPaid < 0 ? ', it rose' : ''}), but a payment of $${totalDue.toFixed(2)} is stated -- so this computes as $${principalPaid.toFixed(2)} principal and $${(interestPaid ?? 0).toFixed(2)} interest, i.e. effectively all interest. `
            + `That is usually a second statement pulled in the same month rather than a real period: the payment falls outside this ${priorGap}-day window. `
            + `Check whether another statement for ${periodLabel} covers the actual payment before approving this.`
        } else {
          const { data: sameMonthExisting } = await supa
            .from('loan_splits')
            .select('id, status, prior_statement_id, current_statement_id')
            .eq('loan_account_id', loanAcct.id)
            .eq('period_label', periodLabel)
            .maybeSingle()
          if (sameMonthExisting?.prior_statement_id && sameMonthExisting.prior_statement_id !== prior.id) {
            const { data: oldPrior } = await supa.from('loan_statements')
              .select('statement_date').eq('id', sameMonthExisting.prior_statement_id).maybeSingle()
            if (oldPrior?.statement_date && oldPrior.statement_date < prior.statement_date) {
              status = 'needs_attention'
              reviewNotes = `A split for ${periodLabel} already existed, computed from ${oldPrior.statement_date} to its own statement -- a wider window than this one (${prior.statement_date} to ${stmt.statement_date}). `
                + `This is a second statement pulled in the same month, so the two disagree about what ${periodLabel} means. `
                + `The figures here are $${principalPaid.toFixed(2)} principal / $${(interestPaid ?? 0).toFixed(2)} interest; check them against the full month's balance movement before approving.`
            }
          }
        }

        const { data: schedules } = await supa
          .from('loan_amortization_schedules')
          .select('id')
          .eq('loan_account_id', loanAcct.id)
          .order('schedule_generated_date', { ascending: false })
          .limit(1)
        if (schedules?.length) {
          const monthStart = `${periodLabel}-01`
          const [y, m] = periodLabel.split('-').map((x: string) => parseInt(x, 10))
          const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
          const { data: schedRows } = await supa
            .from('loan_amortization_rows')
            .select('*')
            .eq('schedule_id', schedules[0].id)
            .eq('row_type', 'payment')
            .gte('row_date', monthStart)
            .lt('row_date', nextMonth)
          if (schedRows?.length) {
            const schedPrincipal = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.principal || 0), 0) * 100) / 100
            const schedInterest = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.interest || 0), 0) * 100) / 100
            amortizationRowId = schedRows[0].id
            const principalDiff = Math.abs(schedPrincipal - principalPaid)
            const interestDiff = interestPaid != null ? Math.abs(schedInterest - interestPaid) : 0
            scheduleComparison = { schedPrincipal, schedInterest, principalDiff, interestDiff }
            if (principalDiff > MISMATCH_TOLERANCE || interestDiff > MISMATCH_TOLERANCE) {
              status = 'needs_attention'
              reviewNotes = `Statement vs. amortization schedule mismatch for ${periodLabel}: statement shows principal $${principalPaid.toFixed(2)} / interest ${interestPaid != null ? '$' + interestPaid.toFixed(2) : 'n/a'}, schedule expects principal $${schedPrincipal.toFixed(2)} / interest $${schedInterest.toFixed(2)}.`
            }
          }
        }

        const blocked2 = await bookedSplitBlocking(loanAcct.id, periodLabel)
        const { data: splitRow, error: splitErr } = blocked2 ? { data: null, error: null } : await supa
          .from('loan_splits')
          .upsert({
            loan_account_id: loanAcct.id,
            period_label: periodLabel,
            prior_statement_id: prior.id,
            current_statement_id: stmt.id,
            source: 'statement_delta',
            amortization_row_id: amortizationRowId,
            principal_amount: principalPaid,
            interest_amount: interestPaid,
            total_amount: totalDue,
            status,
            review_notes: reviewNotes,
          }, { onConflict: 'loan_account_id,period_label' })
          .select()
          .single()
        if (splitErr) {
          return new Response(JSON.stringify({ error: 'loan_splits upsert failed', details: splitErr.message, statement: stmt }), { status: 500 })
        }
        split = splitRow
      }
    }

    // 3b. Backward-fill (v16, v23). v23 (torture-test BUG-0002 fix): the existence
    // check used to be "does ANY loan_splits row already exist for next period" --
    // that let a Staging Engine schedule projection (source='amortization_schedule',
    // still pending_review -- see staging-next.ts's ensureUpcomingSplit) masquerade
    // as an already-handled period and permanently block the real, statement-backed
    // number from ever being computed on out-of-order/backfilled ingestion. Mirrors
    // the same source+status check ensureUpcomingSplit's rule 4 already uses: only a
    // row that is NOT a still-pending schedule projection counts as "already real."
    let backfilledSplit: any = null
    {
      const { data: nextStmts } = await supa
        .from('loan_statements')
        .select('*')
        .eq('loan_account_id', loanAcct.id)
        .gt('statement_date', statement_date)
        .order('statement_date', { ascending: true })
        .limit(1)
      const next = nextStmts?.[0]
      if (next && next.total_amount_due && Number(next.total_amount_due) > 0) {
        const nextPeriodLabel = next.statement_date.slice(0, 7)
        const { data: existingForNext } = await supa
          .from('loan_splits')
          .select('id, status, source')
          .eq('loan_account_id', loanAcct.id)
          .eq('period_label', nextPeriodLabel)
          .maybeSingle()
        // A schedule-projected placeholder that hasn't been consumed yet is not a
        // real, statement-backed split -- it must not block the real backfilled
        // number from being computed. Any other existing row (already statement_delta,
        // explicit_split, staged, posted, etc.) is real/consumed and still blocks, same
        // as before.
        const isUnconsumedProjection = existingForNext
          && existingForNext.status === 'pending_review'
          && existingForNext.source === 'amortization_schedule'
        if (!existingForNext || isUnconsumedProjection) {
          const principalPaid = Math.round((Number(stmt.principal_balance) - Number(next.principal_balance)) * 100) / 100
          const totalDue = Number(next.total_amount_due)
          const interestPaid = Math.round((totalDue - principalPaid) * 100) / 100

          let status = 'pending_review'
          let reviewNotes: string | null = isUnconsumedProjection
            ? `Backfilled retroactively after the missing ${statement_date} statement was uploaded -- replaces an unconfirmed amortization-schedule projection for this period with a real, statement-backed number.`
            : `Backfilled retroactively after the missing ${statement_date} statement was uploaded -- this period's split couldn't be computed before because no earlier statement existed to diff against.`
          let amortizationRowId: string | null = null
          const { data: schedules } = await supa
            .from('loan_amortization_schedules')
            .select('id')
            .eq('loan_account_id', loanAcct.id)
            .order('schedule_generated_date', { ascending: false })
            .limit(1)
          if (schedules?.length) {
            const monthStart = `${nextPeriodLabel}-01`
            const [y, m] = nextPeriodLabel.split('-').map((x: string) => parseInt(x, 10))
            const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
            const { data: schedRows } = await supa
              .from('loan_amortization_rows')
              .select('*')
              .eq('schedule_id', schedules[0].id)
              .eq('row_type', 'payment')
              .gte('row_date', monthStart)
              .lt('row_date', nextMonth)
            if (schedRows?.length) {
              const schedPrincipal = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.principal || 0), 0) * 100) / 100
              const schedInterest = Math.round(schedRows.reduce((s: number, r: any) => s + Number(r.interest || 0), 0) * 100) / 100
              amortizationRowId = schedRows[0].id
              const principalDiff = Math.abs(schedPrincipal - principalPaid)
              const interestDiff = Math.abs(schedInterest - interestPaid)
              if (principalDiff > MISMATCH_TOLERANCE || interestDiff > MISMATCH_TOLERANCE) {
                status = 'needs_attention'
                reviewNotes = `Backfilled after the missing ${statement_date} statement was uploaded, but doesn't match the amortization schedule for ${nextPeriodLabel}: computed principal $${principalPaid.toFixed(2)} / interest $${interestPaid.toFixed(2)}, schedule expects principal $${schedPrincipal.toFixed(2)} / interest $${schedInterest.toFixed(2)}.`
              }
            }
          }

          const { data: backfillRow, error: backfillErr } = await supa
            .from('loan_splits')
            .upsert({
              loan_account_id: loanAcct.id,
              period_label: nextPeriodLabel,
              prior_statement_id: stmt.id,
              current_statement_id: next.id,
              source: 'statement_delta',
              amortization_row_id: amortizationRowId,
              principal_amount: principalPaid,
              interest_amount: interestPaid,
              total_amount: totalDue,
              status,
              review_notes: reviewNotes,
            }, { onConflict: 'loan_account_id,period_label' })
            .select()
            .single()
          if (backfillErr) {
            backfilledSplit = { error: backfillErr.message }
          } else {
            backfilledSplit = backfillRow
          }
        }
      }
    }

    // 5. Transaction-based splits (v15, extended v17, v20). Runs independently of step
    //    3/4; a statement can have both, either, or neither.
    let splitsCreated: any[] = []
    let footing: any = null          // v23: see the footing check below
    let skippedExisting = 0
    let skippedAlreadyInXero: any[] = []
    let xeroCheckError: string | null = null
    let directSplitPairs: any[] = []
    if (transactions && ((transactions.payments?.length || 0) + (transactions.fees?.length || 0) > 0)) {
      const payments = Array.isArray(transactions.payments) ? transactions.payments : []
      const fees = Array.isArray(transactions.fees) ? transactions.fees : []
      const candidateDates = Array.from(new Set([...payments.map((p: any) => p.date), ...fees.map((f: any) => f.date)]))

      const { data: existingSplits, error: existingErr } = await supa
        .from('loan_splits')
        .select('period_label')
        .eq('loan_account_id', loanAcct.id)
        .in('period_label', candidateDates)
      if (existingErr) {
        return new Response(JSON.stringify({ error: 'Could not check for existing splits before generating new ones', details: existingErr.message, statement: stmt, split }), { status: 500 })
      }
      const existingLabels = new Set((existingSplits || []).map((s: any) => s.period_label))

      // Unchanged skip-counting semantics from v19: count a candidate as "skipped
      // existing" only if it has a date+amount AND that date already has a row.
      for (const p of payments) if (p?.date && p.amount != null && existingLabels.has(p.date)) skippedExisting++
      for (const f of fees) if (f?.date && f.amount != null && existingLabels.has(f.date)) skippedExisting++

      const feeCandidates = fees.filter((f: any) => f?.date && f.amount != null && !existingLabels.has(f.date))
      const paymentCandidates = payments.filter((p: any) => p?.date && p.amount != null && !existingLabels.has(p.date))

      // v17: pull the live Xero window ONCE for every fee candidate not already
      // filtered out by existingLabels, so a duplicate already sitting in Xero
      // (embedded on a bank transaction, or covered by a separate reallocation
      // journal) never gets a redundant pending row. See the v19 header note on
      // fetchLiveXeroWindow for why this MUST be scoped to the loan's own bank
      // account, not date-only -- an unscoped query silently truncates and misses
      // real matches. Scoped to fee candidates only (payments carry $0 interest --
      // nothing to duplicate).
      let xero: { bt: any[], mj: any[], accountCode: string } | null = null
      if (feeCandidates.length && loanAcct.xero_account_code) {
        try {
          const dates = feeCandidates.map((f: any) => f.date).sort()
          xero = await fetchLiveXeroWindow(loanAcct.xero_account_code, loanAcct.xero_bank_account_id ?? null, dates[0], dates[dates.length - 1])
        } catch (e) {
          // Never let a Xero hiccup silently drop a genuine gap -- fall back to
          // creating every fee candidate (the v15 behavior) and say so plainly.
          xeroCheckError = String((e as any)?.message || e)
        }
      }

      // v18: run the single-fee check for every candidate first, then run the
      // lump-sum check against whatever's left over -- a fee already caught by the
      // single-fee check is excluded from the lump-sum window search (it's already
      // accounted for, and leaving it in could let it get double-claimed).
      let lumpMatches = new Map<string, { via: string, id: string }>()
      const singleMatchedDates = new Set<string>()
      if (xero) {
        for (const f of feeCandidates) {
          if (feeAlreadyInXero(money(Number(f.amount)), xero).matched) singleMatchedDates.add(f.date)
        }
        lumpMatches = findLumpSumMatches(
          feeCandidates.map((f: any) => ({ date: f.date, amount: money(Number(f.amount)) })),
          xero,
          singleMatchedDates,
        )
      }

      // Fees genuinely new: past existingLabels AND not already reflected live in
      // Xero (either check above). Records skippedAlreadyInXero along the way --
      // this replaces v19's inline check inside the fee row-building loop with the
      // same logic, computed once up front so v20's pairing step (below) has a
      // clean "eligible to pair or become its own row" list to work from.
      const genuinelyNewFees: any[] = []
      for (const f of feeCandidates) {
        if (xero) {
          if (singleMatchedDates.has(f.date)) {
            const check = feeAlreadyInXero(money(Number(f.amount)), xero)
            skippedAlreadyInXero.push({ date: f.date, amount: money(Number(f.amount)), matched_via: check.via, matched_date: check.date })
            continue
          }
          const lump = lumpMatches.get(f.date)
          if (lump) {
            skippedAlreadyInXero.push({ date: f.date, amount: money(Number(f.amount)), matched_via: lump.via, matched_journal_id: lump.id })
            continue
          }
        }
        genuinelyNewFees.push(f)
      }
      // v23: which fee dates Xero already holds. Used ONLY to decide a paired
      // row's status -- never its shape. See the pairing note below.
      const alreadyInXeroDates = new Set(skippedAlreadyInXero.map((x: any) => String(x.date)))

      // v20 (session 220): DIRECT-SPLIT PAIRING. For direct_split_enabled loans, pair
      // each genuinely-new fee with its nearest not-yet-claimed payment candidate
      // within +/-DIRECT_SPLIT_PAIR_WINDOW_DAYS, closest date wins. See the version
      // note above for the full "why" -- short version: this produces the single
      // combined loan_splits row (both principal and interest nonzero) that
      // loan-xero-post's v24 direct-split matching code actually needs, instead of
      // the two separate rows that used to make that matching code unreachable.
      // A tie or no in-window candidate leaves everything unpaired, falling through
      // to the original separate-row behavior below. direct_split_enabled = false
      // (every loan except Rapid as of this version) skips this block entirely.
      // Keyed by IDENTITY, not by date. Sets of date strings cannot tell two
      // events on one day apart, and Rapid charges draw fees -- a $4,000 draw
      // fee landing on the same day as the weekly fee meant the second one
      // matched pairedFeeDates.has(f.date), was treated as already consumed,
      // and was DROPPED: $4,000 of interest expense that never reached the
      // books, silently. No pair of same-day events exists in Rapid's history
      // today, so this has not fired; it was reachable and it lost money when
      // it did. Found by testing the arithmetic against the real statement
      // rather than by reading the block.
      const claimedPayments = new Set<any>()
      const pairedFees = new Set<any>()
      const pairs: { fee: any, payment: any }[] = []
      // v21 (session 241, David): "learn how to ingest Rapid once and for all.
      // The interest is shown as a fee. To calculate the principal, deduct the
      // interest/fee portion from the PAYMENT."
      //
      // That is exactly what the block below has computed since v20 --
      // principal = payment - fee, interest = fee -- and it has never run for
      // Rapid, because it was gated on direct_split_enabled, which is FALSE on
      // Rapid Credit Line. Machinery written for this lender, tested against
      // this lender's real PDF, switched off for this lender. Every statement
      // since has landed as two rows: a payment booked entirely to principal
      // and a separate net-zero reclass.
      //
      // The gate was the wrong question. direct_split_enabled is a decision
      // about how we POST to Xero. Whether a fee and a payment are one economic
      // event is a fact about how the LENDER works, and it is true whatever we
      // do downstream. Rapid capitalises the weekly fee into the balance and
      // then takes the full payment against it -- visible in its own portal
      // figures, which go UP by the fee and DOWN by the payment:
      //
      //     2026-07-07  61,962.76   <- payment day
      //     2026-07-13  62,516.85   <- +554.09, the fee capitalised
      //     2026-07-14  60,447.96   <- -2,068.89, the payment
      //
      //     net for the week = 2,068.89 - 554.09 = 1,514.80, to the cent.
      //
      // So the two are separated by their own flag now, and the pairing runs on
      // the fact rather than on the posting preference.
      // ── v23 (session 273): TWO CORRECTIONS TO THE PAIRING, BOTH FOUND ON RAPID'S
      //     REAL AUGUST. Neither changes v21's decision -- David's "deduct the
      //     interest/fee portion from the PAYMENT" is still exactly what a pair
      //     computes. They change WHEN a pair is allowed to form.
      //
      // (a) A PAIR MAY NEVER STRADDLE A MONTH BOUNDARY.
      //     A combined row is dated on the PAYMENT, so pairing the 2026-08-31 fee
      //     ($457.14) with the 2026-09-01 payment moves that fee into September and
      //     August's books never see it. That is the same defect as session 272's
      //     transposition -- money recorded in the wrong period because two dates a
      //     day apart were treated as one event -- and on a month end it is the
      //     difference between a close that ties and one that does not.
      //     Within a month the day does not matter and pairing is right; across one
      //     it always matters, so the two events go back to being two rows.
      //
      // (b) A FEE ALREADY IN XERO IS STILL PART OF ITS PAYMENT.
      //     `genuinelyNewFees` exists to stop us creating a DUPLICATE Xero entry.
      //     It was also, silently, deciding the economic SHAPE of the split: a fee
      //     filtered out there could never pair, so its payment fell through to the
      //     "no fee same-day" branch and booked the whole amount to principal.
      //     Rapid's 2026-08-25 is exactly that -- Xero holds one net entry of
      //     $1,597.47 (payment less the 08/24 fee) while our split claimed $2,068.89
      //     of principal, a $471.42 disagreement with our own ledger.
      //     "Already in Xero" is a fact about POSTING. Whether a fee and a payment
      //     are one economic event is a fact about the LENDER, true either way --
      //     the same distinction v21 drew when it stopped gating on
      //     direct_split_enabled. So pairing now runs over every fee candidate, and
      //     what Xero already holds decides the row's STATUS, not its shape.
      // The rule itself lives in _shared/statement-split-shape.ts so it can be
      // tested against real figures without a Supabase or a Xero in the room.
      if (loanAcct.direct_split_enabled || loanAcct.interest_arrives_as_fee) {
        const paired = pairFeesToPayments(feeCandidates, paymentCandidates, DIRECT_SPLIT_PAIR_WINDOW_DAYS)
        for (const pr of paired.pairs) {
          claimedPayments.add(pr.payment)
          pairedFees.add(pr.fee)
          pairs.push({ fee: pr.fee, payment: pr.payment, feeInXero: alreadyInXeroDates.has(pr.fee.date) ? pr.fee.date : null })
        }
      }
      directSplitPairs = pairs.map(pr => ({
        fee_date: pr.fee.date,
        payment_date: pr.payment.date,
        principal: money(Number(pr.payment.amount) - Number(pr.fee.amount)),
        interest: money(Number(pr.fee.amount)),
        total: money(Number(pr.payment.amount)),
      }))

      const rows: any[] = []
      for (const p of paymentCandidates) {
        if (claimedPayments.has(p)) continue // consumed by a pair below
        rows.push({
          loan_account_id: loanAcct.id,
          period_label: p.date,
          current_statement_id: stmt.id,
          source: 'statement_delta',
          principal_amount: money(Number(p.amount)),
          interest_amount: 0,
          total_amount: money(Number(p.amount)),
          status: 'pending_review',
          review_notes: `Auto-generated from uploaded statement's transaction detail (${statement_date}) -- weekly payment, no fee same-day.`,
        })
      }
      for (const f of genuinelyNewFees) {
        if (pairedFees.has(f)) continue // consumed by a pair below
        rows.push({
          loan_account_id: loanAcct.id,
          period_label: f.date,
          current_statement_id: stmt.id,
          source: 'statement_delta',
          principal_amount: money(-Number(f.amount)),
          interest_amount: money(Number(f.amount)),
          total_amount: 0,
          status: 'pending_review',
          review_notes: `Auto-generated from uploaded statement's transaction detail (${statement_date}) -- fee reclassified from principal to interest, net zero.`,
        })
      }
      for (const pr of pairs) {
        const net = money(Number(pr.payment.amount) - Number(pr.fee.amount))
        // v23(b): the fee is already in Xero, so this event may already be booked
        // there in full -- Rapid books it as ONE net line. MEASURED, not assumed:
        // ask Xero whether it holds the NET. Only then is the row already_in_xero.
        // If Xero has the fee but not the net, the payment half may still be
        // unposted, and claiming otherwise would leave a real payment permanently
        // unbooked -- a silent omission, which is worse than a duplicate we refuse.
        const netInXero = !!(pr.feeInXero && xero && feeAlreadyInXero(net, xero).matched)
        rows.push({
          loan_account_id: loanAcct.id,
          period_label: pr.payment.date,
          current_statement_id: stmt.id,
          source: 'statement_delta',
          principal_amount: net,
          interest_amount: money(Number(pr.fee.amount)),
          total_amount: money(Number(pr.payment.amount)),
          status: netInXero ? 'already_in_xero' : 'pending_review',
          review_notes: `Auto-generated, one row per payment: this lender bills its interest as a fee, so principal is the payment less the fee. Fee dated ${pr.fee.date} ($${money(Number(pr.fee.amount)).toFixed(2)}) paired with the payment dated ${pr.payment.date} ($${money(Number(pr.payment.amount)).toFixed(2)}), within the +/-${DIRECT_SPLIT_PAIR_WINDOW_DAYS}-day window and inside the same month. Principal $${net.toFixed(2)} = payment $${money(Number(pr.payment.amount)).toFixed(2)} - fee $${money(Number(pr.fee.amount)).toFixed(2)}.`
            + (pr.feeInXero
              ? (netInXero
                ? ` Xero already carries this event as a single net line of $${net.toFixed(2)}, so nothing is posted from here.`
                : ` Xero already carries the ${pr.fee.date} fee, but no net line of $${net.toFixed(2)} was found -- review before posting so the fee half is not booked twice.`)
              : ''),
        })
      }

      // ══ v23 (session 273): A DERIVED SPLIT SET MUST FOOT TO ITS OWN STATEMENTS ══
      //
      // David, on Rapid: "I keep uploading the transactions to date but they don't
      // stick." They stuck. What did not happen is anyone checking that they added
      // up. The 2026-09-02 upload derived three splits from two statements
      // $4,792.62 apart -- and those splits claimed $5,721.18 of principal. It
      // invented $928.56, exactly the two Balance Fees it had not turned into rows,
      // and nothing anywhere noticed for a month.
      //
      // THE CHECK IS THE DEFINITION OF THE SOURCE. `statement_delta` means "the
      // difference between two lender balances". If the rows we derive do not sum
      // to that difference, they are not a statement delta, whatever the column
      // says. This is the module's own "measured, never derived" rule applied to
      // the ingest: the balance movement is MEASURED from the lender's two figures,
      // and the rows must match it rather than being trusted to.
      //
      // WHAT IT DOES WHEN IT FAILS. Not a refusal -- refusing would throw away a
      // parse that is mostly right and leave the month with nothing. The rows land
      // as `needs_attention` instead of `pending_review`, which keeps them out of
      // any bulk approval AND out of the roll-back walk (ROLLBACK_BLOCKING_STATUSES),
      // so an unfooted parse can never quietly anchor a close. The shortfall is
      // named on every row and returned to the caller.
      //
      // The window is (prior anchor, this statement]. Splits already on file inside
      // it count toward the total -- otherwise a second upload covering the same
      // weeks would always look short by everything the first one already booked.
      {
        const { data: priorRows } = await supa
          .from('loan_statements')
          .select('statement_date, principal_balance')
          .eq('loan_account_id', loanAcct.id)
          .lt('statement_date', statement_date)
          .not('principal_balance', 'is', null)
          .order('statement_date', { ascending: false })
          .limit(1)
        const prior = (priorRows || [])[0] || null
        if (prior && stmt?.principal_balance != null) {
          const { data: inWindow } = await supa
            .from('loan_splits')
            .select('period_label, principal_amount, status')
            .eq('loan_account_id', loanAcct.id)
            .gt('period_label', String(prior.statement_date))
            .lte('period_label', String(statement_date))
          const onFile = (inWindow || [])
            .filter((r: any) => String(r.status) !== 'voided')
            .reduce((n: number, r: any) => n + Number(r.principal_amount || 0), 0)
          const fromThisUpload = rows.reduce((n: number, r: any) => n + Number(r.principal_amount || 0), 0)
          footing = footingCheck({
            openingBalance: Number(prior.principal_balance), closingBalance: Number(stmt.principal_balance),
            from: String(prior.statement_date), to: String(statement_date),
            principalOnFile: onFile, principalFromThisUpload: fromThisUpload,
          })
          if (!footing.foots) {
            const why = `This upload's rows do not foot to the lender's own balances. Between ${footing.from} ($${footing.opening_balance.toFixed(2)}) and ${footing.to} ($${footing.closing_balance.toFixed(2)}) the balance moved $${footing.lender_movement.toFixed(2)}, and the splits covering that window account for $${footing.accounted.toFixed(2)} -- a difference of $${footing.gap.toFixed(2)}. Most often that is a fee in the statement's Fees/Adjustments table that did not become a row. Held for review rather than posted.`
            for (const r of rows) {
              r.status = 'needs_attention'
              r.review_notes = `${r.review_notes} ${why}`
            }
          }
        }
      }

      // ══ v23: AND THE SAME ARITHMETIC PROVES THE BALANCE BASIS ═══════════════
      //
      // A statement whose `balance_basis` is 'unknown' is excluded from every
      // lender comparison in this module, by design -- and the column DEFAULTS to
      // 'unknown', so a caller that simply does not mention it produces a document
      // that lands, looks filed, and is invisible. That is what David was hitting:
      // three uploads of the same Rapid statement, every one of them stored, none
      // of them used, the close band quietly falling back to a figure from twenty
      // days earlier.
      //
      // The schedule importer already solved this and said so in as many words:
      // "the balance-continuity check that verified this parse IS the definition of
      // a principal-only balance". The identical argument holds here. If the
      // lender's own balance moved by exactly the payments less the fees we parsed,
      // then that balance is a current outstanding figure -- it cannot be a
      // total-payback number, because a payback figure does not move by the fee.
      // The parse has PROVEN the basis rather than being asked to assume it.
      //
      // Only ever upgrades 'unknown', never overwrites a basis someone recorded
      // deliberately, and never fires unless the footing check actually passed.
      if (footing && basisProvenBy(footing, stmt?.balance_basis) && stmt?.id) {
        const { data: proved } = await supa
          .from('loan_statements')
          .update({ balance_basis: 'principal_only' })
          .eq('id', stmt.id)
          .eq('balance_basis', 'unknown')
          .select()
          .maybeSingle()
        if (proved) { stmt.balance_basis = 'principal_only'; footing.basis_proved = true }
      }

      if (rows.length) {
        // INSERT only, never upsert -- a period that already has a split (pending
        // OR posted) was already filtered out above by the existingLabels check.
        // This is deliberate: it must be structurally impossible for a re-upload
        // to silently touch a row that's already been reviewed or posted.
        const { data: inserted, error: insertErr } = await supa
          .from('loan_splits')
          .insert(rows)
          .select()
        if (insertErr) {
          return new Response(JSON.stringify({ error: 'loan_splits insert failed (transaction-based)', details: insertErr.message, statement: stmt, split }), { status: 500 })
        }
        splitsCreated = inserted || []
      }
    }

    // ── Re-derive, because a new anchor supersedes the projection ──────────
    // A derived schedule is only ever as good as the statement it was anchored
    // to. A newer lender balance is strictly better evidence -- it may also carry
    // a rate change (4140 changed rate for eleven months in 2024 and changed
    // back), which only a re-fit will notice. No-op on lender-issued schedules,
    // and it can never fail this request: storing the statement is the primary
    // job and has already succeeded.
    let rederived: any = { skipped: 'not a real lender statement' }
    if (REAL_SOURCES.includes(String(stmt?.source ?? ''))) {
      rederived = await rederiveIfDerived(supa, loanAcct.id, `new lender statement dated ${stmt.statement_date}`)
    }

    return new Response(JSON.stringify({
      ok: true,
      loan_account: loanAcct,
      statement: stmt,
      rederived,
      split,
      schedule_comparison: scheduleComparison,
      splits_created: splitsCreated,
      splits_skipped_existing: skippedExisting,
      splits_skipped_already_booked: splitsSkippedBooked.length ? splitsSkippedBooked : undefined,
      splits_skipped_already_in_xero: skippedAlreadyInXero,
      xero_check_error: xeroCheckError,
      direct_split_pairs: directSplitPairs,
      // v23: whether the rows this upload derived actually add up to the lender's
      // own balance movement, and whether that arithmetic proved the balance basis.
      // Both are on the response so the uploader can SAY so rather than the caller
      // having to notice a silence.
      split_footing: footing,
      backfilled_split: backfilledSplit,
      note: (split || splitsCreated.length || (backfilledSplit && !backfilledSplit.error))
        ? undefined
        : (prior
          ? 'No total_amount_due on this statement and no transaction detail produced a new split -- nothing due this period, no split computed.'
          : 'No prior statement found -- this is the first pulled statement for this loan, nothing to diff yet.'),
    }), { headers: { 'Content-Type': 'application/json' } })
  } catch (err) {
    return new Response(JSON.stringify({ error: String((err as any)?.message || err) }), { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const res = await handleRequest(req)
  const mergedHeaders = new Headers(res.headers)
  for (const [k, v] of Object.entries(cors)) mergedHeaders.set(k, v)
  if (!mergedHeaders.has('Content-Type')) mergedHeaders.set('Content-Type', 'application/json')
  return new Response(res.body, { status: res.status, headers: mergedHeaders })
})
