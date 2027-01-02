# MuLedger NAS backup and recovery

## What must survive

Back up the **entire** `trading_ledger` MySQL database and **all of** `UPLOAD_HOST_DIR` as one snapshot. That includes approvals and their decision audits, account and integration state, notification snapshots, and every uploaded or generated document. Application images, builds and logs are not business backups. Deployment credentials must be recovered separately from the site's protected source.

Uploads and snapshots are on the same NAS. This protects against application mistakes, not loss of the NAS. The active job does not upload to COS. See the [historical index](archive/README.md) for earlier drills and feature-specific recovery checks.

## Run and monitor

The maintained entry point is `scripts/backup/run-muledger-local-backup-docker.sh`. Use the mode-600 site environment at `~/.muledger-backup/muledger-backup.env`; the [example](../../scripts/backup/muledger-backup.env.example) documents required variables. Verify that the configured SMB mount is active, the database is the intended MuLedger database, and the upload path matches the running app. Never substitute an empty local directory for an unavailable NAS.

The isolated backup container mounts the checkout and upload source read-only, with only the NAS backup destination writable. Keep this Docker entry point for headless jobs: the host shell may lack network-volume access. Connection fields pass over a private process pipe, not a file in the snapshot. Keep the atomic NAS lock directory empty; do not clear a lock unless the owning job has been proved inactive.

The job stages and verifies the SQL dump and media archive before publishing into `snapshots/YYYY/MM/DD/muledger-YYYYMMDD-HHMMSS/`. Normally one directory rename publishes the snapshot. If SMB denies that rename with `EACCES` while the target is absent, the same locked worker exclusively creates the destination, renames the two archives and their checksums, verifies the destination sizes and hashes against the original manifest, and atomically renames `manifest.json` **last**. Only reads of newly moved files retry transient `ENOENT`. Never infer success from the directory alone: require the publication receipt and verify the manifest, checksums and archives. The format, backup paths, scope, retention and offsite reader are unchanged.

| Command from main | Purpose |
| --- | --- |
| `scripts/backup/check-muledger-local-backup-status.sh` | Reports local, cleanup, offsite, sample, retention and recovery independently, without opening business data or printing snapshot IDs. |
| `scripts/backup/run-muledger-local-backup-docker.sh --env "$SITE_ENV" --resume "$TICKET"` | Finish one verified publication only, after checking its ticket and lock. No dump, archive or retention. Does not advance the scheduled job's freshness. |
| `scripts/backup/run-muledger-local-backup-docker.sh --dry-run` | Checks the configured backup inputs. This is **not** a restore test. |
| `scripts/backup/run-muledger-local-backup-docker.sh --verify "$SNAPSHOT"` | Verifies a complete published snapshot: hashes, streams, safe archive paths, manifest and file count. |
| `scripts/backup/run-muledger-local-backup-docker.sh` | Publishes a real backup; use the existing scheduler unless a manual backup is authorized. |

The macOS LaunchAgent is `com.muledger.local-backup`, normally 02:30 local time, with 30-day retention. Inspect the installed plist and site configuration rather than assuming the checkout or defaults. On an existing site, switch only the command and working directory after checking that no job is active; keep the schedule, environment and logs. The clean-install script also builds a runner and retires an old job: **do not use it for a path-only change**.

## Diagnose the two results

Check `~/.muledger-backup/status.json` and `~/.muledger-backup/logs/launchd.{out,err}.log`.

| Publication | Cleanup | What to do |
| --- | --- | --- |
| Failed, no new snapshot | Not run | Check free space, SMB mount, credentials and source. Until verification the runner may retry the full backup (default 3 attempts, 5 minutes apart). Once verified, retry publication only. |
| Success | Success | Check snapshot freshness (default 36 hours) and retain the last successful time. |
| Success | Deferred | An expired snapshot is busy on SMB. Keep the published snapshot; cleanup retries after a later publication. |
| Success | Failed | The snapshot remains valid. Investigate the reported path/permission or mount error. The watchdog signals failure; **do not repeat the dump and archive for a cleanup error**. |

