# Fixed-image site releases

This procedure is for a **previously adopted** fixed-image MuLedger site. If the running app uses a different worktree or a chain of overrides, the generic preflight must refuse. Read that active release's private `DEPLOYMENT.md`; do not bump the version, switch checkouts or run plain Compose to bypass the refusal.

- Keep the site environment at its protected existing source. The adopted main checkout has an ignored `out/site-releases/site.env` link to that source and immutable `out/site-releases/<version>/site.override.json` files. Each overrides only the fixed local app image, OCI version label, `node server.js` command, and existing private Caddy configuration mount. Do not commit site files or expanded Compose output.
- Before first adoption, run `node scripts/check-site-compose.mjs ENV_FILE SITE_OVERRIDE` read-only. It renders the live chain and candidate, checks the running app and prints only hashes and configuration metadata. Unchanged image at adoption: the **only** permitted diff is the build context. Use the deployment record and approved window for the initial cutover; never join it to a migration or credential change.
- For later releases, build and test a clean, reviewed revision into a local immutable image. Check the version **inside** that image in isolation. Keep the previous image and override. From main run `bash scripts/rebuild-local-app.sh --check-only`, then `node scripts/check-site-compose.mjs out/site-releases/site.env "$CANDIDATE"`. Review the version, digest and changed fields. Configuration drift, including environment and storage changes, needs its own reviewed deployment.
- Only with authorization for that version/window, run `bash scripts/rebuild-local-app.sh --release "$CANDIDATE"` with the **absolute** registered override path. Only app is recreated, with no dependencies, build, pull or migrations. Confirm service IDs for Caddy, maintenance, and all three triggers are unchanged. Check the local and public homepage and unauthorized API response. Never test release health by dispatching messages or running maintenance.
- For rollback to a previous registered version use `bash scripts/rebuild-local-app.sh --rollback "$PREVIOUS"`. If app cannot start or the checker refuses, stop and use the authorized fallback from the last private deployment record (preserved configuration, image and environment); do not improvise. Record stage, exit code, sanitized stderr/logs and data risk. Neither code rollback nor a failed health check calls for restoring customer data.

### A bounded native build

Do not cold-build on a shared application host without a measured budget. The **ARM64 image profile** Actions workflow uses a separate native Linux ARM64 runner on a public repository. On a short branch it compares with its main ancestor; manual runs accept the prior application commit/tag. The workflow uses only tracked sources and synthetic fixtures. It does not push a registry image or deploy.

BuildKit verifies the actual compiler cgroup (memory, zero swap, two CPUs and one build step at a time). A candidate is exercised both with the generic migration entry point on empty MariaDB and as the site's `node server.js` on isolated MySQL. The latter uses the existing schema test adapter, not a migration. Compare cold build memory (including anonymous memory, separate from page cache), image sizes, and application latency/RSS independently. The one-day artifact contains the **tested** Docker image, image ID/revision, and transport checksum. Verify all three and the packaged version before considering it for a fixed-image release. An artifact is not permission to switch the site.

### Independent staff configuration window

First finish the schema and normal fixed-image release on a compatible version
with staff access still disabled. Do not combine a configuration change with a
different image. Keep the original registered override immutable, and preserve
the existing private environment source and its permissions. Freeze edits from
preview through verification. No change to the common Compose file is required.

In the same version directory register a separate, private, immutable
`site.staff.override.json` matching `site.override.json` except for exactly four
app environment entries. Prefer a dedicated absolute private app env_file (0600
in a 0700 directory; no pre-existing keys, never in Git). Preserve the original
file and digest before any future changes. Exchange fresh, independent 32-byte
lowercase hex values via a protected channel: MUCONT_STAFF_SERVICE_TOKEN for
Cont to Ledger and MUCONT_HANDOVER_SERVICE_TOKEN for Ledger to Cont.
MUCONT_STAFF_CALLBACK_URL must match the approved HTTPS Cont origin plus
`/platform/auth/staff/callback`; verify the hostname independently.
MUCONT_HANDOVER_BASE_URL must be the origin of MU_CONTRACT_SYNC_BASE_URL, no
path or trailing slash. Confirm private connectivity before enabling access.
Never log expanded Compose output or token values.

