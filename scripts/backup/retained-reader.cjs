/* eslint-disable @typescript-eslint/no-require-imports -- Same code runs on the host and in the isolated reader. */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function regular(file, maxBytes) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > maxBytes || fs.realpathSync(file) !== file) throw Error('unsafe file');
  return fs.readFileSync(file);
}

function inspect(root, entries) {
  const snapshots = path.join(root, 'snapshots');
  if (fs.realpathSync(snapshots) !== snapshots || !fs.lstatSync(snapshots).isDirectory()) {
    throw Error('reader root unavailable');
  }
  return entries.map(({point,hash}) => {
    if (!/^snapshots\/(\d{4})\/(\d{2})\/(\d{2})\/muledger-\1\2\3-\d{6}$/.test(point)) throw Error('unsafe path');
    try {
      const file = path.join(root, point, 'manifest.json');
      const bytes = regular(file, 65536);
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (hash && hash !== actual) return 'invalid';
      const manifest = JSON.parse(bytes);
      const stamp = point.slice(-15);
      if (manifest.project !== 'muledger' || manifest.formatVersion !== 1 ||
          manifest.databaseName !== 'trading_ledger' ||
          manifest.database?.file !== 'database/trading_ledger-' + stamp + '.sql.gz' ||
          manifest.media?.file !== 'media/upload-' + stamp + '.tar.gz') return 'invalid';
      return regular(file + '.sha256', 1024).toString() === actual + '  manifest.json\n' ? 'ok' : 'invalid';
    } catch (e) {
      if (e instanceof SyntaxError) return 'invalid';
      return e.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
  });
}

// The container receives this fixed program via node -e, never an interpolated
// path or receipt. Its only bind mount is the read-only backup root.
if (!module.parent && process.argv[1] === '--reader') {
  try {
    process.stdout.write(JSON.stringify(inspect('/backup', JSON.parse(fs.readFileSync(0,'utf8')))));
  } catch {
    process.exitCode = 2;
  }
}

module.exports = {regular, inspect};
