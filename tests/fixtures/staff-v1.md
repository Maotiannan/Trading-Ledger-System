# staff.v1

Cont signs in locally. Only its backend sends JSON over HTTPS with the existing service bearer.
POST login without X-Staff-Session (Ledger email and password, no user ID) returns the same
session envelope as exchange. POST password requires X-Staff-Session and only oldPassword
and newPassword (at least 8 characters). On success discard all local credentials for
this account and require sign-in again. Both sites reject old versions. Ordinary logout
affects only the local session; never forward a Ledger cookie or send the user to Ledger.
Cont must check browser origin/CSRF, throttle trusted client sources and never log bodies,
cookies, bearer, handles or validation input. Server calls omit Origin, Cookie, Sec-Fetch-Site
and query parameters. Responses are no-store. Per-process throttling uses Ledger login
settings with separate normalized account and password-change user buckets, not proxy IP.

Errors are {error:{code}}: 400 INVALID_REQUEST / INVALID_OLD_PASSWORD, 401 AUTH_REQUIRED
(bad login or expired password-change session), 403 ACCESS_DENIED, 429 RATE_LIMITED,
503 UNAVAILABLE. No fallback to shared login or local passwords.

Legacy browser compatibility only: Cont creates a random single-use state and verifier stored against a host-only login attempt; redirect to Ledger GET authorize as in the fixture. No return URL input. Ledger authenticates locally (including Cont-only), then redirects only to the configured absolute Cont callback (fixed path /platform/auth/staff/callback). Cont verifies state before exchanging the code (60 seconds, single use, S256); never send verifier or session in URLs. Strip callback query immediately; no third-party subresources. A cancelled/denied request returns error + original state. Password changes open Ledger /staff/password at top level with no password passing through Cont. No shared cookie domain. Access to the Ledger app requires ledgerAccess, not merely a valid SSO cookie.

Server: paths relative to backchannel.base; POST JSON, bare responses, no cache. Dedicated service bearer plus X-Staff-Session for employee operations unless explicitly specified below. The session is a random handle stored server-side only; the browser holds only the local site's HttpOnly Secure session cookie. Introspect before every operation, including download, delivery and background execution; fail closed on unknown version, unavailable authority, expired session, 401, 403 or missing capability. Logout accepts only {} and the service bearer plus X-Staff-Session. Revoke the local session first. Retry remote revocation on transport failure or 503, without introspecting first. A well-formed handle returns 200 {revoked:true} even when expired, disabled, already revoked or absent; no other handle is affected. Password/reset, disablement, changed grants or role invalidate old versions. Never authorize by email, generic service identity or caller-supplied user ID.

### Personal API delegation

- Use HTTPS and the staff service Bearer for every call. No cookies, browser headers, query, redirect, cached authority, or fallback to service-only access. See `backchannel.delegationCreate`, `delegation` and `delegationRevoke` in [the synthetic fixture](staff-v1.json). Its fixed date illustrates syntax: replace it with a future instant within 365 days for a live test.
- POST `delegationCreate` with the owner's current X-Staff-Session and exactly `{keyId,proofHash,expiresAt}`. All active Cont staff may self-issue. Cont generates a unique 32 lowercase hex keyId and derives a dedicated 43-character base64url proof from the personal key. proofHash = lowercase hex SHA-256 of those ASCII characters, not decoded bytes. Never transmit the personal key. UTC seconds only, e.g. `2030-01-01T00:00:00Z`. Success: 200 `{keyId,userId,sessionVersion,expiresAt}`, exact expiry, no renewal. Identical live retries are idempotent; changed owner, version, hash or expiry and revoked references are refused.
- Replace the session header with `X-Staff-Delegation: <keyId>.<proof>` only for POST `introspect` ({}), `customers` and `customerDetail`. Existing snapshot and customer shapes; canWriteCredit is always false for a delegation. Never interpret snapshot features as a delegation to another Ledger operation. Enforce the key's own narrower grants in Cont. Both headers together are invalid. No login, exchange, password, logout, directory, financial, write or delegation management via proof. Do not log credentials, hashes, raw headers or request bodies.
- Every call checks the live account, version, Cont access, expiry and current hierarchy/visibility. Session logout/expiry does not cancel a delegation. Password change/reset, disablement and changed account grants invalidate it; re-enabling the account does not undo a version change. POST `delegationRevoke` with a live owner or level-1 admin session and only `{keyId}`. Stop local use first. An existing authorized reference, including an already revoked one, returns 200 `{revoked:true}`. Unknown or unauthorized IDs return 403. Retry uncertain revocations with fresh authorization; never persist an employee session for retries. Invalid input 400, denied or expired authority 403, unavailable 503. No automatic reissue.

