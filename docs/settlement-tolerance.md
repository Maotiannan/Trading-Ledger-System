# USD settlement tolerance

Settings > Finance uses the liable customer's current management branch. The
viewer, receipt creator and invoice operator do not set the limit. A level-one
administrator manages the global default and each level-two branch; a level-two
administrator manages only their own branch. Other Ledger accounts see their
effective range, never a branch picker or change history. Resetting an override
restores inheritance. This configuration is independent of receipt matching
and SWIFT fees.

The default inclusive range is USD [-5.00, 5.00]. The minimum must be between
-40 and 0 and the maximum between 0 and 40, with at most two decimal places.
[0, 0] disables rounding. A balance outside the interval is retained in full.
For [-10, 1], 1.00 short and 10.00 over qualify; 1.01 short and 10.01 over do not.

## Sources and evidence

- Raw due is the billed share less effective receipts and applied allocations.
  Positive means short; a remaining usable deposit is tested as a negative
  amount. Test each relocation separately, even for two lots transferred
  to the same customer. A lot with no payment cannot qualify. Outstanding
  totals sum positive balances only, not surplus on other buyers or orders.
- A full relocation moves the original liability, not cash plus displayed
  balance. An inherited funded receipt counts only its application to this
  order. A top-up replaces the earlier adjustment before any new excess
  can become available. Transfers and reversals preview the policy of the
  resulting owner; a changed policy invalidates a pending confirmation.
  Excess is bound to the receipt and the lots it actually closed. Adding
  another lot or reusing an invoice number cannot free an old adjustment.
- A funded deposit needs actual applied use. Only that credit's unused
  remainder can close. A zero-price legacy pool needs completed usage of the
  specific source receipt; a second unused deposit stays available. Unmatched
  payments are not rounding. Pending signatures, reservations, unresolved
  ownership and open reviews cannot create new settlements.
- Business balance is raw due minus the signed order adjustment. A credit
  adjustment reduces spendable credit, not received income. An attributed
  excess already excluded from due is excluded from matching, not subtracted
  from the invoice twice. The invoice export separates cash, raw balance,
  business balance and rounding. Historical records show Rounding Adjustment.
- Only the final effective contribution closing a share is Final (Full for
  a single payment). Earlier contributions are Initial then Standard.
  The server verifies the classification, adjustment and resulting balance
  when signing. A receipt may close one lot while leaving another unpaid.
  Forecasts do not post money. The original receipt's payment history uses
  the received amount and its simultaneous applications, not the credit
  left after later transfers. Preserve signed artifacts, receipt numbers
  and the unadjusted order balance cache.

GET `/api/settings?view=settlement` returns scoped limits and authorized history.
POST `/api/settings` uses `action: "settlement-preview"`, a `branchId` (null for
global), and `minimum` + `maximum` or `reset: true` for a branch. Review count,
shortfall and excess separately. Repeat with `action: "settlement-save"` and
the exact `revision` from preview. Changed inputs require a fresh review.
The financial mutex serializes saves and cash decisions; an audit failure
rolls back the setting and the adjustments.

Settings or hierarchy changes can settle open items, never reopen a posted
decision. A change to actual payment, bill, allocation or liability recomputes
only affected claims; obsolete decisions are reversed, not deleted. Stored
evidence includes the receipt, signed delta, prior owner/branch, limits and
payment basis. The original signed image, cash, orders and allocations are not
rewritten to make an equation balance.

## Integration and release

Existing MuCont v2/v3 frozen plan amounts and hashes retain their cash
semantics. The source available to a preview or reservation excludes settled
credit; regenerating an unchanged settled shortfall does not spend new credit
to fill that gap. An older preview cannot reserve a changed source. Never
increase paid cash or change the total of an existing signed plan.

Use the [recovery procedure](backup/muledger-local-backup.md) before migration.
Only the pinned application image carries the offline history command.
With writers drained and the new schema present, run
`node settlement-history.cjs preview` against the isolated recovered point,
review source counts, shortfall and excess, apply there with
`node settlement-history.cjs apply <revision>`, and require a second preview
with no remaining candidates. Compare the production preview to the rehearsal
at the same point before applying. Never provide a database URL on the command
line. Never retry an uncertain write: check active counts, the approved
revision and remaining candidates first. No public migration endpoint exists.
Keep every posted decision and its reversals when recovering or rolling
forward. Do not downgrade to a reader that could release closed funds.