Retention lists names first, without asking SMB to stat every entry. It skips whole local-calendar years, months or days newer than the cutoff **before opening them**. On the cutoff day both the existing name/date and age checks still apply. It never follows directory symlinks or removes unrecognized entries. `LOCAL_RETENTION_DAYS=0` disables retention.

A previously listed, entirely expired date branch may disappear only if the backup root and current publication still pass their checks. Losing either of those, the cutoff branch being scanned, or the published manifest is an error, as are access and I/O failures on the necessary paths. Busy expired entries are deferred, not reported as cleaned. A successful cleanup is **not** an inventory or restore test of the retained backups. If a historical publication appears missing, compare its directory and manifest from the scheduled runner's read-only mount with the host view, then investigate any discrepancy separately.

Only if this run used the verified fallback, a second `EACCES` while renaming an expired directory for retirement may defer cleanup (75). The parent must remain writable and searchable, the old directory unchanged, the retirement target absent and the new publication intact. Leave the expired point untouched and retry after the next publication. Investigate recurring deferrals and available capacity; other permission errors remain failures.

### Verified publication retry

The worker requires explicit absolute roots and connection settings or an explicit private environment file. It does not infer production paths or source the operator's home configuration. Keep tests under an empty home, isolated root and command mocks. The normal host runner still uses its configured site environment. Never use a manual backup to test a repair.

After archive verification the EXIT trap releases the lock but does not delete the verified files. A ticket binds the timestamp, worker and verified manifest digest. Keep the private `pendingPublication` field and matching empty `.staging/.verified-<ticket>` directory. After any interrupted retry, check the lock is inactive, then resume that exact ticket. Never clear a lock based on elapsed time alone. The retry worker has no network, database environment or upload mount. Each file must exist on exactly one side of a split publication; only the worker's own reserved destination with its matching `.publishing-<ticket>` can be resumed. Check archive lengths, hashes, sidecars and manifest before committing the manifest last. Already complete points are verified, not replaced. Corrupt, conflicting, unmarked partial or ambiguous files require investigation. Do not manually move, delete or promote them or touch SMB-owned pending files.

Verification alone is not a sealed ticket. On an I/O error reading the manifest or creating the seal, only the original worker under the same lock may spend one remaining attempt to check the outcome. It rechecks the lock and staging identities, confirms whether the exclusive marker creation took effect, and verifies both archives, the manifest and all three checksums. It creates the marker only if absent. No new capture, extra retry budget or fallback for an ambiguous rename. If the seal remains unconfirmed, the job fails with `SEAL_UNCONFIRMED=true`, preserves the files and issues **no** pending ticket. Investigate; never infer a ticket from a directory or create a missing marker. Publication errors report only controlled step, syscall and errno labels.

Only the current run's automatic retries can advance its success status. A manual resume hands a verified point to the normal offsite queue but does not turn an older point into today's local success. Verify from a second reader. Test interrupted sealing (before and after creation), directory denial, interrupted moves, transient read errors, collisions, bad hashes, a repeated resume and cleanup with synthetic data. Roll the runner, worker, publisher and status checker back together only while idle. Keep pending tickets and both halves intact; do not run an older retention worker against unfinished reservations. An earlier checker cannot identify an unconfirmed seal.

### Alerts and retained copies

With offsite enabled, a cleanup exit of zero records `WORKER_OK` in the local receipt. The checker reports cleanup success only after a current, complete inventory. Missing retained copies (including legacy receipts without a digest) give `CLEANUP_STATUS=NOT_CONFIRMED`, a missing count and `RESULT=ATTENTION`; the latest local and cloud results remain independent. Do not redump or infer why a historical copy is missing. Deferral (75) and cleanup errors retain their original status.

