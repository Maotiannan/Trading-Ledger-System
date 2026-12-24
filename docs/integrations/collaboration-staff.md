# Collaboration identity v1

Use [synthetic wire examples](../../tests/fixtures/collaboration-staff-v1.json).
Every Cont employee has the business entrance. Independent collaboration
access survives Cont revocation. At least one site must remain on an enabled
user. Disable a user to revoke all sessions without moving records. Factory
users are level-four USER accounts with only independent collaboration
access and no employee scope. Never infer a factory, customer or ownership
right from an entrance, a login, an invoicing firm, or a display name.

POST JSON server-to-server over authenticated TLS to
`/api/integrations/collaboration/v1/staff/{action}` with a dedicated service
Bearer and, except on login, the opaque `X-Collaboration-Session`. Never
share a browser cookie, API delegation or Cont session. Do not log secrets,
follow redirects or serve stale authorizations. HTTP 400 invalid input,
401 invalid login/session, 403 denied, 409 identity/replay conflict, 429
rate limited, 503 unavailable. No fallback identities.

- login {username,password} returns {session,expiresAt,snapshot} for 30
  days. Use the original identifier or verified collaboration alias.
- introspect {} returns the current snapshot; use on each protected operation.
  logout {} revokes just this handle. password {oldPassword,newPassword}
  revalidates the handle and invalidates old sessions across sites.
- create {requestId,username,displayName,password,role,principalType,parentId?,
  legacyUserId?} creates only collaboration users. An admin may create only
  subordinate roles within the managed tree. New passwords: minimum eight
  characters, maximum 72 UTF-8 bytes. Never use an arbitrary old author ID
  here. Retry the same request with the same actor and payload.
- directory {} returns {directoryRevision,users} for managed accounts.
  handoverAuthority {fromUserId,toUserId} confirms only the current actor's
  authority and revision. The caller must preview its own counts and objects,
  recheck revision before applying, and preserve creators and replay receipts.
- Only the Cont back end uses its usual staff Bearer to POST {} to
  `/api/integrations/mucont/v1/staff/collaborationIntrospect` with the
  collaboration session. Only active internal Cont identities get staff.v1
  in contStaff and all currently authorized customerIds; otherwise null and
  an empty array. Do not forward either field to the collaboration site.
  This proof does not issue an employee session or grant financial access.
  The outer directoryRevision covers collaboration identities, including
  factories. The nested contStaff.directoryRevision covers the employee
  projection only. Validate each revision within its own directory, not
  against the other. Require the same userId, sessionVersion, hierarchy
  and site grants in both projections on each live check.

## Offline identity mapping

Never auto-match. On a protected database operator host use a private file
(mode 0600, no symlinks) containing operatorId (verified primary admin),
accounts [{localId,username,role,active,modules}] and separately reviewed
decisions [{localId,displayName,principalType,shared,existingUserId OR parentId}].
Never include passwords or verifiers in this file. Resolve duplicate identifiers,
shared accounts, conflicting disabled states and bindings before proceeding;
review sameName warnings individually. Ignore original role names for
privilege assignment. New accounts are collaboration-only USER; the chosen
parent must be a verified manager. Existing users retain their credentials,
hierarchy and prior sites. Record management path, existing sites and explicit
access delta privately. Verify original author, factory and module counts at
the caller before cutover. No public bulk import route exists.

With the intended isolated or separately approved DATABASE_URL injected
privately, run `node scripts/collaboration-identities.mjs preview INPUT REPORT`.
Review the protected report and summary digest. Rehearse on an isolated
restore first. Only after approval with unchanged input and directory run
`node scripts/collaboration-identities.mjs apply INPUT MAPPING REVISION`.
Use a fresh output file each time. Exact retry recovers the original
[{localId,staffId,verified:true}] without moving records, enabling disabled
users or overwriting later revocations. For ordinary new active people, use the
existing Ledger User Management → Reset password as their authorized
administrator, deliver privately and change at first use. No automatic mail.

### Preserving access on a reviewed cutover

This optional batch mode requires an explicit decision for every row. Use
`preserveAccessSource:true` for verified active internal administrators who
already have access: a derived grant must not become permanent. Only a new,
active internal editor directly under the primary operator may use
`credentialMode:"W_SCRYPT_V1"`. Expect no first reset, no additional sites,
and no new IDs before commit. Reject old preview digests and any scope drift.

After fencing writes and verifying the matching recovery point, the trusted
operator process checks source identity, active role, approved IDs and logins
in a single consistent source read. Require successful source exit and a
bounded in-memory packet before starting apply. Supply UTF-8 JSON on private
inherited descriptor 3 (anonymous pipe, 8192 bytes maximum, EOF):
`{version:"collaboration.password-transfer.v1",accounts:[{localId,username,saltHex,digestHex}]}`.
Use exactly the approved editors once each. The lower-case hex fields have
32 and 128 characters. Never use command arguments, environment, terminal,
logs, intermediate files or a public endpoint for verifier transport.

Only the central User password field stores the versioned verifier. Login
checks the complete password with the source's UTF-8 salt text and upgrades
it atomically with session creation below 72 UTF-8 bytes. At or above that
boundary keep full verification until an ordinary password change. Do not
grant other sites or promote these accounts while the old format is needed.
Reconcile the immutable receipt, current roles, site grants, management scope
and source bindings before opening access. Once imported, keep a compatible
central verifier available; do not roll back to an incompatible login build.

Before activating mappings, the original app can be restored with additive
columns retained. Once active, close affected collaboration access on failure;
keep central session checks, grants, mappings, audit and handovers. Do not
re-enable legacy authentication or replace live records with an older snapshot.
Follow the [backup](../backup/muledger-local-backup.md) and
[fixed image](../pinned-site-release.md) gates. Do not enable the site
until the protected service credential and precise relay rule are verified.
