#!/usr/bin/env bash
set -euo pipefail

umask 077
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP_HOME="${MULEDGER_BACKUP_HOME:-$HOME/.muledger-backup}"
ENV_FILE="${MULEDGER_BACKUP_ENV:-$BACKUP_HOME/muledger-backup.env}"
STATUS_FILE="${MULEDGER_BACKUP_STATUS_FILE:-$BACKUP_HOME/status.json}"
DOCKER_BIN="${DOCKER_BIN:-docker}"
MODE="BACKUP"
VERIFY_PATH=""
BACKUP_ARGS=()
STATUS_FINALIZED=0
ATTEMPTS_USED=0
PUBLISHED_SNAPSHOT=""
RESUME=""
SEAL_UNCONFIRMED=0
FIRST_FAILURE=""
CLEANUP_STATUS="NOT_RUN"
CLEANUP_EXIT_CODE=""
STARTED_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

usage() {
  cat <<'USAGE'
Usage:
  scripts/backup/run-muledger-local-backup-docker.sh [--env ENV_PATH]
  scripts/backup/run-muledger-local-backup-docker.sh [--env ENV_PATH] --dry-run
  scripts/backup/run-muledger-local-backup-docker.sh [--env ENV_PATH] --verify SNAPSHOT_DIRECTORY
  scripts/backup/run-muledger-local-backup-docker.sh --env ENV_PATH --resume TICKET
USAGE
}

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

alert() {
  log "ALERT: $1"
  # This is a local desktop notification, never an email, webhook or cloud message.
  if [ "${MULEDGER_BACKUP_NOTIFY:-1}" = 1 ] && [ -x /usr/bin/osascript ]; then
    /usr/bin/osascript -e "display notification \"$1\" with title \"MuLedger Backup\"" >/dev/null 2>&1 || log "WARN: Desktop alert unavailable"
  fi
}