The existing runner checks the previous status before replacing it, records the first failed attempt immediately and logs a local alert even if retry succeeds. On macOS it requests a desktop notification (subject to OS permissions; `MULEDGER_BACKUP_NOTIFY=0` disables it). No new scheduler or external message service. A job that never starts cannot alert on its own; run the checker from the existing health monitor. An overdue running job is stale, not proof of progress.

When offsite is configured, the state directory defaults to `$MULEDGER_BACKUP_HOME/offsite/state`; set `MULEDGER_OFFSITE_STATE` in the runner and checker for custom paths. The post-handoff inventory checks the current publication and unexpired success receipts in the publisher's read-only, networkless container. It reads only the manifest/checksum pairs, validates the project, database and dated filenames and compares available source digests. `CURRENT_UNBOUND` means there is no digest-bound receipt for this publication; it cannot confirm cleanup. An old receipt without a source digest proves less than an authenticated restore. Missing points, mismatches and unavailable views require investigation, not deletion or backfill.

On macOS with a required mount, do not open network files directly from the scheduled host process: a privacy prompt may never be answered. `HOST_VIEW=NOT_REQUESTED` means only the publisher view was checked, not that both views agreed. Elsewhere the host comparison is automatic. To investigate a discrepancy from an authorized interactive shell, run `node scripts/backup/retained-points.cjs --compare-host` with the runner's inventory variables and a **separate private** state directory containing a copy of the relevant receipts. Never change scheduled permissions or replace a live result for a manual check.

Receipt loading and host comparison each have a 15-second limit. The reader has a 50-second internal deadline plus 3 seconds for shutdown; the Docker CLI has 60 seconds. A timeout records the failing phase without turning unknown counts into zero or rerunning publication. On CLI timeout, only a single never-started container matching the current random label and full ID is eligible for non-forced removal. Check `READER_CLEANUP=UNCONFIRMED` manually; no other container or volume is removed.

Keep the following private, separate from publisher status: `sample-status.json` (measurement/time), `inventory-status.json` (aggregate counts), and an optional `recovery-status.json` from an independently approved restore. Only record `ok:true` with `snapshotSha256` (SHA-256 of the full snapshot ID as ASCII, no newline) after exact-ID restore, database import, media verification and cleanup. An absent or different receipt is UNVERIFIED or OTHER_POINT, never a successful test of the latest copy. A cloud upload or a sample alone is not a recovery drill.

## Restore and change gate

1. Verify the selected snapshot. Start a separate database and app with disposable ports, credentials, volumes and upload path. Never restore over production or reuse its external sending, webhooks or integration credentials.
2. Import the dump and extract media **only** into those isolated targets. Compare protected table counts, identifiers and financial relationships; verify representative receipt, payment-detail and SWIFT files against their references and hashes. Check approvals and their corresponding audit decisions, account roles, recovery state, linked source IDs, prepayments, notifications/consents and immutable sent content. Never replay past sends or approve restored requests.
3. Apply any proposed migration **to the restored copy first**. Check before/after counts and key business invariants, then do a dump/restore round trip when schema or storage changes. Record the dataset class, checks, results and omissions without credentials or customer records in Git. Synthetic CI drills (`npm run test:reliability:isolated`) do not prove a particular production snapshot recoverable.
4. Before adding a table, file family, external store, retention policy or scheduler path, check these two backup boundaries and update this runbook and restore checklist. Data outside them requires its own backup and verified recovery path. Keep production recovery/switchover a separate authorized operation.

### Order relocation

1.0.282 requires no DDL, backfill, new files or change in backup scope. Keep the complete database and original signed assets together. A rejected payment has one closed POOL_RETURN event and a dedicated PrepaymentCredit with the same id. On an isolated restore compare funding, credit, allocation, transfer, attribution, decision and finalized signature digests; reconcile all credit lots to each original receipt, active holds, downstream transfers and audit. Preserve legacy credentials and session versions; never print or test restored credentials. Verify prior claims without reprocessing any historical decisions. Before the first new write an image rollback must also disable new declaration clients. After a new return or pending excess link, fence affected writes and fix forward to a compatible version; do not run an older allocator over new records or overwrite newer postings.

