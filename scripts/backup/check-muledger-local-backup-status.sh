#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

STATUS_FILE="${MULEDGER_BACKUP_STATUS_FILE:-$HOME/.muledger-backup/status.json}"
MAX_AGE_SECONDS="${MULEDGER_BACKUP_MAX_AGE_SECONDS:-}"

usage() {
  echo "Usage: scripts/backup/check-muledger-local-backup-status.sh [--status STATUS_FILE]" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --status)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      STATUS_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

case "$MAX_AGE_SECONDS" in
  *[!0-9]*)
    echo "RESULT=INVALID_CONFIGURATION"
    echo "STATUS_FILE=$STATUS_FILE"
    exit 1
    ;;
esac

STATUS_FILE="$STATUS_FILE" MAX_AGE_SECONDS="$MAX_AGE_SECONDS" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const file = process.env.STATUS_FILE;
function read(name) {
  try {
    if (!fs.lstatSync(name).isFile()) return null;
    return JSON.parse(fs.readFileSync(name, 'utf8'));
  } catch { return null; }
}
const status = read(file) || {};

const configuredMaxAge = process.env.MAX_AGE_SECONDS || status.maxAgeSeconds || 129600;
const maxAgeSeconds = Number(configuredMaxAge);
if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
  console.log('RESULT=INVALID_CONFIGURATION');
  console.log(`STATUS_FILE=${file}`);
  process.exit(1);
}

const successfulAt = Date.parse(status.lastSuccessfulAt || '');
const ageSeconds = Number.isFinite(successfulAt)
  ? Math.max(0, Math.floor((Date.now() - successfulAt) / 1000))
  : -1;
function stale(date, max = maxAgeSeconds) {
  const age = (Date.now() - Date.parse(date)) / 1000;
  return !Number.isFinite(age) || age < -60 || age > max;
}
let result = 'HEALTHY';
if (!status.status) result = fs.existsSync(file) ? 'INVALID' : 'MISSING';
else if (status.status === 'RUNNING') result = stale(status.startedAt) ? 'STALE' : 'RUNNING';
else if (status.status !== 'SUCCESS') result = 'FAILED';
else if (ageSeconds < 0) result = 'INVALID';
else if (stale(status.lastSuccessfulAt)) result = 'STALE';
else if (status.cleanupStatus === 'FAILED') result = 'CLEANUP_FAILED';

console.log('LOCAL=' + result);
console.log('FIRST_FAILURE=' + (status.firstFailureAt || 'NONE'));
console.log('PENDING_PUBLICATION=' + Boolean(status.pendingPublication));
console.log('SEAL_UNCONFIRMED=' + (status.sealUnconfirmed === true));
const dir = process.env.MULEDGER_OFFSITE_STATE || path.join(path.dirname(file), 'offsite/state');
let cleanup = status.cleanupStatus || 'NOT_REPORTED';
if (fs.existsSync(dir) || process.env.MULEDGER_OFFSITE_CONFIG || cleanup === 'WORKER_OK') {
  const get = name => read(path.join(dir, name + '-status.json'));
  const cloud = get('cloud'), sample = get('sample'), inv = get('inventory'), restored = get('recovery');
  const latest = cloud?.latest_recovery_point;
  const id = latest?.snapshot;
  let pending = -1;
  try { pending = fs.readdirSync(path.join(dir,'pending')).filter(f => f.endsWith('.json')).length; } catch {}
  const remote = !cloud ? 'MISSING' :
    !['SUCCESS','ALREADY_PRESENT'].includes(cloud.result) ? 'FAILED' :
    pending !== 0 ? 'PENDING' : !/^[0-9a-f]{64}$/.test(id) || stale(latest.snapshot_time) ? 'STALE' :
    status.publishedSnapshot && status.publishedSnapshot !== latest.point ? 'BEHIND' : 'HEALTHY';
  const capacity = !sample ? 'UNKNOWN' : sample.ok !== true ? 'FAILED' :
    stale(sample.checkedAt, sample.maxAgeSeconds || 86400) ? 'STALE' : 'HEALTHY';
  const retention = !inv ? 'UNKNOWN' : inv.ok === false ? 'FAILED' :
    stale(inv.checkedAt) || Date.parse(inv.checkedAt) < successfulAt ? 'STALE' :
    !inv.checked || inv.receipts === 'CURRENT_UNBOUND' || inv.invalid || inv.unreadable || inv.missing ? 'INCOMPLETE' :
    inv.hostDifferences ? 'VIEW_MISMATCH' : 'HEALTHY';
  const recovery = !restored ? 'UNVERIFIED' : restored.ok !== true ? 'FAILED' :
    !/^[a-f0-9]{64}$/.test(id) || restored.snapshotSha256 !== createHash('sha256').update(id).digest('hex') ? 'OTHER_POINT' : 'VERIFIED';
  console.log('OFFSITE=' + remote);
  console.log('CAPACITY_SAMPLE=' + capacity);
  console.log('RETAINED=' + retention);
  console.log('RECEIPTS=' + (inv?.receipts ?? 'UNKNOWN'));
  console.log('READER_VIEW=' + (inv?.readerView ?? 'UNKNOWN'));
  console.log('READER_CLEANUP=' + (inv?.readerCleanup ?? 'UNKNOWN'));
  console.log('CURRENT_VIEW=' + (inv?.currentView ?? 'UNKNOWN'));
  console.log('HOST_VIEW=' + (inv?.hostView ?? 'UNKNOWN'));
  console.log('HOST_MISSING_COUNT=' + (inv?.hostMissing ?? 'UNKNOWN'));
  console.log('MISSING_COUNT=' + (inv?.missing ?? 'UNKNOWN'));
  console.log('RESTORE=' + recovery);
  if (cleanup === 'WORKER_OK' || cleanup === 'SUCCESS') {
    cleanup = retention === 'HEALTHY' ? 'SUCCESS' : 'NOT_CONFIRMED';
  }
  if (result === 'HEALTHY' && (remote !== 'HEALTHY' || capacity !== 'HEALTHY' ||
      retention !== 'HEALTHY' || recovery === 'FAILED')) result = 'ATTENTION';
}
console.log(`RESULT=${result}`);
console.log(`STATUS=${status.status || 'UNKNOWN'}`);
console.log(`LAST_SUCCESSFUL_AT=${status.lastSuccessfulAt || 'NA'}`);
console.log(`AGE_SECONDS=${ageSeconds}`);
console.log(`MAX_AGE_SECONDS=${maxAgeSeconds}`);
console.log(`ATTEMPTS=${Number(status.attempts || 0)}`);
console.log(`EXIT_CODE=${status.exitCode ?? 'NA'}`);
console.log('PUBLISHED=' + Boolean(status.publishedSnapshot));
console.log(`CLEANUP_STATUS=${cleanup}`);
console.log(`CLEANUP_EXIT_CODE=${status.cleanupExitCode ?? 'NA'}`);
if (status.cleanupStatus === 'DEFERRED') console.log('WARNING=Expired snapshots still busy; cleanup will retry after the next publication.');
process.exit(result === 'HEALTHY' ? 0 : 1);
NODE
