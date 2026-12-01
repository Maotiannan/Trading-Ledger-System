# Engineering Change Checklist

This file defines what must be done together when the project changes.

The goal is simple:
- avoid one-sided changes
- keep code, docs, tests, version, docker, and git in sync
- make future maintenance predictable

## 1. Rules That Apply To Any Change

Every non-trivial change should check these items:
- decide whether the new rule or threshold should be configurable in `Settings`
- decide whether the change belongs in `service / transaction / audit / catalog` instead of route or page code
- decide whether the change adds durable business data that must be included in backup and restore coverage
- update or add automated tests before relying on manual verification
- update `README.md`
- update the affected guide or tests
- commit and push to git
- if the local service is already running and the change affects the running app, rebuild the local service

Minimum expectation by change type:
- backend or API change: API or service-level automated tests
- frontend interaction change: automated browser check or targeted hook/component test
- data/migration change: isolated DB/API verification

## 2. If Business Logic Changes

Examples:
- matching logic
- ownership or visibility rules
- status transitions
- deletion or approval rules
- import behavior

Must do:
- keep logic in `src/lib/*-service.ts` or other reusable domain layer, not only inside route/page files
- add or update `ApiError` / success catalog entries if request semantics change
- add or update transaction boundaries when the change touches multiple tables
- add or update audit logging when the change affects important state
- add service/unit tests
- add isolated API regression tests
- update README behavior notes
- update the affected guide or tests

Should also do:
- check whether thresholds, switches, or strategy choices belong in `/api/settings`

## 3. If A New Module Is Added

Examples:
- a new workspace page
- a new manager-only module
- a new review queue

Must do:
- add route entry
- add sidebar visibility rule if needed
- follow module structure:
  - `components/`
  - `hooks/`
  - `types.ts`
  - optional `view-model.ts` or `read-model.ts`
- keep page or manager files as orchestration only
- add i18n strings for Chinese and English
- add module-level automated tests
- if the module has critical workflow UI, add a stable Playwright case
- update the relevant maintained documentation

## 4. If A Page Or Interaction Changes

Examples:
- loading state
- navigation UX
- dialog behavior
- filters
- tables

Must do:
- check accessibility basics: labels, ids, deterministic selectors for automation
- keep loading states local; avoid blank-page fallback if a partial loading state can be used
- add hook/component tests for state transitions when possible
- add or update Playwright checks for critical paths
- if the change affects navigation or first-load speed, verify both first click and second click behavior
- update the relevant maintained documentation

## 5. If API Contract Changes

Examples:
- response shape
- error code
- success summary
- import result structure

Must do:
- standardize through shared response helpers, not ad hoc route strings
- update frontend consumption to prefer stable `code/message/detail`
- add contract-style tests or regression assertions
- update docs that describe the API shape or UI expectations
- update the relevant maintained documentation

## 6. If Database / Prisma / Migration Changes

Examples:
- schema field change
- new table
- new index
- migration for ownership or audit

Must do:
- keep migration compatible with existing environments when possible
- prefer idempotent or backward-safe rollout if the project already has live data
- ensure service layer writes remain transactional
- test against isolated DB/API environment
- confirm the new table, index, counter, audit table, approval table, or seed data is covered by the full MySQL `trading_ledger` snapshot in `docs/backup/muledger-local-backup.md`
- update `docs/backup/muledger-local-backup.md` if restore assumptions, dump tooling, critical table families, or recovery checks change
- document rollout risk and recovery notes in README if needed
- update the affected guide or tests

Do not do casually:
- destructive resets on the active data service
- direct edits that bypass migration history

## 7. If Settings / Configuration Changes

Examples:
- new threshold
- new toggle
- export limits
- OCR settings

Must do:
- define default value and validation rule
- expose read/write through settings service boundaries
- add audit logging with actor and before/after values when the setting is mutable
- add tests for valid, invalid, and boundary values
- update settings UI if the value should be user-editable
- update the relevant maintained documentation

## 8. If Import / Export Logic Changes

Examples:
- customer import
- invoice import
- report export
- settings audit export

Must do:
- keep per-row or per-batch result summary stable
- prefer resumable or retryable failure handling
- keep templates and UI prompts in sync
- if import/export creates stored files, generated images, PDFs, or third-party persistent data, add the exact path/source to `docs/backup/muledger-local-backup.md`
- add isolated API tests for success, failure, and edge rows
- add browser test only for critical user-facing workflow confirmation
- update the relevant maintained documentation

## 8.1 If Upload / Generated File Storage Changes

Examples:
- new upload category
- new generated receipt/detail/SWIFT/agent file path
- new object storage prefix
- cleanup lifecycle changes

Must do:
- keep files under `UPLOAD_HOST_DIR` unless a documented alternative storage source is added
- update the NAS upload layout table in `docs/backup/muledger-local-backup.md`
- update `UploadedAsset` registration, attachment, and cleanup rules when the file is user/business data
- run `scripts/backup/muledger-local-backup.sh --dry-run` if backup paths, storage env vars, or backup scripts changed
- verify the newest published snapshot with `scripts/backup/muledger-local-backup.sh --verify <snapshot-directory>` before any production migration
- run a restore drill if the change creates a new critical file family or changes restore assumptions