1.0.278 adds nullable OrderRelocation.pendingMode (FULL/PART; no backfill). Request JSON holds the original identities and receipt baseline. The transaction audit records assignments, the responsible account and resulting shares. No new file paths. Include all of these and linked receipt funding and allocations in the same full database and upload recovery point. With writes fenced, verify manifest and hashes, restore in isolation and compare original columns, counts, active shares, totals, open decisions, held unmatched amounts and receipt references before/after migration. Existing rows must start with NULL pendingMode. Never replay approvals or send notifications. Retain the column; after any new pending shares, assignments or held funds are written, do not resume with an older app. Keep writes fenced and repair forward. Image-only rollback is limited to unchanged pre-feature data verified before reopening.

The additive order relocation migration creates only OrderRelocation, OrderPaymentAttribution and OrderRelocationRequest (full database snapshot). No file location, external service or scheduler changes. Fence financial writes before the release snapshot and rehearsal. Restore the database and uploads in isolation, check migration history, foreign keys, original ownership and receipt totals, then apply the migration there first. Verify the three new tables start empty on upgrade. The reliability roundtrip compares all three tables by ordered digest, including revocations, payment splits and pending or decided reviews. Reconcile per-order shares, unmatched funds, source credits, pending signatures, decisions and audit records; do not send notifications or replay decisions.

Keep the tables. An older writer cannot account for split ownership: only consider a previous app with writes fenced, all three tables empty and no unresolved operations. Otherwise keep writes closed and repair forward. Never restore one database over newer postings.

## Optional encrypted offsite copy (separate activation)

Each site retains its own job lock, including the active uploader. The account lock protects only the short admission/reservation and final measurement commits. To enable independent measurement, operators on both sides must confirm the same account and full inventory, pin private 0700 `probe-ledger` and `probe-cont` launchers by SHA-256, and register `capacity_probes_v1` with `account_sha256` and each site's `{buckets,sha256}` (one Ledger backup bucket, two peer buckets, backup last). Do this only while both jobs are idle. The Ledger launcher calls `ledger_capacity_probe.main` with its own protected, verified site connection, no arguments or credentials from the caller. It lists only that bucket and returns account and bucket hashes plus bytes, never keys or object names. No repository password, NAS or prior successful backup is needed. Refresh missing or near-expiry measurements outside the shared lock; reject incomplete results, unexpected accounts, changed policy, stale samples or unknown reservations. Without registration all samples must already be current. To revert, preserve both sites' reservations, remeasure when idle and restore the previous policy before reverting the matched tools. Never remove a reservation just to admit an upload.

**Not enabled by a code release.** The existing 02:30 job still publishes/retains 30 days locally. The optional handoff accepts its verified publication marker after local status has been finalized, including when cleanup failed. It does not repeat the SQL dump. The cloud process does not inherit database credentials. Its default reader uses a networkless container, the publisher's NAS bind source read-only and only the named manifest/checksum and two payloads. Missing publications are errors, not empty backups. Unset the handoff to disable cloud sending; do not disable local backups.

Provision privately, after operator approval: host Python 3.11+ with boto3, restic (tested 0.20.0), sufficient temporary disk for packed + decompressed streams, private 0700 state/capacity directories. Use a dedicated private R2 backup bucket with bucket-scoped credentials, **not** the online business bucket. Initialization, cost, credential installation and scheduler activation are separate approvals. Never upload data to test capacity, and never initialize from the daily job.

