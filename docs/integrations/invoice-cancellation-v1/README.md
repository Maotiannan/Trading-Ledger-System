# invoice-cancellation-v1

Synthetic [vectors](fixtures.json). JSON only. Never log credentials or payloads.
POST /api/integrations/mucont/v1/invoice-cancellations/{preview,commit}
with the existing invoice receive Bearer and X-Staff-Session. No browser cookies.
actorAccountId is the authenticated **Ledger user ID** from the staff snapshot,
not the local operator ID. Require a current dual-site level 1/2 ADMIN with
invoice and finance read/write, customer read and complete managed scope.
Persist the local actor mapping and intent before commit, not the session.
Use the same principal with a fresh session if needed.

Use exactly preview or commit in the fixture. IDs are nonempty strings (up to
128 chars), publicationSequence a positive integer, hashes lowercase SHA-256.
payloadHash = invoicePayloadHash on the entire original accepted generation
(V2/V3 include the plan, snapshot and customerSnapshots), not financialHash.
Recursively sort object keys as JS localeCompare (the fixed protocol keys
are ASCII camelCase), preserve arrays, nulls, money strings, original timestamps
and Unicode. Compact JSON.stringify UTF-8 without BOM/newline. For these
schemas Python json.dumps(payload, sort_keys=True, ensure_ascii=False,
separators=(',', ':')) matches; test all three vectors. Never reconstruct a
payload from mutable rows.

HTTP 200 echoes the six preview keys plus status, reasonCodes, ledgerRevision
and receiptId. READY is preview only. Send that ledgerRevision unchanged as
expectedRevision. Only a matching CANCELLED with nonempty receiptId and
matching ledgerRevision authorizes finishing the original delete. Replay the
identical commit after any uncertain outcome. A changed request or revision
is not a replay. BLOCKED, malformed or missing replies and all non-200s
(including 401/403, 409, 422 and 503) never authorize deletion. Retain the
source and intent on uncertainty. No implicit action for missing capabilities.

GET /integrations/muledger/invoices/{batchId}/deletion-evidence uses the
existing invoice read credential. Return exactly evidence, with sourceState
PRESENT, DELETED or UNKNOWN, publication object or null and deletionAuditId
or null. Only an immutable confirmed DELETED with no live batch, original
audit and matching applied publication can authorize historical recovery.
Missing sources, drafts, other batches with the same invoice number, stale
metadata and 404 are not deletion evidence. Do not restore deleted batch IDs.

POST /api/integrations/mucont/v1/invoice-cancellations/receipt uses exactly
the original commit body (including the original actorAccountId) and the same
service credential. A different currently authorized whole-invoice administrator
may supply their own live staff session **only here**. The endpoint never commits
or changes an intent. Only the exact existing cancelled response proves success;
no match is not permission to delete. Re-check local authority before finishing.

Before confirmation, show READY.ledgerInvoiceNo (the current local number,
possibly renamed) and READY.receivableAmount (current USD decimal with two
fractional digits). Confirm that exact requestId and ledgerRevision, never
auto-preview a replacement. A matching BLOCKED **commit** is definitive: the
request cannot subsequently commit. Return to editing and use a fresh requestId
for a new preview. A timeout or NO_RECEIPT read is not a refusal: keep the
original intent frozen until a definitive outcome.

Only commitBlocked (the six matching identifiers, ledgerRevision equal to
expectedRevision and null receiptId) from commit authorizes ending the
failed request. The refusal is durable. Preview blocked and receipt noReceipt
have null ledgerRevision. Unknown identity or incomplete evidence at commit,
credential failures and infrastructure errors are non-200 and inconclusive.

Paid preview extension (paidReady): READY alone may add depositReturnAmount
and unassociatedReturnAmount, always together as nonnegative USD strings with
two decimal places. Missing **both** means legacy zero-return preview. Never
interpret malformed/partial amounts as zero. Display and sign these exact
amounts with the intent, including on resume. The former includes only
allocations released on this target plus unconverted deposits; the latter
contains ordinary unallocated receipts. Neither is new income or a cash
refund. Preserve receipt IDs, files, transferred credit owners and other uses.
Ledger binds the payment breakdown into ledgerRevision and rechecks under
the financial lock. Changed funds require a new preview after definitive
refusal. CANCELLED and BLOCKED response shapes are unchanged.
