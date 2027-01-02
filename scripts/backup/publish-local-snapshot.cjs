/* eslint-disable @typescript-eslint/no-require-imports -- Standalone CommonJS entry point for the backup runner. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const [root, ticket, action] = process.argv.slice(2);
let step = 'input';
function report(error) {
  const syscall = ['open','read','close','lstat','stat','realpath','rename','mkdir','scandir','write'].includes(error?.syscall)
    ? error.syscall : 'other';
  const errno = ['EIO','ENOENT','EACCES','EEXIST','EBUSY','ESTALE','EPERM','ENOSPC','EROFS','ENOTDIR','ENOTEMPTY','ELOOP','EXDEV'].includes(error?.code)
    ? error.code : 'other';
  console.error('Snapshot publication failed: step=' + step + ' syscall=' + syscall + ' errno=' + errno);
}
const exists = p => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
function requireSafe(ok) {
  if (!ok) throw new Error('Unsafe snapshot publication');
}

function digest(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    let n;
    while ((n = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// A Docker/SMB lookup can succeed before open(2) sees the renamed file.
// Only repeat the read, never a rename, a checksum mismatch or an I/O error.
async function readMoved(read) {
  for (const delay of [50, 150, 300, 600, 1200]) {
    try { return read(); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await wait(delay);
    }
  }
  return read();
}

function directory(dir) {
  const stat = fs.lstatSync(dir, {bigint:true});
  requireSafe(stat.isDirectory() && fs.realpathSync(dir) === dir);
  return stat;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  requireSafe(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file);
}

function mkdir(dir) {
  if (!exists(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  directory(dir);
}

function removeEmpty(dirs) {
  for (const dir of dirs) {
    try { fs.rmdirSync(dir); } catch (error) {
      if (error.code !== 'ENOENT') console.error('WARN: Publication directory still busy');
    }
  }
}

const identity = st => [st.dev, st.ino, st.uid].join(':');

function owned(dir, expected) {
  const st = directory(dir);
  requireSafe(expected === identity(st));
  return st;
}

function checkSeal(verified, original) {
  const actual = directory(verified);
  requireSafe(actual.uid === original.uid && actual.dev === original.dev && fs.readdirSync(verified).length === 0);
  return identity(actual);
}

// Only the creating worker knows both identities captured before the dump.
// A later --resume never enters this path, even with a correct manifest hash.
async function seal(stage, verified, stamp, hash) {
  const lock = path.join(root, '.backup.lock');
  const marker = path.join(stage, 'manifest.json');
  function custody() {
    step = 'seal-custody';
    owned(lock, process.env.LOCK_ID);
    return owned(stage, process.env.STAGE_ID);
  }
  let landedId;
  custody();
  step = 'seal-reserve';
  requireSafe(!exists(verified));
  try {
    step = 'seal-manifest';
    regular(marker);
    requireSafe(digest(marker) === hash);
    custody();
    step = 'seal-mkdir';
    fs.mkdirSync(verified, {mode:0o700});
  } catch (error) {
    const creating = step === 'seal-mkdir';
    if (error.code !== 'EIO' || (!creating && step !== 'seal-manifest') ||
        process.env.MULEDGER_SEAL_RECHECK !== '1') throw error;
    report(error);
    fs.writeSync(3, 'SEAL_RECHECK=1\n');
    const original = custody();
    step = 'seal-recheck';
    const landed = exists(verified);
    requireSafe(!landed || creating);
    if (landed) landedId = checkSeal(verified, original);
    step = 'seal-payload';
    await checkFiles(stage, stamp, hash);
    custody();
    if (!landed) {
      // One exclusive creation after proving absence and revalidating all six files.
      step = 'seal-recreate';
      fs.mkdirSync(verified, {mode:0o700});
    }
  }
  const original = custody();
  step = 'seal-confirm';
  const confirmedId = checkSeal(verified, original);
  requireSafe(!landedId || confirmedId === landedId);
  fs.writeSync(3, 'VERIFIED_PENDING=' + ticket + '\n');
  return confirmedId;
}

async function publish() {
  const match = /^(\d{8}-\d{6})-(\d+)-([0-9a-f]{64})$/.exec(ticket);
  requireSafe(match && ['begin', 'resume'].includes(action));
  const [, stamp, pid, hash] = match;
  const staging = path.join(root, '.staging');
  const stage = path.join(staging, 'muledger-' + stamp + '-' + pid);
  // An empty directory is durable across worker exits and needs no open SMB handle.
  const verified = path.join(staging, '.verified-' + ticket);
  step = 'root';
  directory(root);
  directory(staging);
  const sealId = action === 'begin' ? await seal(stage, verified, stamp, hash) : null;
  step = 'parent';
  let parent = root;
  for (const part of ['snapshots', stamp.slice(0, 4), stamp.slice(4, 6), stamp.slice(6, 8)]) {
    parent = path.join(parent, part);
    mkdir(parent);
  }
  const target = path.join(parent, 'muledger-' + stamp);
  const owner = path.join(target, '.publishing-' + ticket);
  const committed = path.join(target, 'manifest.json');
  let method = 'directory';
  step = 'target';
  if (exists(target)) {
    directory(target);
    requireSafe(action === 'resume');
    if (exists(committed)) {
      step = 'verify-committed';
      await checkFiles(target, stamp, hash);
      if (exists(owner)) removeEmpty([owner]);
      removeEmpty([verified]);
      process.stdout.write('already-published');
      return;
    }
    directory(owner);
  }
  step = 'verify-seal';
  owned(path.join(root, '.backup.lock'), process.env.LOCK_ID);
  const original = action === 'begin' ? owned(stage, process.env.STAGE_ID) : directory(stage);
  const currentId = checkSeal(verified, original);
  requireSafe(!sealId || currentId === sealId);
  if (!exists(target)) {
    step = 'verify-stage';
    if (action === 'resume') await checkFiles(stage, stamp, hash);
    step = 'directory-rename';
    try {
      fs.renameSync(stage, target);
    } catch (error) {
      if (error.code !== 'EACCES') throw error;
      step = 'reserve';
      if (exists(target)) throw error;
      fs.mkdirSync(target, { mode: 0o700 });
      fs.mkdirSync(owner, { mode: 0o700 });
      console.error('Directory rename denied; publishing by atomic manifest rename');
    }
  }
  step = 'owner';
  if (exists(owner)) {
    method = 'manifest-after-eacces';
    directory(owner);
    // Resume only our own reservation. Each file must exist on exactly one side.
    for (const dir of ['database', 'media']) mkdir(path.join(target, dir));
    const marker = path.join(stage, 'manifest.json');
    regular(marker);
    requireSafe(digest(marker) === hash);
    step = 'file-move';
    for (const file of [...payloads(stamp).flatMap(([, name]) => [name, name + '.sha256']), 'manifest.json.sha256']) {
      const from = path.join(stage, file);
      const to = path.join(target, file);
      if (exists(to)) {
        requireSafe(action === 'resume' && !exists(from));
        regular(to);
      } else {
        regular(from);
        fs.renameSync(from, to);
      }
    }
    step = 'verify-target';
    await checkFiles(target, stamp, hash, marker);
    step = 'manifest-commit';
    requireSafe(!exists(committed));
    fs.renameSync(marker, committed);
    removeEmpty([owner, path.join(stage, 'database'), path.join(stage, 'media'), stage]);
    console.error('Snapshot committed by atomic manifest rename after directory rename denial');
  }
  step = 'readback';
  await readMoved(() => {
    directory(target);
    regular(committed);
    requireSafe(digest(committed) === hash);
  });
  removeEmpty([verified]);
  process.stdout.write(method);
}

function payloads(stamp) {
  return [['database', 'database/trading_ledger-' + stamp + '.sql.gz'], ['media', 'media/upload-' + stamp + '.tar.gz']];
}

async function checkFiles(dir, stamp, hash, marker = path.join(dir, 'manifest.json')) {
  const read = (file, fn) => readMoved(() => { regular(file); return fn(file); });
  const text = file => read(file, p => fs.readFileSync(p, 'utf8'));
  requireSafe(await read(marker, digest) === hash &&
    await text(path.join(dir, 'manifest.json.sha256')) === hash + '  manifest.json\n');
  const manifest = JSON.parse(await text(marker));
  requireSafe(manifest.formatVersion === 1 && manifest.project === 'muledger' && manifest.databaseName === 'trading_ledger');
  for (const [kind, name] of payloads(stamp)) {
    const entry = manifest[kind];
    const data = path.join(dir, name);
    requireSafe(entry.file === name &&
      await text(data + '.sha256') === entry.sha256 + '  ' + path.basename(name) + '\n' &&
      await read(data, file => fs.statSync(file).size === entry.sizeBytes && digest(file) === entry.sha256));
  }
}

publish().catch(err => {
  report(err);
  process.exitCode = 1;
});