- In the mode-0600 local backup env set **only** `MULEDGER_OFFSITE_CONFIG` and `MULEDGER_OFFSITE_PYTHON` as private paths. The former is mode-0600 JSON containing `endpoint`, `bucket`, `repository_id` (pin the separately initialized repository), `access_key_id`, `secret_access_key`, `password_file` (absolute, 0600), `snapshot_root`, `reader_image`, `state_dir`, `capacity_dir`, optionally `restic_bin` and `reader_user` (the actual publisher UID:GID for a private Linux bind; otherwise keep the scheduled runner identity). Keep the recovery password and replacement credential process separately from the NAS, state directory and S3 account. Do not commit values. The repository prefix is `muledger-restic-v1`; production requires an HTTPS R2 endpoint.
- The two stable inputs are `database.sql` and `upload.tar`. The reader checks the published manifest and original packed hashes, streams decompression to a private temporary directory, then verifies media paths/types/counts. Restic stores both inputs and `recovery.json` in one encrypted recovery point. The marker and source manifest hash are bound to the point. Only complete successful backups are tagged. Failure preserves the local NAS publication, queue and prior cloud success. Temp data is removed on normal exits.
- Use `muledger_offsite.py --config PRIVATE status` for the independent cloud result, latest recovery point and last successful snapshot/time. `sample` publishes **only this project's** current bucket measurement. `retry` processes queued points without dumping SQL; `submit snapshots/YYYY/MM/DD/muledger-YYYYMMDD-HHMMSS` can enqueue a verified retained point if the host was unavailable before handoff. Duplicate successful points are recognized remotely. Never claim a missing expired local point was transferred.
- The private shared directory uses the cross-project `capacity.lock` (same-host POSIX flock), `policy.json`, `usage-<sha256(bucket ID)>.json` and `reservation-<sha256(bucket ID)>.json`. Private files are atomically replaced at 0600. Bucket IDs are **actual bucket names in the one configured account**, not aliases or prefixes. Policy keys: `bucket_ids`, `inventory_complete`, `max_sample_age_seconds`, `extra_reserved_bytes`, `warn_bytes` (9500000000) and `stop_bytes` (9800000000). Samples contain `bucket_id`, decimal `bytes`, UTC `sampled_at`; no keys or object names. Require a confirmed inventory and fresh samples for every bucket. Unknown/unlisted, missing/stale, read errors and a busy uploader block new backups, not the online bucket. Shared extra reserve is added once after deduplication. Pending upload reservations survive a crash; only the next actual measurement by the bucket owner clears them.
- Measurements are a whole-bucket paginated `ListObjectsV2` sum of current visible object payload lengths, **not** a Cloudflare invoice, an account enumeration, or a guarantee about pending multipart/object metadata. Keep inventory and extra reserve appropriate for other writers and these gaps. A fresh Restic v2 dry-run estimates incremental packed data against the actual index. Add 2% + 16 MiB per new upload for pack/index/lock overhead; older tools without that metric use full input bytes + overhead. This is an estimate, not a hard provider quota. Keep the site lock through upload and remeasurement; account-wide reservations protect concurrent transfers. Report actual pre/post object-byte delta separately; the first run has no historical increment. Do not credit theoretical dedup/prune savings, shorten retention or delete the last successful point to pass the gate. This feature does not run cloud prune. Confirm normal site retention separately before activation.
- Recovery: on an **independent** machine/container with only the S3 repository and escrowed password/credentials, list complete snapshots (`restic --no-cache snapshots --tag muledger-complete`), run `restic --no-cache check --read-data`, restore the exact ID into an empty private directory, then `python3 scripts/backup/published_input.py RESTORED_DIRECTORY`. Import SQL and extract the verified tar only into an isolated empty DB and directory; apply the financial/media checks above. Do not start external triggers. Passing synthetic S3-compatible CI does not prove an actual R2 restore. The existing natural local backup acceptance is separate.

### Pending signed receipts

Online opening and finalization reuse the existing receipt, signing session, audit and media records: no database migration, volume or extra server export. The complete SQL dump and upload archive continue to cover recorded receipts and their files. During recovery verify an opening can be replayed without allocating another number and a finalized receipt still references its original three assets.

