# Maintenance register

Finance: [settlement tolerance, credit availability and receipt history](settlement-tolerance.md).

Development entry points: [AGENTS](../AGENTS.md), [change checklist](../CHANGE_CHECKLIST.md), [API testing](API_TESTING.md), [storage and recovery](backup/muledger-local-backup.md). Git history and release records describe what shipped; unchecked boxes in old execution plans are not a live backlog.

| Retired material | Current home |
| --- | --- |
| 44 implementation plans, their status index and 32 design specs | Feature code, tests, README and the corresponding integration/operations contract. The superseded whole-receipt layout proposal is not an approved feature. |
| 10 dated migration/restore receipts | [Backup history and current checks](backup/archive/README.md). Do not run historical incident commands on a live database. |
| Development work log, milestone list and engineering log | Git history for completed work; remaining items below. The short Claude entry is retained because it directs tools to AGENTS. |

For the original documents, use the immutable tree at commit `58fe4def6a5e07574947543b83051ebead53892a` or the local archive tag `archive/muledger-pre-doc-consolidation-20261127`. For example: `git show 58fe4de:docs/superpowers/plans/README.md`. New routine changes update the relevant maintained document, not a dated plan or changelog mirror.

**Unfinished work, not automatic authorization:** evaluate notifications for deletion/abnormal amounts/signing, richer reports/CSV and batch customer repair. Engineering follow-ups: selected service splits on the next relevant change, development dependency alerts, safe default-deny design for integrations, history archival/query performance, observability (Sentry or Prometheus/Grafana were proposals), API documentation, troubleshooting and i18n rules. Check current implementation and priorities before opening work. Channel-specific delivery/verification gates are in the [email](email-notification-operations.md) and [WhatsApp](whatsapp-notification-operations.md) manuals.

## June code audit: disposition by finding

The June checklist mixed changes already shipped with proposals. The evidence below is source/test evidence, not a new production inspection. Open items have a trigger for action; none authorizes a runtime change.

| ID | Disposition and evidence | Remaining action |
| --- | --- | --- |
| A1 | Closed: [production secret guard](../src/lib/security-config.ts) rejects known public placeholders as well as short values; [session tests](../src/lib/session.test.ts). | Keep the failure check when changing initialization. |
| A2 | Partial: [rate limiter](../src/lib/rate-limit.ts) sweeps expired keys on traffic but stores counts in process memory. | Before adding a replica, test shared limits and restart behaviour. |
| A3 | Conditional: [proxy](../Caddyfile) and [IP selection](../src/lib/rate-limit.ts) constrain forwarded headers under the intended ingress. Fallback IP headers are still used. | On any ingress change, verify trusted header replacement and that clients cannot reach the app directly. No site verification in this review. |
| A4 | Closed for the old default: [bootstrap](../src/lib/auth.ts) and [init service](../src/lib/init-service.ts) require a configured, non-default password; the [init route](../src/app/api/init/route.ts) is gated. | Do not reintroduce a fallback password. |
| A5 | Closed: no next-auth dependency in [manifest](../package.json) or [lockfile](../package-lock.json); sessions have their own implementation. | None. |
| B1 | Original order-balance path addressed: [money](../src/lib/money.ts) and [live balance](../src/lib/order-balance.ts) aggregate with Decimal; [balance tests](../src/lib/order-balance.test.ts) cover the shared rule. | Check cents and rounding when another financial calculation changes; this is not an all-services precision certification. |
| B2 | Closed: [outstanding grouping](../src/lib/dashboard-customer-outstanding.ts) keys by customer ID, or order ID if unbound; [tests](../src/lib/dashboard-customer-outstanding.test.ts). | Never group by display text. |
| B3 | Closed: [summary](../src/lib/dashboard-summary-service.ts) counts four kinds of pending request in the database, independent of list pagination. | None. |
| B4 | Closed: [upload validation](../src/lib/upload.ts) rejects NUL/invalid UTF-8 in text uploads; [tests](../src/lib/upload.test.ts). | None. |
| C1 | Partial: [matching](../src/lib/matching.ts) narrows and caps fallback candidates at 250. | Before growing the cap, measure missed/ambiguous matches against representative fixtures. |
| C2 | Partial: [summary](../src/lib/dashboard-summary-service.ts) has counts and bounded recent lists, but still reads visible invoice/order inputs for live balances. | Profile large visible scopes before redesigning aggregation; do not substitute an unchecked cached balance. |
| C3 | Open: [customer collision checks](../src/lib/customer-scope.ts) and [receipt matching](../src/lib/matching.ts) retain potentially large reads. | Measure rows/latency per owner, paginate or push filters down with completeness tests; no silent truncation. |
| C4 | Partial: [media route](../src/app/api/upload-image/route.ts) supports conditional reads/streaming but still checks ownership across resource types. | Profile cold and repeated reads; preserve authorization before a 304 or file response. [Route tests](../src/app/api/upload-image/route.test.ts). |
| D1 | Closed: [CI](../.github/workflows/ci.yml), [Dockerfile](../Dockerfile) and [npm startup](../package.json) use Node, with Node 22 in CI and image. | Keep major versions aligned. |
| D2 | Closed: [renderer](../src/lib/detail-export-image.ts) imports Resvg directly; [Next config](../next.config.ts) externalizes the native package. | Verify native rendering on any runtime change. |
| D3 | Closed: [TypeScript config](../tsconfig.json) enables noImplicitAny; CI typechecks. | None. |
| D4 | Open: [invoice service](../src/lib/invoice-service.ts) still spans multiple responsibilities. | Extract by responsibility on the next related business change, with behaviour tests; no standalone rewrite. |
| D5 | Server/API logging consolidated around the [logger](../src/lib/logger.ts); this does not establish site-level observability or certify every browser log. | Review sensitive fields on new log paths; keep browser diagnostics separate. |
| D6 | Open: [route guards](../src/lib/route-auth.ts) and integration credentials are explicit per route, not a repository-wide default-deny policy. | Before changing defaults, inventory public, session and service-token endpoints; regression-test all three. |

The pre-edit tree for the June plan and retired release notes is `c7d4bfec0bbe158e17f696a99937f68287b7c0e0`. Use `git show <commit>:<former-path>` for historical wording; never use an old release receipt as a live deployment instruction.