### Scope and directory

Roles ADMIN (level 1 global, 2 branch), SALES (3), USER (4). ownerVisibleIds = self + descendants, never ancestors. ancestorIds is separate. branchIdsByOwner maps owner ID to its level-2 branch (direct children of root without one use their own subtree). Only use for authorization server-side; missing owner falls back to immutable creator, unresolved denies. directoryRevision is an opaque digest; refresh on changes. directory lists only userId, displayName, eligible; search optional, disabled or non-Cont users ineligible. No financial grants from contAccess.

Resources: productCategory, factory, piTemplate, contractTemplate, packingTemplate, letterhead, seal (default ALL); product, customer, pi, contract, packing, worklist, shipment, invoice, billOfLading, finance (default OWNER_UP). Features: <resource>.read, .write, .issue (explicit effective list; not implied by read). finance also requires ledgerAccess. A visibility rule keyed by resource has global and optional branches map keyed by target branch ID. ADMIN_ONLY = level 1 or level 2 for target branch; OWNER_UP = viewer.ownerVisibleIds contains owner; TREE = OWNER_UP or viewer.ancestorIds contains owner; BRANCH = same branch or level 1; ALL = all eligible staff. Apply global AND target owner's branch rule, not viewer branch. Owner-authorized explicit shares are resource-local exceptions, never recursive. File follows parent. No broadening of write/issue rights via visibility. Share recipients get the explicit worklist exception only, not product, buyer or finance details.

Customers: POST customers, exactly one of customerIds (1..200 stable IDs) or search (string incl empty) with optional limit 1..100 default 25, cursor from nextCursor. Ordered by ID. Return only accessible rows, no denied/missing distinction. Never bind by display value. Handover: Cont paths relative to its configured service base, no extra /api in the relative path. Dedicated Ledger→Cont bearer; Cont revalidates via POST handoverAuthority (service only, no staff handle; verify actor scope + both targets, compare directoryRevision). No user-controlled actor. Idempotent preview/execute/status as in JSON; unknown outcome must query status before retry. Payload drift or changed preview: 409. Unknown status never counts as APPLIED.

Server configuration names: MUCONT_STAFF_SERVICE_TOKEN for Cont → Ledger, MUCONT_HANDOVER_SERVICE_TOKEN for Ledger → Cont (independent, each at least 32 characters). MUCONT_HANDOVER_BASE_URL is a private API base, not a public gateway. MUCONT_STAFF_CALLBACK_URL must be absolute HTTPS with the exact fixed callback path and no query or fragment. Never log codes, verifiers or sessions.

Shared finance (separate contract): under /api/integrations/mucont/v3 use POST prepayments/preview, POST prepayment-plans, GET prepayment-plans?requestId=..., GET prepayment-plans/{id}, POST prepayment-plans/{id}/release and POST invoice-generations (including groupChanges). Keep existing delivery authentication independent of both identity secrets. Never retry shared payloads against V1/V2.

POST customerDetail requires the same service and current staff session as customers. Use the exact authorized customerId; unavailable and out-of-scope both return 403 ACCESS_DENIED. A historical Cont document or shared order number grants no customer access. Ledger stores city, not a verified destination country; destinationCountry is null. Cont must obtain the recipient shipment country explicitly, not infer it from city or the original owner.

The customerDetail response additionally returns `ownerUserId` and `canWriteCredit`. The latter is true only when the current staff session has both site grants, customer and finance read/write features, and the owner is in its current visible scope. V2 credit writeback must echo the exact owner in `X-Staff-Owner-Id` and carry `X-Staff-Session`; once `MUCONT_STAFF_SERVICE_TOKEN` is configured, missing or stale staff authorization is rejected and never falls back to the service ADMIN.