Unsubmitted signatures exist only in the operator's encrypted browser storage. They are not in the server backup. Do not clear site data, switch device or use private browsing before confirmation. Sign back into the same account on the same device to unlock a retained draft. If local data or its decryption key is lost, reopen the original pending receipt online and have both parties sign again. Never transfer signature images between receipts.

### Signed balance transfers

The complete SQL dump covers the new `BalanceTransfer` lifecycle and receipt references, the `TRANSFERRED` receipt state, signing and recovery snapshots, mutation intents and audit. The existing `UPLOAD_HOST_DIR/receipts/generated/` archive contains the final image and both signatures, including voided documents. No new volume or storage path is required.

On an isolated restore verify a legacy transfer, a reserved transfer with an original pending session, a completed split and a voided document. Compare both order amounts/balances, reservations, original detail rows, the signed artifacts and their hashes, and confirm retry returns the original signing session. A rollback to 1.0.251 after signed transfers have been written is **not** safe: that application does not understand the transferred status, reservations, or split contributions. Before writes, assess app-only rollback on the migrated copy; after writes, stop transfer traffic and prefer a compatible forward fix. Restoring a pre-migration snapshot would discard intervening writes and requires separate authorization and reconciliation.

### Customer company file recovery

Deleting a company attachment archives its UploadedAsset association as a CUSTOMER_FILE
RecoveryEntry in the same transaction. Bytes stay under UPLOAD_HOST_DIR until expiry.
RECOVERY_RETENTION_DAYS (1–15, default 15) is frozen per entry. No migration or new
backup root. Restore the matching full MySQL and upload snapshots together. In isolation,
check the customer owner, asset ID/path, deletion timestamp, expiry and file hash;
verify private download is denied before admin restore and succeeds after it. Check
expired entries with lastError and retry normal maintenance without extending expiry.
Before rollback to a build unaware of CUSTOMER_FILE, pause cleanup and resolve remaining
recoverable entries with a compatible build; old physical deletions cannot be retroactively restored.

### Staff authority and shared invoice groups

The full MySQL snapshot includes User site grants, hierarchy, sessionVersion and staffPolicy;
MutationIntent holds hashed, expiring staff credentials and pending/confirmed handovers.
Include staff.delegation.v1 records (hashed reference, owner, proof digest, account
version, expiry and completed/revoked state) and their AuditLog entries. No new
tables or files. In isolation compare active and revoked counts and verify a
revoked reference cannot be reissued. Restore Cont revocations consistently;
after a point-in-time rollback keep personal access closed until newer
revocations and account versions are reconciled. Never recover a plaintext key.
PrepaymentPlan.protocolVersion and Order.billingKey distinguish shared groups. Group and
generation snapshots, tracker links, receipts, allocations and AuditLog are required together.
No additional file store: preserve the entire upload archive and compare its manifest.
Keep the callback configuration and independent service secrets outside Git and the data archive.

Before upgrading, rehearse on an isolated restore without external delivery. Verify old users
retain Ledger only by default, root access, branch counts, customer ownership, historical
authors, alias uniqueness, pending plans, and totals per batch/group. Keep legacy customer-linked Ledger access unchanged. Verify that a shared group with the same customer is only visible to the receivable owner and their managers. Apply the two incremental migrations
in order; check index creation and user defaults, then repeat the checks with synthetic
same-number groups and explicit Cont grants. Review index rebuild lock time before cutover.

For initial Cont authorization, supply STAFF_BRANCH_ADMIN_EMAIL through private operator
configuration only. Run `node scripts/enable-cont-admins.mjs` without arguments for a
read-only digest and counts. Require exactly two eligible accounts: an active level-2
Ledger ADMIN and its active level-1 ADMIN parent. After separate approval run
`node scripts/enable-cont-admins.mjs --apply <preview-digest>` against the same target.
Repeat the preview: pending must be zero. Check audit counts, unchanged Ledger customer
and financial custody, and changed session versions only on newly authorized accounts.
The command does not bind historical Cont records. Use the independent Cont preview
and backup before that step. Revoke grants through compatible access management if needed.

