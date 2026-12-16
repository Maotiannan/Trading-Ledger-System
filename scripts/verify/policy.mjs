import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const hash = data => createHash('sha256').update(data).digest('hex');
export const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
export const ttl = 6 * 3600_000;
export function versionOnly(before, after) {
  const [pkg, lock] = before.map(raw => JSON.parse(raw));
  const version = JSON.parse(after[0]).version;
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || lock.version !== pkg.version ||
      lock.packages[''].version !== pkg.version) return false;
  const [major, minor, patch] = pkg.version.split('.');
  if (version !== [major, minor, Number(patch) + 1].join('.')) return false;
  const encode = () => [pkg, lock].map(value => JSON.stringify(value, null, 2) + '\n');
  if (!encode().every((text, i) => text === before[i])) return false;
  pkg.version = lock.version = lock.packages[''].version = version;
  return encode().every((text, i) => text === after[i]);
}

export function scopedFiles(files, base) {
  const manifests = ['package.json', 'package-lock.json'];
  if (files.length > 2 && manifests.every(f => files.includes(f))) {
    const before = manifests.map(f => execFileSync('git', ['show', base + ':' + f], { encoding: 'utf8', maxBuffer: 8 << 20 }));
    if (versionOnly(before, manifests.map(f => readFileSync(f, 'utf8')))) return files.filter(f => !manifests.includes(f));
  }
  return files;
}

export function scope(files) {
  if (!files.length) return 'full';
  const docs = /^((README|AGENTS|CHANGELOG)\.md|docs\/[\w/-]+\.md)$/;
  const ui = /^src\/components\/(ui\/[\w-]+|workspace\/modules\/shared\/(list-pagination|responsive-filter-card|status-multi-select-filter))(\.test)?\.tsx$/;
  const copy = /^(src\/messages\/(zh|en)\.json|src\/components\/workspace\/modules\/shared\/compact-list\.module\.css|src\/app\/globals\.css)$/;
  if (files.every(file => docs.test(file))) return 'docs';
  return files.every(file => docs.test(file) || ui.test(file) || copy.test(file)) ? 'ui' : 'full';
}

export function stamp(tree, base, environment) {
  // Git tree includes lockfile, workflow, tests and policy. Never key on version alone.
  return hash(JSON.stringify(['ledger-static-v1', tree, base, environment]));
}

export function fresh(timestamp, now) {
  return Number.isFinite(timestamp) && timestamp <= now && now - timestamp < ttl;
}
