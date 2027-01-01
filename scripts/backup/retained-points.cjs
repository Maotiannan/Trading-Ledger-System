/* eslint-disable @typescript-eslint/no-require-imports -- Same code runs on the host and in the isolated reader. */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function regular(file, maxBytes) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > maxBytes || fs.realpathSync(file) !== file) throw Error('unsafe file');
  return fs.readFileSync(file);
}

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

function inspect(root, entries) {
  return entries.map(({point,hash}) => {
    if (!/^snapshots\/(\d{4})\/(\d{2})\/(\d{2})\/muledger-\1\2\3-\d{6}$/.test(point)) throw Error('unsafe path');
    try {
      const file = path.join(root, point, 'manifest.json');
      const actual = createHash('sha256').update(regular(file, 65536)).digest('hex');
      if (hash && hash !== actual) return 'invalid';
      return regular(file + '.sha256', 1024).toString() === actual + '  manifest.json\n' ? 'ok' : 'invalid';
    } catch (e) {
      return e.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
  });
}

function save(state, result) {
  if (!path.isAbsolute(state) || fs.realpathSync(state) !== state) throw Error('invalid state');
  const file = path.join(state, 'inventory-status.json');
  const temp = file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ checkedAt:new Date().toISOString(), ...result }) + '\n',
    {flag:'wx', mode:0o600});
  fs.renameSync(temp,file);
}

function audit() {
  const env = process.env;
  const state = env.MULEDGER_OFFSITE_STATE;
  const root = env.MULEDGER_LOCAL_BACKUP_ROOT;
  // Do not leave a previous successful audit in force on timeout or malformed input.
  save(state, {ok:false});
  const items = points(state, Number(env.LOCAL_RETENTION_DAYS));
  const host = inspect(root, items);
  const args = ['run', '--rm', '--pull', 'never', '-i', '--read-only', '--network', 'none',
    '--memory', '64m', '--memory-swap', '64m', '--cpus', '0.25', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--log-driver', 'none',
    '--tmpfs', '/var/lib/mysql:ro,noexec,nosuid,size=1m',
    '--mount', 'type=bind,source=' + root + ',target=/backup,readonly',
    '--mount', 'type=bind,source=' + __filename + ',target=/audit.cjs,readonly',
    '--entrypoint', 'node', env.MULEDGER_BACKUP_DOCKER_IMAGE, '/audit.cjs', '--reader'];
  const child = require('node:child_process').spawnSync(env.DOCKER_BIN, args, {
    input: JSON.stringify(items), encoding:'utf8', timeout:60000,
    env:{ PATH:env.PATH, HOME:env.HOME, DOCKER_HOST:env.DOCKER_HOST, DOCKER_CONTEXT:env.DOCKER_CONTEXT },
  });
  if (child.status !== 0) throw Error('reader unavailable');
  const reader = JSON.parse(child.stdout);
  if (!Array.isArray(reader) || reader.length !== items.length ||
      reader.some(x => !['ok','invalid','missing','unreadable'].includes(x))) throw Error('reader mismatch');
  const result = {
    ok:true, checked:items.length,
    missing:reader.filter(s => s === 'missing').length,
    invalid:reader.filter(s => s === 'invalid').length,
    unreadable:reader.filter(s => s === 'unreadable').length,
    hostDifferences:reader.filter((s,i) => s !== host[i]).length,
  };
  save(state, result);
  if (!items.length || result.missing || result.invalid || result.unreadable || result.hostDifferences) process.exitCode=1;
}

if (require.main === module) {
  try {
    if (process.argv[2] === '--reader') {
      process.stdout.write(JSON.stringify(inspect('/backup', JSON.parse(fs.readFileSync(0,'utf8')))));
    } else {
      audit();
    }
  } catch {
    console.error('Retained point audit unavailable');
    process.exitCode = 2;
  }
}
module.exports = {points, inspect};
