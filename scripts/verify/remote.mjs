import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fresh, git, hash, scope, scopedFiles, stamp } from './policy.mjs';

// Read GitHub-owned run/job metadata only. No caches, artifacts, PR comments or local receipts.
export async function priorRun({ repo, sha, tree, key, now, get }) {
  const pulls = await get('commits/' + sha + '/pulls');
  if (pulls.length !== 1) return;
  const [pr] = pulls;
  const merged = Date.parse(pr.merged_at);
  if (!fresh(merged, now) || pr.merge_commit_sha !== sha || pr.base.repo.full_name !== repo ||
      pr.base.ref !== 'main' || pr.head.repo?.full_name !== repo || !/^[a-f0-9]{40}$/.test(pr.head.sha)) return;
  if ((await get('git/commits/' + pr.head.sha)).tree.sha !== tree) return;
  const { workflow_runs: runs } = await get('actions/workflows/ci.yml/runs?event=pull_request&head_sha=' + pr.head.sha);
  // Do not fish for an older pass after a failure/rerun.
  if (runs.length !== 1) return;
  const [run] = runs;
  const end = Date.parse(run.updated_at);
  if (run.path !== '.github/workflows/ci.yml' || run.event !== 'pull_request' ||
      !run.pull_requests?.some(p => p.number === pr.number && p.base.ref === 'main' && p.head.sha === pr.head.sha) ||
      run.head_repository?.full_name !== repo || run.repository.full_name !== repo ||
      run.head_branch !== pr.head.ref || run.head_sha !== pr.head.sha || run.run_attempt !== 1 ||
      run.status !== 'completed' || run.conclusion !== 'success' || !fresh(end, now) || end > merged ||
      !fresh(Date.parse(run.run_started_at), now) || Date.parse(run.run_started_at) > end || !Number.isSafeInteger(run.id)) return;
  const { jobs } = await get('actions/runs/' + run.id + '/attempts/1/jobs');
  const passed = name => jobs.find(job => job.run_id === run.id && job.name === name &&
    job.status === 'completed' && job.conclusion === 'success');
  if (!passed('validate') || !passed('offsite-drill') || !passed('unit') || !passed('policy-' + key) ||
      !['Typecheck and lint', 'Mocked mobile layouts'].every(name =>
        passed('static')?.steps.some(step => step.name === name && step.conclusion === 'success'))) return;
  return run.id;
}

async function decide(env) {
  const { GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, ImageVersion, ImageOS } = env;
  if (!ImageVersion || !ImageOS || git('rev-parse', 'HEAD') !== sha || !['pull_request','push'].includes(event)) return {};
  const base = git('rev-parse', 'HEAD^1');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const files = git('diff', '--no-renames', '--name-only', '-z', base, 'HEAD').split('\0').filter(Boolean);
  if (scope(scopedFiles(files, base)) === 'full') return {};
  const key = stamp(tree, base, [repo, ImageOS, ImageVersion, process.arch, process.versions,
    execFileSync('npm', ['--version'], { encoding: 'utf8' }),
    hash(readFileSync('node_modules/playwright-core/browsers.json')),
    hash(execFileSync('dpkg-query', ['-W'])), env.LANG, env.TZ]);
  if (event === 'pull_request') return { key };
  if (env.GITHUB_REF !== 'refs/heads/main' || env.PREVIOUS !== base || !env.GH_TOKEN) return {};
  const signal = AbortSignal.timeout(12000);
  const get = async path => {
    const response = await fetch('https://api.github.com/repos/' + repo + '/' + path, {
      signal, redirect: 'error', headers: { Authorization: 'Bearer ' + env.GH_TOKEN, 'User-Agent': 'ledger-ci' },
    });
    if (!response.ok) throw Error('No trusted evidence');
    return response.json();
  };
  return { reuse: await priorRun({ repo, sha, tree, key, now: Date.now(), get }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { key, reuse } = await decide(process.env).catch(() => ({}));
  appendFileSync(process.env.GITHUB_OUTPUT, 'key=' + (key ?? 'full') + '\nreuse=' + (reuse ?? '') + '\n');
  console.log(reuse ? 'Reuse typecheck, lint and mocked mobile layouts from PR run ' + reuse :
    'Run typecheck, lint and mocked mobile layouts (no eligible PR result)');
  console.log('Always run policy, full Jest coverage, isolated API, browser shards, reliability and offsite restore.');
}
