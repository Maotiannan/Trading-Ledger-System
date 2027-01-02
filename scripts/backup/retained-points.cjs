/* eslint-disable @typescript-eslint/no-require-imports -- Same code runs on the host and in the isolated reader. */
const fs = require('node:fs');
const path = require('node:path');
const { regular, inspect } = require('./retained-reader.cjs');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

function points(state, days) {
  if (!Number.isSafeInteger(days) || days < 0) throw Error('invalid retention');
  const directory = path.join(state, 'receipts');
  const cutoff = new Date(Date.now() - days * 86400000);
  cutoff.setMinutes(cutoff.getMinutes() - cutoff.getTimezoneOffset());
  const oldest = days ? cutoff.toISOString().slice(0, 10).replaceAll('-', '') : '00000000';
  const items = [];
  for (const name of fs.readdirSync(directory)) {
    if (!/^\d{8}-\d{6}\.json$/.test(name) || name.slice(0,8) < oldest) continue;
    const { point, result, source_manifest_sha256: hash } = JSON.parse(regular(path.join(directory, name), 65536));
    const expected = 'snapshots/' + name.slice(0,4) + '/' + name.slice(4,6) + '/' + name.slice(6,8) + '/muledger-' + name.slice(0,15);
    if (point !== expected || !['SUCCESS','ALREADY_PRESENT'].includes(result) ||
        (hash !== undefined && !/^[a-f0-9]{64}$/.test(hash))) throw Error('receipt mismatch');
    items.push({point, hash});
  }
  return items;
}

function save(state, result) {
  if (!path.isAbsolute(state) || fs.realpathSync(state) !== state) throw Error('invalid state');
  const file = path.join(state, 'inventory-status.json');
  const temp = file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ checkedAt:new Date().toISOString(), ...result }) + '\n',
    {flag:'wx', mode:0o600});
  fs.renameSync(temp,file);
}

// A synchronous open on a mounted volume can block even the Node event loop.
// Only the supervisor writes status. Never let a timed-out worker publish late.
function bounded(bin, args, env, input, ms, parse = JSON.parse) {
  return new Promise(resolve => {
    const child = spawn(bin, args, { env, stdio:['pipe','pipe','ignore'] });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
      resolve({status:'TIMEOUT'});
    }, ms);
    child.stdin.on('error', () => {}); // The reader may exit before consuming stdin.
    child.stdin.end(JSON.stringify(input));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 1024 * 1024) child.kill('SIGKILL');
    });
    child.once('error', () => { clearTimeout(timer); resolve({status:'FAILED'}); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) {
        try { return resolve({status:'OK', data:parse(stdout)}); } catch { /* incomplete response */ }
      }
      resolve({status:code === 124 ? 'TIMEOUT' : 'FAILED'});
    });
  });
}

// --rm only runs after a container exits. A stalled attach can leave it in Created.
async function reapUnstarted(bin, env, label) {
  const run = args => bounded(bin, args, env, null, 3000, text => text.trim());
  const list = () => run(['ps','-a','--no-trunc','--filter','label=' + label,'--format','{{.ID}} {{.State}}']);
  const first = await list();
  if (first.data === '') return 'ABSENT';
  const id = /^([0-9a-f]{64}) created$/.exec(first.data)?.[1];
  if (!id) return 'UNCONFIRMED';
  await run(['rm',id]); // Never force removal or remove volumes.
  return (await list()).data === '' ? 'REMOVED' : 'UNCONFIRMED';
}

function view(result, count) {
  if (result.status !== 'OK') return result;
  if (!Array.isArray(result.data) || result.data.length !== count ||
      result.data.some(s => !['ok','invalid','missing','unreadable'].includes(s))) return {status:'FAILED'};
  return result;
}

