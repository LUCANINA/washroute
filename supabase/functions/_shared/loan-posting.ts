// ─────────────────────────────────────────────────────────────────────────────
// loan-posting.ts — THE switch for every loan WRITE to Xero (session 375).
//
// David, 2026-12-04: "turn off this manual post feature" — all loan writes.
// WashRoute became a read-only advisor for loans: Loan check (loan-check) lists
// what is right, what is wrong and the exact entry to make; a person makes it in
// Xero. Nothing here posts, stages, reverts, unstages or attaches.
//
// Why read-only: an approval card for a payment the bookkeeper had ALREADY split
// in Xero would post a second entry. Four such cards were live the day this was
// switched off. Advice cannot double-post; a button can.
//
// Still allowed (they write nothing to Xero): previews (confirm:false), marking a
// split already-handled-in-Xero (our own row only), the stage sweep (reads Xero,
// updates our rows), every analysis/read path.
//
// To turn writes back on: set this true, redeploy loan-xero-post and
// loan-find-difference, and restore the dashboard (LOAN_WRITES_ENABLED there).
// Do it deliberately — that is the point of it being a constant and not a setting.
// ─────────────────────────────────────────────────────────────────────────────
export const LOAN_XERO_WRITES_ENABLED = false

export const LOAN_WRITES_OFF_MESSAGE =
  'Posting loans to Xero is turned off: WashRoute is read-only for loans. ' +
  'Use Bookkeeping › Loan check for the exact entry, and make it in Xero. Nothing was posted.'
