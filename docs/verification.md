# Daily verification

Use Node 22, `npm ci` and `npx prisma generate` in a clean development checkout.
Run **`npm run verify`** after edits. It compares the merge base with local
`origin/main` including staged, unstaged and new files. To inspect a clean
checkout against a known base use `npm run verify -- --base HEAD^1`.
`npm run verify -- --static` checks docs, types and lint only, not a test pass.

- Docs only: check maintained links and retired paths. Common UI controls,
  locales and layout styles: types, lint and related Jest tests (component
  suites for CSS). No related tests is not a pass. An accompanying patch bump
  is allowed only if both manifests are otherwise byte-identical, including
  the root package in the lockfile. A version bump by itself is not a shortcut.
- Other, deleted source, empty or uncertain scope: local types, lint, Jest
  coverage and verification policy tests. Type and lint results can be reused;
  the broad test suite always runs. Inspect RUN and LOCAL HIT lines. The
  six-hour local receipt is private to this checkout and OS user under the
  temporary directory. CI never consumes it. Source, tools, installed packages,
  generated types, test commands and environment participate in invalidation.
  A private environment file disables reuse. Keep the same checkout and temp
  root. Shared node_modules is resolved to its real directory; links outside it
  disable reuse. Generated Next types count, ordinary .next cache writes do not.
- Keep isolated database and browser work on CI by default. If required locally,
  use the established isolated procedures and check ports and networks first;
  never parallelize the shared local Docker suites. The explicit
  `npm run test:ci` remains available for a full isolated machine.

## Remote boundaries

Every PR runs the checks on fresh runners. The required `validate` check
aggregates static work, Jest coverage, verification policy, API, reliability
and Playwright. API, reliability and browser shards use different VMs.
`offsite-drill` remains separate and always restores. A main push may reuse
only typecheck, lint and the API-mocked mobile layout file after a narrow UI
or docs change. GitHub must confirm a single recently successful same-repo
PR run for the merged head, matching checkout tree, parent, workflow, lock,
tests and runner/tool fingerprint. Missing metadata (including after branch
deletion), a rerun, a merge conflict resolution or API errors mean rerun.
No local receipts, logs, PR artifacts or branch-supplied success flags count.

Never reuse permissions, storage, migration, backup restore or live site checks.
Do not skip native candidate validation, release preflight or health probes.

For a repeatable local comparison, time `npm run verify -- --static` twice
on an unchanged clean checkout with a fresh private TMPDIR shared between runs.
The first run pays the real checks. Compare the second only to a repeated run
of those same checks, not to the end-to-end CI duration. For a UI sample edit
the pagination component in isolation and time `npm run verify` twice.
Run `node --test scripts/verify/*.checks.mjs` to exercise failure and trust paths.