validate_env_file_permissions() {
  local env_path="$1" env_mode
  if stat -f '%Lp' "$env_path" >/dev/null 2>&1; then
    env_mode="$(stat -f '%Lp' "$env_path")"
  else
    env_mode="$(stat -c '%a' "$env_path")"
  fi
  [[ "$env_path" = /* ]] && [ ! -L "$env_path" ] && [ -O "$env_path" ] && [ "$env_mode" = "600" ] || {
    log "ERROR: Backup environment file must use mode 600: $env_path"
    return 1
  }
}

validate_positive_integer() {
  local name="$1" value="$2"
  case "$value" in
    ''|*[!0-9]*|0)
      log "ERROR: $name must be a positive integer"
      return 1
      ;;
  esac
}

validate_non_negative_integer() {
  local name="$1" value="$2"
  case "$value" in
    ''|*[!0-9]*)
      log "ERROR: $name must be a non-negative integer"
      return 1
      ;;
  esac
}

write_status() {
  local status="$1" exit_code="$2" attempts="$3" completed_at="$4"
  mkdir -p "$(dirname "$STATUS_FILE")"
  STATUS_FILE="$STATUS_FILE" \
  BACKUP_STATUS="$status" \
  BACKUP_STARTED_AT="$STARTED_AT" \
  BACKUP_COMPLETED_AT="$completed_at" \
  BACKUP_ATTEMPTS="$attempts" \
  FIRST_FAILURE="$FIRST_FAILURE" RESUME="$RESUME" SEAL_UNCONFIRMED="$SEAL_UNCONFIRMED" \
  BACKUP_EXIT_CODE="$exit_code" \
  PUBLISHED_SNAPSHOT="$PUBLISHED_SNAPSHOT" CLEANUP_STATUS="$CLEANUP_STATUS" CLEANUP_EXIT_CODE="$CLEANUP_EXIT_CODE" \
  BACKUP_MODE="$MODE" \
  BACKUP_GIT_COMMIT="${GIT_COMMIT:-}" \
  BACKUP_MAX_AGE_SECONDS="${MULEDGER_BACKUP_MAX_AGE_SECONDS:-129600}" \
  node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const target = process.env.STATUS_FILE;
let previous = {};
try {
  previous = JSON.parse(fs.readFileSync(target, 'utf8'));
} catch {
  previous = {};
}

const status = process.env.BACKUP_STATUS;
const completedAt = process.env.BACKUP_COMPLETED_AT || null;
const exitCode = process.env.BACKUP_EXIT_CODE === ''
  ? null
  : Number(process.env.BACKUP_EXIT_CODE);
const payload = {
  schemaVersion: 1,
  status,
  startedAt: process.env.BACKUP_STARTED_AT,
  completedAt,
  lastSuccessfulAt: status === 'SUCCESS'
    ? completedAt
    : previous.lastSuccessfulAt || null,
  attempts: Number(process.env.BACKUP_ATTEMPTS || 0),
  firstFailureAt: process.env.FIRST_FAILURE || null,
  pendingPublication: process.env.PUBLISHED_SNAPSHOT ? null : process.env.RESUME || null,
  sealUnconfirmed: process.env.SEAL_UNCONFIRMED === '1',
  exitCode,
  publishedSnapshot: process.env.PUBLISHED_SNAPSHOT || null,
  cleanupStatus: process.env.CLEANUP_STATUS,
  cleanupExitCode: process.env.CLEANUP_EXIT_CODE === '' ? null : Number(process.env.CLEANUP_EXIT_CODE),
  mode: process.env.BACKUP_MODE,
  gitCommit: process.env.BACKUP_GIT_COMMIT || '',
  maxAgeSeconds: Number(process.env.BACKUP_MAX_AGE_SECONDS),
};

fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
const temporary = `${target}.tmp-${process.pid}`;
fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(temporary, target);
NODE
}

handle_exit() {
  local exit_code="$1"
  if [ "$MODE" = "BACKUP" ] && [ "$STATUS_FINALIZED" -eq 0 ]; then
    if [ -z "$FIRST_FAILURE" ]; then
      FIRST_FAILURE="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
      alert "Local backup failed before completion"
    fi
    write_status "FAILED" "$exit_code" "$ATTEMPTS_USED" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" || true
  fi
  trap - EXIT
  exit "$exit_code"
}
trap 'handle_exit $?' EXIT

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    --dry-run)
      [ "$MODE" = "BACKUP" ] || { usage >&2; exit 2; }
      MODE="DRY_RUN"
      BACKUP_ARGS+=("--dry-run")
      shift
      ;;
    --verify)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      [ "$MODE" = "BACKUP" ] || { usage >&2; exit 2; }
      MODE="VERIFY"
      VERIFY_PATH="$2"
      shift 2
      ;;
    --resume)
      [ "$MODE" = "BACKUP" ] || { usage >&2; exit 2; }
      MODE="RESUME"
      [ "$#" -ge 2 ] && [[ "$2" =~ ^[0-9]{8}-[0-9]{6}-[0-9]+-[0-9a-f]{64}$ ]] || { usage >&2; exit 2; }
      RESUME="$2"
      shift 2
      ;;
    -h|--help)
      usage
      STATUS_FINALIZED=1
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
done

[ -f "$ENV_FILE" ] || { log "ERROR: Backup environment file not found: $ENV_FILE"; exit 1; }
validate_env_file_permissions "$ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
STATUS_FILE="${MULEDGER_BACKUP_STATUS_FILE:-$STATUS_FILE}"

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${UPLOAD_HOST_DIR:?UPLOAD_HOST_DIR is required}"
: "${MULEDGER_LOCAL_BACKUP_ROOT:?MULEDGER_LOCAL_BACKUP_ROOT is required}"

MULEDGER_BACKUP_DOCKER_IMAGE="${MULEDGER_BACKUP_DOCKER_IMAGE:-muledger-local-backup:1}"
MULEDGER_BACKUP_MAX_ATTEMPTS="${MULEDGER_BACKUP_MAX_ATTEMPTS:-3}"
MULEDGER_BACKUP_RETRY_SECONDS="${MULEDGER_BACKUP_RETRY_SECONDS:-300}"
MULEDGER_BACKUP_MAX_AGE_SECONDS="${MULEDGER_BACKUP_MAX_AGE_SECONDS:-129600}"
MULEDGER_BACKUP_TIMEZONE="${MULEDGER_BACKUP_TIMEZONE:-Asia/Shanghai}"
MULEDGER_OFFSITE_STATE="${MULEDGER_OFFSITE_STATE:-$BACKUP_HOME/offsite/state}"
MULEDGER_BACKUP_REQUIRED_MOUNT="${MULEDGER_BACKUP_REQUIRED_MOUNT:-}"
MULEDGER_BACKUP_REQUIRED_FILESYSTEM="${MULEDGER_BACKUP_REQUIRED_FILESYSTEM:-smbfs}"
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-30}"
MULEDGER_BACKUP_MIN_FREE_BYTES="${MULEDGER_BACKUP_MIN_FREE_BYTES:-5368709120}"

validate_positive_integer "MULEDGER_BACKUP_MAX_ATTEMPTS" "$MULEDGER_BACKUP_MAX_ATTEMPTS"
validate_non_negative_integer "MULEDGER_BACKUP_RETRY_SECONDS" "$MULEDGER_BACKUP_RETRY_SECONDS"
validate_positive_integer "MULEDGER_BACKUP_MAX_AGE_SECONDS" "$MULEDGER_BACKUP_MAX_AGE_SECONDS"
case "$UPLOAD_HOST_DIR" in /*) ;; *) log "ERROR: UPLOAD_HOST_DIR must be absolute"; exit 1 ;; esac
case "$MULEDGER_LOCAL_BACKUP_ROOT" in /*) ;; *) log "ERROR: MULEDGER_LOCAL_BACKUP_ROOT must be absolute"; exit 1 ;; esac

if [ -n "$MULEDGER_BACKUP_REQUIRED_MOUNT" ]; then
  case "$UPLOAD_HOST_DIR/" in
    "$MULEDGER_BACKUP_REQUIRED_MOUNT/"*) ;;
    *) log "ERROR: Upload source is outside the required NAS mount"; exit 1 ;;
  esac
  case "$MULEDGER_LOCAL_BACKUP_ROOT/" in
    "$MULEDGER_BACKUP_REQUIRED_MOUNT/"*) ;;
    *) log "ERROR: Backup root is outside the required NAS mount"; exit 1 ;;
  esac
  mount_line="$(mount | grep -F " on $MULEDGER_BACKUP_REQUIRED_MOUNT (" | head -1 || true)"
  if [ -z "$mount_line" ]; then
    log "ERROR: Required NAS mount is not active: $MULEDGER_BACKUP_REQUIRED_MOUNT"
    exit 1
  fi
  if ! printf '%s\n' "$mount_line" | grep -F "($MULEDGER_BACKUP_REQUIRED_FILESYSTEM," >/dev/null; then
    log "ERROR: Required mount does not use $MULEDGER_BACKUP_REQUIRED_FILESYSTEM"
    exit 1
  fi
fi

if [ "$MODE" = "VERIFY" ]; then
  case "$VERIFY_PATH/" in
    "$MULEDGER_LOCAL_BACKUP_ROOT/"*)
      relative_verify_path="${VERIFY_PATH#"$MULEDGER_LOCAL_BACKUP_ROOT"/}"
      BACKUP_ARGS+=("--verify" "/data/backup/$relative_verify_path")
      ;;
    *)
      log "ERROR: Verification path must be inside $MULEDGER_LOCAL_BACKUP_ROOT"
      exit 1
      ;;
  esac
fi

command -v node >/dev/null 2>&1 || { log "ERROR: Missing required command: node"; exit 1; }
[ -x "$DOCKER_BIN" ] || command -v "$DOCKER_BIN" >/dev/null 2>&1 || {
  log "ERROR: Docker CLI is not available: $DOCKER_BIN"
  exit 1
}

GIT_COMMIT="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || true)"
if [ "$MODE" = "BACKUP" ]; then
  if [ -f "$STATUS_FILE" ] && ! MULEDGER_OFFSITE_STATE="$MULEDGER_OFFSITE_STATE" "$ROOT_DIR/scripts/backup/check-muledger-local-backup-status.sh" --status "$STATUS_FILE" >/dev/null; then
    alert "Previous backup failed, is stale or needs attention"
  fi
  write_status "RUNNING" "" 0 ""
fi

"$DOCKER_BIN" info >/dev/null 2>&1 || {
  log "ERROR: Docker Desktop is not running or is unavailable"
  exit 1
}
"$DOCKER_BIN" image inspect "$MULEDGER_BACKUP_DOCKER_IMAGE" >/dev/null 2>&1 || {
  log "ERROR: Backup image is missing: $MULEDGER_BACKUP_DOCKER_IMAGE. Re-run the LaunchAgent installer."
  exit 1
}

backup_mount="type=bind,source=$MULEDGER_LOCAL_BACKUP_ROOT,target=/data/backup"
if [ "$MODE" != "BACKUP" ]; then backup_mount="$backup_mount,readonly"; fi
docker_args=(
  run
  --rm
  --read-only
  --cap-drop=ALL
  --security-opt=no-new-privileges
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m
  --mount "type=bind,source=$ROOT_DIR,target=/workspace,readonly"
  --mount "type=bind,source=$UPLOAD_HOST_DIR,target=/data/upload,readonly"
  --mount "$backup_mount"
  --workdir /workspace
  -e DATABASE_URL
  -e MULEDGER_SEAL_RECHECK
  -e "UPLOAD_HOST_DIR=/data/upload"
  -e "MULEDGER_LOCAL_BACKUP_ROOT=/data/backup"
  -e "MULEDGER_BACKUP_UPLOAD_SOURCE_LABEL=$UPLOAD_HOST_DIR"
  -e "MULEDGER_BACKUP_GIT_COMMIT=$GIT_COMMIT"
  -e "LOCAL_RETENTION_DAYS=$LOCAL_RETENTION_DAYS"
  -e "MULEDGER_BACKUP_MIN_FREE_BYTES=$MULEDGER_BACKUP_MIN_FREE_BYTES"
  -e "MYSQLDUMP_BIN=auto"
  -e "TZ=$MULEDGER_BACKUP_TIMEZONE"
  "$MULEDGER_BACKUP_DOCKER_IMAGE"
  /workspace/scripts/backup/muledger-local-backup.sh
)
if [ "${#BACKUP_ARGS[@]}" -gt 0 ]; then
  docker_args+=("${BACKUP_ARGS[@]}")
fi

max_attempts=1
if [ "$MODE" = "BACKUP" ]; then max_attempts="$MULEDGER_BACKUP_MAX_ATTEMPTS"; fi
last_exit=1
for ((attempt = 1; attempt <= max_attempts; attempt += 1)); do
  ATTEMPTS_USED="$attempt"
  resuming="$RESUME"
  export MULEDGER_SEAL_RECHECK=0
  if [ "$MODE" = BACKUP ] && [ -z "$resuming" ] && [ "$attempt" -lt "$max_attempts" ]; then
    MULEDGER_SEAL_RECHECK=1
  fi
  if [ -n "$resuming" ]; then
    # A retry after verification is publication-only: no live DB, media or network.
    docker_args=(run --rm --read-only --network none --cap-drop=ALL --security-opt=no-new-privileges
      --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m
      --mount "type=bind,source=$ROOT_DIR,target=/workspace,readonly"
      --mount "type=bind,source=$MULEDGER_LOCAL_BACKUP_ROOT,target=/data/backup"
      -e MULEDGER_LOCAL_BACKUP_ROOT=/data/backup "$MULEDGER_BACKUP_DOCKER_IMAGE"
      /workspace/scripts/backup/muledger-local-backup.sh --resume "$RESUME")
  fi
  log "Starting $MODE attempt $attempt/$max_attempts through Docker"
  if output="$("$DOCKER_BIN" "${docker_args[@]}")"; then
    last_exit=0
  else
    last_exit=$?
  fi
  if [ "$MODE" = "BACKUP" ] || [ "$MODE" = "RESUME" ]; then
    while IFS= read -r line; do
      if [ "$line" = VERIFIED_STAGED=1 ]; then SEAL_UNCONFIRMED=1; fi
      if [ "$line" = SEAL_RECHECK=1 ]; then
        # Charge the same-lock check to this job, not a second retry loop.
        if [ "$attempt" -eq 1 ]; then
          FIRST_FAILURE="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
          alert "Local backup failed on the first attempt; rechecking the seal"
        fi
        attempt=$((attempt + 1))
        ATTEMPTS_USED="$attempt"
      fi
      if [[ "$line" =~ ^VERIFIED_PENDING=([0-9]{8}-[0-9]{6}-[0-9]+-[0-9a-f]{64})$ ]]; then
        RESUME="${BASH_REMATCH[1]}"
        SEAL_UNCONFIRMED=0
      fi
      if [[ "$line" =~ ^PUBLISHED_SNAPSHOT=(snapshots/[0-9]{4}/[0-9]{2}/[0-9]{2}/muledger-[0-9]{8}-[0-9]{6})$ ]]; then
        PUBLISHED_SNAPSHOT="${BASH_REMATCH[1]}"
      fi
    done <<< "$output"
    if [ "$SEAL_UNCONFIRMED" -eq 1 ]; then
      if [ -z "$FIRST_FAILURE" ]; then FIRST_FAILURE="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"; fi
      alert "Verified capture retained without confirmed seal; review required. Not retrying."
      last_exit=1
      break
    fi
    if [ -n "$PUBLISHED_SNAPSHOT" ]; then
      printf 'PUBLISHED_SNAPSHOT=%s\n' "$PUBLISHED_SNAPSHOT"
      CLEANUP_EXIT_CODE="$last_exit"
      case "$last_exit" in
        0) CLEANUP_STATUS="SUCCESS"
           # Inventory runs after offsite handoff. Exit 0 alone cannot confirm retention.
           if [ -n "${MULEDGER_OFFSITE_CONFIG:-}" ]; then CLEANUP_STATUS="WORKER_OK"; fi ;;
        75) CLEANUP_STATUS="DEFERRED"; last_exit=0
            log "WARN: Snapshot is published; busy retention work is deferred. Not repeating the backup." ;;
        *) CLEANUP_STATUS="FAILED"
           alert "Local backup published but cleanup failed"
           log "ERROR: Snapshot is published; cleanup failed (exit $last_exit). Not repeating the backup." ;;
      esac
      if [ -n "$resuming" ] && [ "$last_exit" -eq 0 ]; then
        CLEANUP_STATUS="NOT_RUN"
        CLEANUP_EXIT_CODE=""
      fi
      break
    elif [ "$last_exit" -eq 0 ]; then
      log "ERROR: Worker exited without confirming publication"
      last_exit=1
    fi
  elif [ -n "$output" ]; then printf '%s\n' "$output"; fi
  if [ "$last_exit" -eq 0 ]; then break; fi
  if [ "$MODE" = "BACKUP" ] && [ "$attempt" -eq 1 ]; then
    FIRST_FAILURE="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    write_status "FAILED" "$last_exit" 1 "$FIRST_FAILURE"
    alert "Local backup failed on the first attempt"
  fi
  log "ERROR: $MODE attempt $attempt/$max_attempts failed with exit code $last_exit"
  if [ "$attempt" -lt "$max_attempts" ]; then
    log "Retrying in $MULEDGER_BACKUP_RETRY_SECONDS seconds"
    sleep "$MULEDGER_BACKUP_RETRY_SECONDS"
  fi
done

if [ "$MODE" = "BACKUP" ]; then
  publication_status="FAILED"
  if [ -n "$PUBLISHED_SNAPSHOT" ]; then publication_status="SUCCESS"; fi
  write_status "$publication_status" "$last_exit" "$ATTEMPTS_USED" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  STATUS_FINALIZED=1
fi
if [ "$MODE" = "BACKUP" ] || [ "$MODE" = "RESUME" ]; then
  # Optional host-side handoff. Never turn a cloud failure into another database dump.
  if [ -n "$PUBLISHED_SNAPSHOT" ] && [ -n "${MULEDGER_OFFSITE_CONFIG:-}" ]; then
    if ! env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=${TMPDIR:-/tmp}" \
        "${MULEDGER_OFFSITE_PYTHON:-python3}" "$ROOT_DIR/scripts/backup/muledger_offsite.py" \
        --config "$MULEDGER_OFFSITE_CONFIG" submit "$PUBLISHED_SNAPSHOT" >/dev/null; then
      alert "Offsite backup incomplete; local copy retained"
      log "WARN: Local snapshot published; offsite handoff incomplete. Check cloud status and retry offsite only."
    fi
    if env -i "HOME=$HOME" "PATH=$PATH" "TZ=$MULEDGER_BACKUP_TIMEZONE" "DOCKER_BIN=$DOCKER_BIN" \
        "MULEDGER_BACKUP_REQUIRED_MOUNT=$MULEDGER_BACKUP_REQUIRED_MOUNT" "MULEDGER_PUBLISHED_POINT=$PUBLISHED_SNAPSHOT" \
        "MULEDGER_OFFSITE_STATE=$MULEDGER_OFFSITE_STATE" "LOCAL_RETENTION_DAYS=$LOCAL_RETENTION_DAYS" \
        "MULEDGER_LOCAL_BACKUP_ROOT=$MULEDGER_LOCAL_BACKUP_ROOT" "MULEDGER_BACKUP_DOCKER_IMAGE=$MULEDGER_BACKUP_DOCKER_IMAGE" \
        node "$ROOT_DIR/scripts/backup/retained-points.cjs"; then
      if [ "$CLEANUP_STATUS" = "WORKER_OK" ]; then CLEANUP_STATUS="SUCCESS"; fi
    else
      if [ "$CLEANUP_STATUS" = "WORKER_OK" ]; then CLEANUP_STATUS="NOT_CONFIRMED"; fi
      alert "Retained backup inventory needs attention"
    fi
  fi
fi
if [ "$last_exit" -eq 0 ]; then log "$MODE completed (cleanup: $CLEANUP_STATUS)"; fi
exit "$last_exit"