async function audit({platform = process.platform, compareHost = false, localMs = 15000, dockerMs = 60000} = {}) {
  const env = process.env;
  const state = env.MULEDGER_OFFSITE_STATE;
  const root = env.MULEDGER_LOCAL_BACKUP_ROOT;
  const current = env.MULEDGER_PUBLISHED_POINT;
  // Do not leave a previous successful audit in force on timeout or malformed input.
  save(state, {ok:false});
  const receipts = await bounded(process.execPath, [__filename, '--receipts'], {
    TZ:env.TZ, MULEDGER_OFFSITE_STATE:state, LOCAL_RETENTION_DAYS:env.LOCAL_RETENTION_DAYS,
  }, null, localMs);
  if (receipts.status !== 'OK') {
    save(state, {ok:false, receipts:receipts.status, readerView:'NOT_RUN', hostView:'NOT_RUN'});
    return 2;
  }
  const items = receipts.data;
  // Also check the just-published point when a failed handoff left no receipt.
  const bound = !current || items.some(item => item.point === current && item.hash);
  if (current && !items.some(item => item.point === current)) items.push({point:current});
  const label = 'muledger.retention.reader=' + randomUUID();
  const dockerEnv = {PATH:env.PATH, HOME:env.HOME, DOCKER_HOST:env.DOCKER_HOST, DOCKER_CONTEXT:env.DOCKER_CONTEXT};
  const args = ['run', '--rm', '--init', '--label', label, '--pull', 'never', '-i', '--read-only', '--network', 'none',
    '--memory', '64m', '--memory-swap', '64m', '--cpus', '0.25', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--log-driver', 'none',
    '--tmpfs', '/var/lib/mysql:ro,noexec,nosuid,size=1m',
    '--mount', 'type=bind,source=' + root + ',target=/backup,readonly',
    '--entrypoint', '/usr/bin/timeout', env.MULEDGER_BACKUP_DOCKER_IMAGE,
    '--kill-after=3s', '50s', 'node', '-e', fs.readFileSync(require.resolve('./retained-reader.cjs'),'utf8'),
    '--', '--reader'];
  // macOS may prompt indefinitely for Network Volumes access from launchd.
  // Use the publisher's actual view, not an unattended host open on that mount.
  const readerOnly = platform === 'darwin' && env.MULEDGER_BACKUP_REQUIRED_MOUNT && !compareHost;
  const [reader, host] = (await Promise.all([
    bounded(env.DOCKER_BIN, args, dockerEnv, items, dockerMs),
    readerOnly ? {status:'NOT_REQUESTED'} :
      bounded(process.execPath, [__filename, '--host'], {MULEDGER_LOCAL_BACKUP_ROOT:root}, items, localMs),
  ])).map(r => view(r,items.length));
  const count = (v, value) => v.data?.filter(s => s === value).length ?? null;
  const result = {
    ok:reader.status === 'OK' && (host.status === 'OK' || host.status === 'NOT_REQUESTED'),
    receipts:bound ? 'OK' : 'CURRENT_UNBOUND', readerView:reader.status, hostView:host.status,
    readerCleanup:reader.status === 'TIMEOUT' ? await reapUnstarted(env.DOCKER_BIN,dockerEnv,label) : 'NOT_NEEDED',
    currentView:reader.data?.[items.findIndex(item => item.point === current)]?.toUpperCase() ?? 'UNKNOWN',
    checked:reader.data?.length ?? 0, missing:count(reader,'missing'),
    invalid:count(reader,'invalid'), unreadable:count(reader,'unreadable'), hostMissing:count(host,'missing'),
    hostDifferences:reader.data && host.data ? reader.data.filter((s,i) => s !== host.data[i]).length : null,
  };
  save(state, result);
  if (!result.ok) return 2;
  return !bound || !items.length || result.missing || result.invalid || result.unreadable || result.hostDifferences ? 1 : 0;
}

async function main() {
  const mode = process.argv[2];
  if (mode === '--host') {
    process.stdout.write(JSON.stringify(inspect(process.env.MULEDGER_LOCAL_BACKUP_ROOT, JSON.parse(fs.readFileSync(0,'utf8')))));
  } else if (mode === '--receipts') {
    process.stdout.write(JSON.stringify(points(process.env.MULEDGER_OFFSITE_STATE, Number(process.env.LOCAL_RETENTION_DAYS))));
  } else if (!mode || mode === '--compare-host') {
    process.exitCode = await audit({compareHost:mode === '--compare-host'});
  } else throw Error('unknown mode');
}
if (require.main === module) main().catch(() => {
  console.error('Retained point audit unavailable');
  process.exitCode = 2;
});
module.exports = {points, inspect, audit};
