/* eslint-disable @typescript-eslint/no-require-imports -- Standalone CommonJS entry point for the backup runner. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const [stage, target, verifiedHash] = process.argv.slice(2);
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

async function publish() {
  const root = path.dirname(path.dirname(stage));
  const stamp = /^muledger-(\d{8}-\d{6})$/.exec(path.basename(target))?.[1];
  requireSafe(stamp && path.basename(stage).startsWith(path.basename(target) + '-') &&
    path.dirname(stage) === path.join(root, '.staging') &&
    target === path.join(root, 'snapshots', stamp.slice(0, 4), stamp.slice(4, 6), stamp.slice(6, 8), 'muledger-' + stamp) &&
    fs.realpathSync(stage) === stage && fs.realpathSync(path.dirname(target)) === path.dirname(target) &&
    !exists(target) && digest(path.join(stage, 'manifest.json')) === verifiedHash);
  let method = 'directory';
  try {
    fs.renameSync(stage, target);
  } catch (error) {
    // SMB can deny the directory rename while the VM still has file handles.
    if (error.code !== 'EACCES' || exists(target)) throw error;
    await publishByFile(stamp);
    method = 'manifest-after-eacces';
  }
  requireSafe(await readMoved(() => digest(path.join(target, 'manifest.json'))) === verifiedHash);
  process.stdout.write(method);
}

async function publishByFile(stamp) {
  // All supported consumers require manifest.json. Its same-filesystem rename
  // commits the verified point; an interrupted directory is not a snapshot.
  const marker = path.join(stage, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const moved = [];
  const directories = [];
  function mkdir(p) {
    fs.mkdirSync(p, { mode: 0o700 });
    directories.push(p);
  }
  function move(name) {
    const from = path.join(stage, name);
    const to = path.join(target, name);
    requireSafe(fs.realpathSync(from) === from && fs.lstatSync(from).isFile() && !exists(to));
    fs.renameSync(from, to);
    moved.push([from, to]);
    return to;
  }
  try {
    mkdir(target);
    const payloads = [];
    for (const [kind, file] of [['database', 'trading_ledger-' + stamp + '.sql.gz'], ['media', 'upload-' + stamp + '.tar.gz']]) {
      mkdir(path.join(target, kind));
      const entry = manifest[kind];
      requireSafe(entry.file === kind + '/' + file);
      const data = move(entry.file);
      const checksum = move(entry.file + '.sha256');
      payloads.push({ entry, data, checksum, file });
    }
    const signature = move('manifest.json.sha256');
    for (const { entry, data, checksum, file } of payloads) {
      requireSafe(await readMoved(() => fs.readFileSync(checksum, 'utf8')) === entry.sha256 + '  ' + file + '\n' &&
        await readMoved(() => fs.statSync(data).size === entry.sizeBytes && digest(data) === entry.sha256));
    }
    requireSafe(await readMoved(() => fs.readFileSync(signature, 'utf8')) === verifiedHash + '  manifest.json\n' &&
      digest(marker) === verifiedHash);
    move('manifest.json');
  } catch (error) {
    if (!exists(path.join(target, 'manifest.json'))) {
      for (const [from, to] of moved.reverse()) {
        try { if (!exists(from)) fs.renameSync(to, from); } catch { /* Leave incomplete data for inspection. */ }
      }
      removeEmpty(directories.reverse());
    }
    throw error;
  }
  removeEmpty([path.join(stage, 'database'), path.join(stage, 'media'), stage]);
  console.error('Snapshot committed by atomic manifest rename after directory rename denial');
}

function removeEmpty(directories) {
  for (const d of directories) {
    try { fs.rmdirSync(d); } catch { console.error('WARN: Unpublished directory still busy'); }
  }
}

publish().catch(err => {
  console.error('Snapshot publication failed:', err.code || 'verification failed');
  process.exitCode = 1;
});
