import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fresh, git, hash, scope, scopedFiles } from './policy.mjs';

const split = s => s.split('\0').filter(Boolean);
const commandEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_OPTIONS', 'NODE_ENV']
  .map(name => [name, process.env[name]]));
export function changed(ref = 'origin/main') {
  const revision = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  const base = git('merge-base', 'HEAD', revision);
  return scopedFiles([...new Set([...split(git('diff', '--name-only', '--no-renames', '-z', base)),
    ...split(git('ls-files', '--others', '--exclude-standard', '-z'))])].sort(), base);
}

export function plan(files, staticOnly = false) {
  const kind = scope(files);
  const targets = files.filter(f => /\.(tsx|json)$/.test(f));
  const small = kind === 'ui' && files.every(f => existsSync(f));
  const always = [['node', 'scripts/check-maintenance-docs.mjs']];
  const reusable = [];
  if (kind !== 'docs' || staticOnly) {
    const lint = small ? targets.filter(f => f.endsWith('.tsx')) : [];
    reusable.push(['node_modules/.bin/tsc', '--noEmit', '--incremental', 'false'],
      ['node_modules/.bin/eslint', ...(lint.length ? lint : ['.'])]);
    if (!staticOnly) {
      if (small) {
        reusable.push(['node_modules/.bin/jest', '--runInBand', ...(files.some(f => f.endsWith('.css'))
          ? ['--testPathPatterns=src/components/'] : ['--findRelatedTests', ...targets])]);
      } else {
        always.push(['node_modules/.bin/jest', '--runInBand', '--coverage'],
          ['node', '--test', ...readdirSync('scripts/verify').filter(f => f.endsWith('.checks.mjs')).map(f => 'scripts/verify/' + f)]);
      }
    }
  }
  return { always, reusable };
}

// Only a same-user local shortcut, never accepted by CI. Detect in-place
// dependency edits too: a lockfile alone cannot identify an installed tree.
export function inputs(tasks) {
  if (process.env.CI || process.platform === 'win32' || readdirSync('.').some(f => f.startsWith('.env') && f !== '.env.example')) return;
  const h = createHash('sha256');
  const add = value => h.update(JSON.stringify(value) + '\0');
  add(['local-v1', process.cwd(), process.execPath, process.versions, process.arch, process.platform,
    execFileSync('npm', ['--version'], { encoding: 'utf8' }), commandEnv, tasks, git('rev-parse', 'HEAD')]);
  const extra = split(git('ls-files', '--others', '--exclude-standard', '-z'));
  if (extra.some(path => !/^(src|scripts|tests|docs)\/[\w./()[\]-]+\.(tsx?|mjs|css|md|json)$/.test(path))) return;
  for (const path of [...split(git('ls-files', '--cached', '-z')), ...extra]) {
    if (!lstatSync(path).isFile() || (path !== '.env.example' && /(^|\/)(\.env[^/]*|[^/]+\.(key|pem))$/.test(path))) return;
    add([path, hash(readFileSync(path))]);
  }
  installedInputs(process.cwd(), add);
  return h.digest('hex');
}

export function installedInputs(root, add) {
  const modules = realpathSync(join(root, 'node_modules'));
  add(modules);
  function visit(path) {
    for (const file of readdirSync(path, { withFileTypes: true })) {
      const p = join(path, file.name);
      if (file.isDirectory()) visit(p);
      else {
        if (file.isSymbolicLink() && !realpathSync(p).startsWith(modules + sep)) throw Error('external dependency');
        const st = lstatSync(p);
        add([p, st.dev, st.ino, st.size, st.ctimeMs, st.mtimeMs]);
      }
    }
  }
  visit(modules);
  // Next's cache and chunks are not type inputs; next-env and generated types are.
  const nextEnv = join(root, 'next-env.d.ts');
  if (existsSync(nextEnv)) add(hash(readFileSync(nextEnv)));
  for (const dir of readdirSync(root).filter(f => f.startsWith('.next'))) {
    for (const suffix of ['types', 'dev/types']) {
      const generated = resolve(root, dir, suffix);
      if (existsSync(generated)) visit(generated);
    }
  }
}

function privatePath(path, directory) {
  const st = lstatSync(path);
  return (directory ? st.isDirectory() : st.isFile()) && st.uid === process.getuid() && (st.mode & 0o077) === 0;
}

export async function verify({ tasks, key, directory, run, now = Date.now }) {
  let id;
  const file = join(directory, 'success.json');
  try {
    id = key();
    if (id) {
      if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
      if (!privatePath(directory, true)) throw Error('untrusted directory');
      if (existsSync(file) && privatePath(file, false)) {
        let prior;
        try { prior = JSON.parse(readFileSync(file, 'utf8')); } catch { prior = {}; }
        if (prior?.id === id && prior.success === true && fresh(prior.time, now())) return 'hit';
      }
    }
  } catch { id = undefined; }
  if (id && existsSync(file) && !privatePath(file, false)) id = undefined;
  if (id) rmSync(file, { force: true });
  const results = await Promise.allSettled(tasks.map(run));
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
  if (id) {
    if (id !== key()) throw Error('Inputs changed during verification; rerun.');
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify({ id, time: now(), success: true }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  }
  return 'ran';
}

export function run([bin, ...args]) {
  console.log('RUN', bin, ...args);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: 'inherit', env: commandEnv });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error(bin + ' failed: ' + code)));
  });
}

export async function daily(files, staticOnly = false) {
  const { always, reusable } = plan(files, staticOnly);
  const directory = join(tmpdir(), 'ledger-verify-' + hash(process.cwd()).slice(0, 24));
  console.log('Local only. CI still requires unit coverage, API, browser, reliability and recovery.');
  const results = await Promise.allSettled([
    ...always.map(run),
    ...(reusable.length ? [verify({ tasks: reusable, key: () => inputs(reusable), run, directory })] : []),
  ]);
  if (results.some(r => r.status === 'fulfilled' && r.value === 'hit')) {
    console.log('LOCAL HIT, skipped:', reusable.map(t => t.join(' ')).join('; '));
  }
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const staticOnly = args[0] === '--static';
  if (staticOnly) args.shift();
  if (args.length && (args.length !== 2 || args[0] !== '--base')) throw Error('Usage: npm run verify -- [--static] [--base REF]');
  let files;
  try { files = changed(args[1]); } catch { files = []; }
  await daily(files, staticOnly);
}