## 9. If The Change Is Documentation-Only

Examples:
- typo fix
- explanation improvement
- process note

Minimum:
- update the relevant docs
- commit and push

Usually not required:
- docker rebuild
- full test suite
- version bump

## 9.1 If An External Synchronization Changes

Examples:
- source event or snapshot feed
- cursor, lease, outbox, or idempotency behavior
- scheduled pull trigger
- external stable identity or rename handling

Must do:
- publish and validate one versioned contract shared by producer and consumer
- keep source credentials environment-only and out of API responses, database settings, audit metadata, logs, and fixtures
- make source writes and outbox writes atomic; make consumer event application, event receipt, and cursor commit atomic
- use stable external identity plus explicit business-key collision rules
- bound request timeout, retry count, response size, page size, and concurrent workers
- require a preview-confirmed, resumable initial reconcile before enabling incremental sync
- preserve manual data priority and record conflicts instead of silently overwriting
- add isolated producer and consumer API tests using disposable databases and fake peers
- document deployment order, disable/rollback procedure, backup scope, and restore validation
- verify that the scheduler holds only the internal trigger credential, never the external source credential
- do not use a business rematch/merge operation to repair integration state

If the documentation changes an operational rule that developers must follow, also update:
- `README.md`
- this checklist
- the relevant maintained guide

## 9.2 If Customer Email Delivery Changes

Examples:
- customer email or language maintenance
- notification event creation
- templates, recipients, approval, retry, correction, or delivery status
- provider adapter, dispatch trigger, webhook, or sender configuration

Must do:
- keep business-event task creation transactionally coupled to the Receipt or Invoice write
- require explicit ADMIN approval; never let a business save action send customer mail directly
- keep provider credentials environment-only and out of database settings, browser payloads, logs, fixtures, and Git
- preserve immutable approved/sent recipients and content for audit
- use stable delivery idempotency keys, bounded retry, and a separate `Delivery Uncertain` path for unknown provider outcomes
- verify webhook signatures against the raw body, deduplicate provider event IDs, and prevent old events from regressing final state
- treat an in-flight delivery as possibly sent when its Receipt or Invoice changes, and never let a later delivery aggregate overwrite `NEEDS_CORRECTION` or `CANCELLED`
- persist a webhook that arrives before its provider message ID is stored, return a retryable response, and reconcile the same deduplicated event on provider retry
- test SALES customer-contact maintenance and ADMIN-only Email Management independently
- regression-test source changes during provider calls and webhooks arriving before provider message persistence
- run provider workflow tests against a loopback-only fake service, never a real recipient or production key
- start rollout with outbound disabled and test mode enabled
- update `docs/email-notification-operations.md`, `docs/data-and-integrations.md`, and the backup/restore evidence when persistence changes
- confirm all durable email history remains inside the complete `trading_ledger` snapshot; document any new file storage separately

## 10. Version, Git, CI, Local Service

If the change affects code, behavior, tests, runtime, or operations:
- bump `package.json#version`
- keep frontend version display consistent with that single source
- run the required automated checks
- commit to git
- push the short branch, open a PR against main and wait for CI
- merge and update a running site only within the authorized delivery scope

Recommended verification ladder:
1. `npx tsc --noEmit`
2. `npm run lint`
3. targeted tests for changed area
4. `npm run test:ci`
5. `npm run build`
6. For an authorized release, run the maintained main checkout’s `bash scripts/rebuild-local-app.sh --check-only`, then follow the [fixed-image guide](docs/pinned-site-release.md) and active private deployment record. Stop on refusal.

## 11. Docker And Data Safety

The active business database and upload storage must be treated as production data, even during local verification.

Hard rules:
- do not run `docker compose down -v` on the active project
- do not remove Docker volumes that may contain business data
- do not run `prisma migrate reset`, `prisma db push --force-reset`, or any reset command against the active database
- do not clear, truncate, or recreate business tables unless the user explicitly approves a verified backup-and-restore plan
- do not test a new risky deployment by replacing the active data service

Safe defaults:
- limit an authorized release to the required services; never bypass the preflight with raw Compose
- run typecheck, lint, unit tests, and isolated API tests before rebuilding the active app
- if a new version needs risky runtime validation, start a separate test deployment instead of touching existing data services
- before database schema changes, document the migration path, rollback path, and data-risk assessment
- before any command that could affect persistent storage, state the exact data impact in plain language

Operational note:
- Docker Desktop errors such as daemon EOF, lingering process warnings, or app-container rebuild failures are not database deletion events by themselves.
- App container rebuilds should not delete external MySQL data or NAS-uploaded files.
- Data risk mainly comes from destructive volume/database commands, not from normal app image rebuilds.

## 12. Practical Default For Future Changes

When unsure, use this default bundle:
- code change
- automated test
- README update
- affected documentation update
- version bump
- git commit + push
- CI check
- release only with explicit authorization and a passing preflight; a documentation-only PR stops at its agreed boundary