For product grants, POST directory with optional managedOwnerId (see managedDirectory).
Cont resolves this ID from the product, never from a browser assertion. The actor must
manage that owner or be the owner. Return strict descendants only, excluding the owner;
unknown or unmanaged owners return 403. Recheck eligibility on grant and use, not only
when rendering choices. This filter never grants write rights. Omit it for worklist shares.

Offline migration only (never staff authentication): verify Ed25519 over the ASCII
payload in manifest.json {payload,signature}, both unpadded base64url. Pin SHA-256
of the exact SPKI public.pem bytes through a separate trusted operator channel.
Decoded UTF-8 example:
```json
{"purpose":"muledger-cont-bootstrap-v1","aud":"mucont","nonce":"00000000-0000-4000-8000-000000000001","iat":1800000000,"exp":1800000900,"users":[{"userId":"root","level":1,"parentId":null,"role":"ADMIN","contAccess":true},{"userId":"branch-a","level":2,"parentId":"root","role":"ADMIN","contAccess":true}]}
```
Check purpose, audience, current validity (900s maximum), distinct IDs and the exact
two-level relationship. Bind nonce, manifest digest and existing target mappings to
preview and execution. Only explicitly verified seed placeholders may be replaced.
Reject reuse outside the original migration. This is not a login or bearer credential.

Credit delegation example: the Cont-only sales-b snapshot above returns
`canWriteCredit:false`. A dual-site branch-b ADMIN with the four grants can
write buyer-b while sales-b remains in that branch and the customer is visible.
A SALES user additionally needs the existing extended customer field setting and
must own the customer; USER cannot edit. Keep the existing dedicated write bearer
and V2 JSON (actor identifies the Cont operator, not the Ledger authorizer).
Send both headers on every attempt, including retries. A partial staff configuration
also requires delegation. 403 STAFF_SESSION_REQUIRED or STAFF_SCOPE_FORBIDDEN
must stop the operation, never retry as a service principal. Refresh identity and
customer detail before reconfirming. V1/V2 read tokens remain service-only;
Cont must scope interactive credit results to authorized customers before display.

Ordinary PI only: POST customers with exactly {orderNo} instead of customerIds or
search. Resolve registered primary names and aliases within allowed owners, then
deduplicate customer IDs. Only UNIQUE supplies one customer. NONE and AMBIGUOUS
supply no rows. Never call this for shared allocations: require explicit customer
selection and recheck customerDetail by stable ID.

Interactive finance: POST orderConflicts and prepaymentPreview with the staff
service bearer and X-Staff-Session. Reuse the original conflict payload, or
{schemaVersion:2|3,snapshot}, and the corresponding successful response shape.
Requires both sites and invoice.read, finance.read and customer.read. Filter
conflicts by effective custody; reject unauthorized previews as a whole (403
ACCESS_DENIED). Never fall back to delivery credentials. Service-only generation
still uses the original V2/V3 preview, reserve, publish and release endpoints;
the old V2 conflicts endpoint is disabled in staff mode. A service credential
does not grant an employee permission to inspect a plan.

### Buyer data for Cont documents

`customerDetail` and the legacy document read use the same buyer projection. With
Cont access and current customer read permission, including Cont-only staff and
SALES with extended Ledger fields disabled, the detail includes name, companyName,
companyAddress, phone, city, mark, orderName, orderNames, consignee and consignees.
Missing text is null and missing collections are empty arrays. The default consignee
comes first. This does not grant any Ledger financial, credit or editing permission.
Never return companyContact, credit, creditCode or customerCode here.

`customers` accepts optional `view` only with paged search. Omit it for permission
enumeration. `picker` adds companyName and orderNames to id, mark and name.
`settings` also includes phone and companyAddress. Match within current scope by
name, company, phone, mark or order names. An exact orderNo and a customerIds
request remain mutually exclusive with paged search. Deploy this additive Ledger
contract before the Cont UI that sends view. An older Ledger rejects unknown keys.