On disaster recovery keep integrations offline. Invalidate restored staff.code.v1 and
staff.session.v1 intents and rotate session signing material before opening access; preserve
staff.handover.v1 intents and reconcile by transferId with the remote status, never assume
success from a timeout. Verify revocations made after the snapshot before enabling either site.
After Cont-only access or restrictions are configured, rollback requires a compatible
authorization-aware build; never run an old Ledger-only authenticator against those users.
After V3 writes, keep the expanded index and protocol columns. Check duplicate invoiceId,
orderNo pairs before any contemplated downgrade; never merge or delete groups to force it.
Restoring a pre-upgrade snapshot loses later transactions and requires separate approval.

For a supervised offline Cont migration, freeze administrator changes, re-run the
private preview after enabling both accounts, then use
`node scripts/enable-cont-admins.mjs --export <fresh-digest>`. Only the approved
active pair can be exported. Verify the public key fingerprint independently per
[staff contract](../../tests/fixtures/staff-v1.md); keep temporary files private
and outside the repository. The signing key is ephemeral. The database audit
retains issuance hashes; do not restore or reuse expired manifests. If accounts
change, stop the import, verify both sides and repeat the preview. Roll back
mappings only against the recorded pre-change identities, never via legacy login.

## Optional private service link

The [standalone TLS relay](../../deploy/ledger-link/README.md) has its own
identity outside MySQL and uploads. Before first use and after every CA or
configuration change, independently escrow the whole dedicated data directory
(including the local PKI), pinned public certificate digest/expiry and release
configuration. Keep it out of Git, web roots and business exports. Snapshot
while the isolated issuer is stopped or from an atomic filesystem snapshot.
Encrypt to an offline recovery recipient with authenticated encryption, store
the encrypted copy separately and verify its digest. Do not place the decryption
key with the archive. Routine leaf renewal does not require a new trust anchor.

Drill: authenticate and decrypt fully before extraction to a new empty 0700
directory. Check the original UID, 0600 private keys, root fingerprint and
certificate/key pairing. Start the pinned relay against the restored directory
in isolation with no published ports. Verify health and the original client's
CA/name checks, denial of other paths, and renewal. Never replace a missing
root with a fresh one silently. If compromised, rotate trust rather than restore.

For the two-direction relay, include the optional reverse routing file, Compose
overlay, both network definitions/aliases, public CA bind and fingerprint, and
the matching immutable site variants in the encrypted configuration recovery
set. Keep the prior bundle. Verify isolated restore in forward-only and dual
mode, including rejection of reverse calls from the caller network. Restore
the caller configuration only after the original CA, scopes and upstream DNS
have been verified. This transport changes neither database nor upload scope.

## Invoice alias recovery

The full database dump covers the nullable `Invoice.alias` column, `INVOICE_ALIAS_UPDATED` entries in `AuditLog`, and optional `containerNo` in `MucontInvoiceSource.metadata`. No upload or external storage paths change. Before upgrading, verify a consistent database/upload snapshot in isolation. Apply the additive alias migration before starting the new app; existing rows should have null aliases. Compare invoice numbers, orders, receipt totals and source links before and after. On restore, verify alias counts and checksums, alias audit history and source metadata against the captured database. If rolling back the app, retain the column and audits; the older app ignores the alias. The upstream metadata response omits container numbers unless the caller opts in.

## Whole-invoice cancellation recovery