From maintained main, with VERSION set to the deployed version:
```bash
PLAIN="$PWD/out/site-releases/$VERSION/site.override.json"
STAFF="$PWD/out/site-releases/$VERSION/site.staff.override.json"
bash scripts/rebuild-local-app.sh --check-only &&
bash scripts/rebuild-local-app.sh --staff-preview "$STAFF"
```
Review the four names, unchanged image/version, old/new configuration hashes
and approvalSha256. Record time, operator, authorization and sanitized output
privately. Only with separate approval, supply that reviewed digest as APPROVAL
to `bash scripts/rebuild-local-app.sh --staff-apply "$STAFF" "$APPROVAL"`.
It rechecks the running identity and rendered configuration, and replaces only
app. Allow a short interruption; verify readiness, parity, mounts and unchanged
peer service IDs before reopening writes. A refusal is a stop, not permission
to run Compose directly.

To disable the integration on a healthy compatible release, coordinate a pause
of Cont access and outstanding handovers. Repeat check-only, then
`bash scripts/rebuild-local-app.sh --staff-preview "$PLAIN"` and, when approved,
`bash scripts/rebuild-local-app.sh --staff-rollback "$PLAIN" "$REVERSE_APPROVAL"`
with the fresh reverse digest. This is not a database or account rollback.
If readiness prevents preflight, stop and follow the authorized recovery record.
For later image releases and image rollbacks keep the same variant filename and
unchanged settings in each version directory. Never restore an incompatible
authenticator or downgrade billing keys; see the [recovery guide](backup/muledger-local-backup.md).

### Private reverse transport

First release the compatible application on its existing staff settings. Only
after the [private relay](../deploy/ledger-link/README.md) and Cont API alias
are verified, register an immutable sibling `site.link.override.json` on that
same image. The only differences allowed are the three origins
MU_CONTRACT_SYNC_BASE_URL, MUCONT_INVOICE_BASE_URL, MUCONT_HANDOVER_BASE_URL
(all https://ledger-link:8444), MUCONT_LINK_CA_SHA256 (lowercase SHA-256 of the
public PEM), and a single read-only file bind from the checkout's ignored
`out/private/ledger-link-recovery/public/ledger-link-ca.pem` to
`/run/secrets/ledger-link-ca.pem` with create_host_path disabled. Verify the
pin independently. No private key, global trust, extra network or credential
change. Keep the original staff variant for the reverse operation.

From the maintained checkout, run the existing check-only and then
`bash scripts/rebuild-local-app.sh --link-preview "$LINK"` where LINK is the
absolute registered path. Review the exact changes, image, version and approval
digest. Only with approval run
`bash scripts/rebuild-local-app.sh --link-apply "$LINK" "$APPROVAL"`.
Verify the mounted bytes, health, peers and network again. Later normal releases
and rollbacks must keep the same variant and compatible client. Before returning
to a pre-link application, preview the same-version original staff file with
`--link-preview "$STAFF"`, approve its fresh digest and run
`bash scripts/rebuild-local-app.sh --link-rollback "$STAFF" "$REVERSE_APPROVAL"`.
Do not use staff-disable, plain Compose or automatic fallback instead.

### Separate collaboration credential change

After the additive migration and the ordinary fixed-image update, keep the
same version and image. Preview the separate, registered
`site.collaboration.override.json` with
`bash scripts/rebuild-local-app.sh --collaboration-preview "$TARGET"`.
Only one independent application environment value,
`COLLABORATION_STAFF_SERVICE_TOKEN` (32 random bytes encoded as lower-case
hex), may differ from the linked variant. Verify the private CA pin,
configuration digest and active container; obtain change approval separately.
Use `--collaboration-apply "$TARGET" "$DIGEST"` only with the current preview.
To remove the credential, first suspend callers, preview the same version's
linked variant and use `--collaboration-rollback "$LINKED" "$DIGEST"`.
No other changes are allowed. Subsequent normal image releases and rollbacks
must retain the current variant. Do not revert to authentication unaware of
active mappings or expose a service secret in CI, command lines or logs.
