import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fresh, scope, stamp, ttl, versionOnly } from './policy.mjs';
import { priorRun } from './remote.mjs';
import { installedInputs, plan, verify } from './local.mjs';

test('scope is additive and defaults to full; no isolated gates cached', () => {
  assert.equal(scope(['docs/verification.md']), 'docs');
  for (const file of ['src/components/ui/card.tsx', 'src/messages/zh.json', 'src/app/globals.css']) {
    assert.equal(scope([file]), 'ui');
    for (const sensitive of ['prisma/schema.prisma', 'src/lib/staff/session.ts', '.github/workflows/ci.yml',
      'src/lib/receipt-service.ts', 'package-lock.json', 'tests/e2e/mobile-lists.spec.ts', 'unknown']) {
      assert.equal(scope([file, sensitive]), 'full');
    }
  }
  for (const files of [[], ['src/lib/auth-service.ts'], ['src/components/ui/missing.tsx']]) {
    const { always, reusable } = plan(files);
    assert(always.some(t => t.includes('--coverage')));
    assert.deepEqual(reusable.map(t => t[0]), ['node_modules/.bin/tsc', 'node_modules/.bin/eslint']);
  }
  assert(plan(['src/messages/en.json']).reusable.some(t => t.includes('--findRelatedTests')));
  assert(!fresh(9, 8));
  assert(!fresh(9, 9 + ttl));
});

test('allow only canonical matching patch bumps, never dependencies or scripts', () => {
  const manifests = version => [{ version, scripts: { test: 'jest' } },
    { version, packages: { '': { version }, dep: { version: '1.0.0' } } }]
    .map(pkg => JSON.stringify(pkg, null, 2) + '\n');
  const before = manifests('1.0.9'), after = manifests('1.0.10');
  assert(versionOnly(before, after));
  assert(!versionOnly(before, [after[0], before[1]]));
  assert(!versionOnly(before, [after[0].replace('jest', 'true'), after[1]]));
  assert(!versionOnly(before, [after[0], after[1].replace('1.0.0', '1.0.1')]));
  assert(!versionOnly(before, manifests('2.0.0')));
});

function local(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, tasks: ['a', 'b'], now: () => 100, key: () => 'one', run: async () => {} };
}

test('cold checks overlap, exact repeat skips, drift/expiry/corruption cannot hit', async t => {
  const opts = local(t);
  let active = 0, max = 0;
  opts.run = async () => {
    max = Math.max(++active, max);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  };
  assert.equal(await verify(opts), 'ran');
  assert.equal(max, 2);
  assert.equal(await verify(opts), 'hit');
  assert.equal(await verify({ ...opts, now: () => 100 + ttl }), 'ran');
  assert.equal(await verify({ ...opts, key: () => 'two' }), 'ran');
  const file = join(opts.directory, 'success.json');
  writeFileSync(file, '{');
  assert.equal(await verify(opts), 'ran');
  writeFileSync(file, JSON.stringify({ success: true, id: 'one', time: 100 }));
  chmodSync(file, 0o644);
  assert.equal(await verify(opts), 'ran');
});

test('installed package and generated type changes invalidate; .next cache churn does not', t => {
  const { directory } = local(t);
  const key = () => {
    const entries = [];
    installedInputs(directory, entry => entries.push(entry));
    return JSON.stringify(entries);
  };
  const install = join(directory, 'deps');
  mkdirSync(install);
  symlinkSync(install, join(directory, 'node_modules'), 'dir');
  writeFileSync(join(install, 'lib.js'), 'one');
  const first = key();
  mkdirSync(join(directory, '.next/cache'), { recursive: true });
  writeFileSync(join(directory, '.next/cache/ignored'), 'build');
  assert.equal(first, key());
  writeFileSync(join(install, 'lib.js'), 'updated');
  const second = key();
  assert.notEqual(first, second);
  mkdirSync(join(directory, '.next/types'));
  writeFileSync(join(directory, '.next/types/app.ts'), 'export {}');
  assert.notEqual(second, key());
  symlinkSync(join(directory, '.next/types'), join(install, 'outside'), 'dir');
  assert.throws(key, /external/);
});

test('failure and mid-run changes never publish success', async t => {
  const opts = local(t);
  await assert.rejects(verify({ ...opts, run: async task => { if (task === 'b') throw Error('failed'); } }), /failed/);
  assert.equal(await verify(opts), 'ran');
  let count = 0;
  await assert.rejects(verify({ ...opts, key: () => String(++count) }), /changed/);
  assert.equal(await verify(opts), 'ran');
});

function evidence() {
  const repo = 'test/ledger', sha = 'a'.repeat(40), head = 'b'.repeat(40), tree = 'c'.repeat(40);
  const key = stamp(tree, 'base', ['22', 'browser']);
  const now = Date.now(), iso = new Date(now - 1000).toISOString();
  const source = { full_name: repo };
  const pr = { number: 8, merged_at: iso, merge_commit_sha: sha, head: { ref: 'demo', repo: source, sha: head },
    base: { ref: 'main', repo: source } };
  const run = { id: 13, pull_requests: [pr], path: '.github/workflows/ci.yml', event: 'pull_request',
    repository: source, head_repository: source, head_branch: 'demo', head_sha: head, run_attempt: 1,
    run_started_at: iso, updated_at: iso, status: 'completed', conclusion: 'success' };
  const jobs = ['validate', 'unit', 'offsite-drill', 'static', 'policy-' + key].map(name => ({
    name, run_id: 13, status: 'completed', conclusion: 'success',
    steps: ['Typecheck and lint', 'Mocked mobile layouts'].map(name => ({ name, conclusion: 'success' })),
  }));
  const get = async path => {
    if (path === 'commits/' + sha + '/pulls') return [pr];
    if (path === 'git/commits/' + head) return { tree: { sha: tree } };
    if (path === 'actions/workflows/ci.yml/runs?event=pull_request&head_sha=' + head) return { workflow_runs: [run] };
    if (path === 'actions/runs/13/attempts/1/jobs') return { jobs };
    throw Error('Unexpected source');
  };
  return { repo, sha, tree, key, now, get, pr, run, jobs };
}

test('same-tree GitHub evidence only; runner/tool, test, base or policy drift misses', async () => {
  const e = evidence();
  assert.equal(await priorRun(e), 13);
  for (const key of [stamp(e.tree, 'other', ['22', 'browser']), stamp(e.tree, 'base', ['23', 'browser']),
    stamp('other', 'base', ['22', 'browser']), 'forged']) {
    assert.equal(await priorRun({ ...e, key }), undefined);
  }
});

test('wrong repo/PR, partial success, missing proof, stale run and rerun fail closed', async () => {
  for (const invalidate of [
    e => { e.pr.head.repo = { full_name: 'other/repo' }; },
    e => { e.run.pull_requests = []; }, e => { e.run.event = 'push'; },
    e => { e.run.run_attempt++; }, e => { e.run.conclusion = 'failure'; },
    e => { e.jobs.pop(); }, e => { e.jobs[3].steps[0].conclusion = 'skipped'; },
    e => { e.jobs[2].conclusion = 'failure'; }, e => { e.now += ttl; },
    e => { e.tree = 'different'; }, e => { e.pr.merge_commit_sha = 'other'; },
  ]) {
    const e = evidence();
    invalidate(e);
    assert.equal(await priorRun(e), undefined);
  }
});