No new database, migration or media path. The full database snapshot must retain
both completed and refused cancellation records in MutationIntent together with
Invoice, Order, OrderAlias, OrderTracker, MucontInvoiceSource/Group/Generation,
prepayment plans and allocations, notification state and AuditLog. Include
manual/imported invoice.delete intents, receipt funding, credits, transfers,
sources and original uploads. Verify the two return totals against the audit:
target applications released once, other applications and transferred owners
unchanged, mixed deposits reusable only once, original receipt count, amounts
and file hashes unchanged. Preserve archived orders referenced by history.
Do not purge
these intents as expired sessions. On an isolated restore check archived numbers
against the original local and published numbers, the linked generation and
the single cancellation audit. Compare funds, receipts and customer ownership.
Replay the original success and refusal on synthetic fixtures only; late
generation must fail. Reconcile outstanding Cont intents by exact batch,
generation and receipt before enabling writers after a restore. Never restore
one system independently into active delivery. Before first use roll callers
back first, then the receiver and relay. Once a cancellation has been attempted,
keep both systems fenced until a compatible receiver preserves all terminal
decisions. An older unguarded image is not a safe live rollback.

### Customer creator correction

Customer creator and current owner are separate. Before an approved correction,
verify the complete database and uploads recovery point on an isolated restore.
Pin the exact target IDs, source creator, unchanged owner, hierarchy, assignment
audit and approval digest in private evidence. Rehearse the forward operation and
its inverse on that restore. Verify the original audits, other customers, document
ownership, amounts and attachment references remain unchanged. Abort on drift.
Record corrective audits atomically; rollback must match the original receipt
and unchanged post-state, not replace the live database. No new storage scope.

### Collaboration identity

The complete MySQL snapshot must retain User.collaborationExplicit,
collaborationFactory, collaborationLegacyId and collaborationLogin (including
both unique indexes), the management hierarchy, status and sessionVersion.
Include collaboration.session.v1, collaboration.create.v1 and
collaboration.mapping.v1 in MutationIntent together with AuditLog. No new
upload path. Keep the independent service secret in the protected deployment
configuration, never in the mapping or in a test fixture.

The optional collaboration credential transfer uses the existing User password
column only. The encrypted full database backup covers it; never archive an
intermediate transfer packet. On an isolated restore compare aggregate role,
site grant and credential-format counts without exposing verifiers. Keep a
compatible central login build for any pending upgrades. Rehearse login,
password change and receipt replay only with synthetic users.

Before cutover, capture a consistent full DB and uploads point; verify checksums
and restore into an isolated empty database and file tree. Compare pre-existing
column digests, financial totals and file references before and after the
additive migration. Check defaults false/false/null/null, old access unchanged,
factory restrictions, uniqueness, disabled states, actor mappings, receipts
and retained revocations. Compare the counterpart's history, authors, modules,
factory bindings and attachment counts by verified IDs, not display names.
Use synthetic identities only for login drills. Stop on unexplained differences.
After a restore invalidate sessions issued after the recovery point and reconcile
newer revocations before opening either caller. For staged rollback see the
[collaboration identity runbook](../integrations/collaboration-staff.md).

## Settlement tolerance and retained decisions (1.0.284)

The additive `20261231090000_settlement_adjustment` migration creates only
`SettlementAdjustment`, its indexes and two nullable references. Include
all decisions (including reversed rows), `SystemSetting` keys under
`finance.settlement.` and `AuditLog` action `finance.settlement.settings`
in the complete MySQL `trading_ledger` snapshot. No new upload path or
separate store: retain the complete `UPLOAD_HOST_DIR` archive as before.

1. Drain writers. Pin the same database and upload point locally and offsite.
   Validate both manifests and restore it into an empty isolated instance
   with the matching engine and a separate file tree.
2. Compare original table counts and content digests, raw order, receipt,
   allocation and credit sums, media hashes and references. Rehearse the
   one pending migration and [history preview](../settlement-tolerance.md)
   there. After application only the migration ledger and adjustment rows
   may change. Require identical source totals and zero remaining candidates.
3. For subsequent restores also compare the settings, audit and adjustment
   digests; active keys must be unique, reversed keys null and active parents
   resolvable. Include settlement evidence in the first post-release drill.
   The isolated reliability round trip covers these three data sets.
4. Before any decision exists, an application rollback can retain the unused
   table. Once populated, keep writers closed on failure and use only a
   settlement-aware recovery build. Never drop the table, erase history or
   restore an older production database over newer cash movements.
