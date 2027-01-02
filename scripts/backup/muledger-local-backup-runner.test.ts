/** @jest-environment node */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const runner = path.join(
  process.cwd(),
  'scripts',
  'backup',
  'run-muledger-local-backup-docker.sh',
);
const statusChecker = path.join(
  process.cwd(),
  'scripts',
  'backup',
  'check-muledger-local-backup-status.sh',
);

function manifest(stamp: string) {
  return JSON.stringify({
    project:'muledger', formatVersion:1, databaseName:'trading_ledger',
    database:{file:'database/trading_ledger-' + stamp + '.sql.gz'},
    media:{file:'media/upload-' + stamp + '.tar.gz'},
  });
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'muledger-backup-runner-'));
  const envFile = path.join(root, 'backup.env');
  const statusFile = path.join(root, 'status.json');
  const dockerLog = path.join(root, 'docker.log');
  const dockerCount = path.join(root, 'docker.count');
  const fakeDocker = path.join(root, 'synthetic-worker');
  const upload = path.join(root, 'upload');
  const backup = path.join(root, 'backup');

  writeFileSync(
    envFile,
    [
      'DATABASE_URL=mysql://backup-user:secret@192.168.1.3:3306/trading_ledger',
      `UPLOAD_HOST_DIR=${upload}`,
      `MULEDGER_LOCAL_BACKUP_ROOT=${backup}`,
      'LOCAL_RETENTION_DAYS=30',
      'MULEDGER_BACKUP_MIN_FREE_BYTES=0',
    ].join('\n') + '\n',
  );
  chmodSync(envFile, 0o600);

  writeFileSync(
    fakeDocker,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "\${1:-}" in
  info) exit 0 ;;
  image) exit 0 ;;
  run)
    count=0
    if [ -f "$FAKE_DOCKER_COUNT" ]; then count="$(cat "$FAKE_DOCKER_COUNT")"; fi
    count=$((count + 1))
    printf '%s' "$count" > "$FAKE_DOCKER_COUNT"
    if [ -n "\${FAKE_TICKET:-}" ]; then
      if [ "$count" = 1 ]; then
        echo "VERIFIED_PENDING=$FAKE_TICKET"
        exit 13
      fi
      case "$*" in *DATABASE_URL*|*data/upload*) exit 90;; esac
      case "$*" in *"--network none"*"--resume $FAKE_TICKET"*) ;; *) exit 91;; esac
      echo 'PUBLISHED_SNAPSHOT=snapshots/2026/11/18/muledger-20261118-023010'
      exit 0
    fi
    if [ -n "\${FAKE_PUBLISH_EXIT:-}" ]; then
      echo 'PUBLISHED_SNAPSHOT=snapshots/2026/11/18/muledger-20261118-023010'
      exit "$FAKE_PUBLISH_EXIT"
    fi
    if [ "$count" -lt "$FAKE_DOCKER_SUCCEED_ON" ]; then exit "\${FAKE_DOCKER_FAIL_CODE:-42}"; fi
    echo 'PUBLISHED_SNAPSHOT=snapshots/2026/11/18/muledger-20261118-023010'
    exit 0
    ;;
esac
exit 64
`,
  );
  chmodSync(fakeDocker, 0o700);

  return {
    root,
    envFile,
    statusFile,
    dockerLog,
    dockerCount,
    fakeDocker,
    upload,
    backup,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runRunner(
  f: ReturnType<typeof fixture>,
  overrides: Record<string, string> = {},
) {
  return spawnSync('bash', [runner, '--env', f.envFile], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HOME: f.root,
      TMPDIR: f.root,
      MULEDGER_BACKUP_HOME: f.root,
      MULEDGER_BACKUP_NOTIFY: '0',
      MULEDGER_OFFSITE_CONFIG: '',
      DOCKER_BIN: f.fakeDocker,
      FAKE_DOCKER_LOG: f.dockerLog,
      FAKE_DOCKER_COUNT: f.dockerCount,
      FAKE_DOCKER_SUCCEED_ON: '3',
      MULEDGER_BACKUP_DOCKER_IMAGE: 'muledger-local-backup:test',
      MULEDGER_BACKUP_STATUS_FILE: f.statusFile,
      MULEDGER_BACKUP_MAX_ATTEMPTS: '3',
      MULEDGER_BACKUP_RETRY_SECONDS: '0',
      ...overrides,
    },
  });
}

describe('MULEDGER Docker backup runner', () => {
  it('alerts on two missing legacy points without failing or retrying the next publication', () => {
    const f = fixture();
    try {
      const dir = path.join(f.root, 'offsite/state');
      const now = new Date().toISOString();
      const bytes = manifest(now.slice(0,10).replaceAll('-', '') + '-023000');
      const digest = createHash('sha256').update(bytes).digest('hex');
      mkdirSync(path.join(dir, 'receipts'), {recursive:true});
      mkdirSync(path.join(dir, 'pending'));
      const [current] = [0, 1, 2].map(days => {
        const date = new Date(Date.now() - days * 86400000).toISOString().slice(0,10);
        const stamp = date.replaceAll('-', '') + '-023000';
        const point = 'snapshots/' + date.replaceAll('-', '/') + '/muledger-' + stamp;
        writeFileSync(path.join(dir, 'receipts', stamp + '.json'), JSON.stringify({
          point, result:'SUCCESS', ...(days ? {} : {source_manifest_sha256:digest}),
        }));
        return point;
      });
      const fresh = path.join(f.backup, current);
      mkdirSync(fresh, {recursive:true});
      writeFileSync(path.join(fresh, 'manifest.json'), bytes);
      writeFileSync(path.join(fresh, 'manifest.json.sha256'), digest + '  manifest.json\n');
      writeFileSync(path.join(dir, 'sample-status.json'), JSON.stringify({ok:true,checkedAt:now}));
      writeFileSync(path.join(dir, 'cloud-status.json'), JSON.stringify({
        result:'SUCCESS', latest_recovery_point:{point:current,snapshot:'d'.repeat(64),snapshot_time:now},
      }));
      const mock = path.join(f.root, 'synthetic-handoff');
      writeFileSync(mock, '#!/bin/sh\ntest "$4" = submit && test "$5" = "' + current + '"\n', {mode:0o700});
      writeFileSync(f.fakeDocker, `#!/bin/sh
set -eu
case "$*" in
  info*|image*) exit 0;;
  run*"--network none"*"--reader")
    test -z "\${DATABASE_URL:-}"
    node -e 'const items = JSON.parse(require("fs").readFileSync(0,"utf8"));
      console.log(JSON.stringify(items.map(item => item.hash ? "ok" : "missing")))';;
  run*) echo 1 >> "$FAKE_DOCKER_COUNT"; echo 'PUBLISHED_SNAPSHOT=${current}';;
  *) exit 1;;
esac
`);
      const result = runRunner(f, {MULEDGER_OFFSITE_CONFIG:path.join(f.root,'mock.json'), MULEDGER_OFFSITE_PYTHON:mock});
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('ALERT: Retained backup inventory needs attention');
      expect(result.stderr).not.toContain('cleanup: SUCCESS');
      expect(readFileSync(f.dockerCount, 'utf8')).toBe('1\n');
      expect(JSON.parse(readFileSync(f.statusFile, 'utf8'))).toMatchObject({
        status:'SUCCESS', attempts:1, exitCode:0, publishedSnapshot:current, cleanupStatus:'WORKER_OK', cleanupExitCode:0,
      });
      expect(JSON.parse(readFileSync(path.join(dir,'inventory-status.json'),'utf8'))).toMatchObject({
        checked:3, missing:2, hostDifferences:0, receipts:'OK', currentView:'OK',
      });
      const check = spawnSync('bash', [statusChecker, '--status', f.statusFile], {
        encoding:'utf8', env:{NODE_ENV:'test', PATH:process.env.PATH, HOME:f.root, TMPDIR:f.root},
      });
      expect(check.status).toBe(1);
      for (const field of ['LOCAL=HEALTHY','OFFSITE=HEALTHY','CAPACITY_SAMPLE=HEALTHY','RETAINED=INCOMPLETE',
        'MISSING_COUNT=2','CLEANUP_STATUS=NOT_CONFIRMED','RESTORE=UNVERIFIED','RESULT=ATTENTION']) {
        expect(check.stdout).toContain(field);
      }
    } finally { f.cleanup(); }
  });

  it.each(['unsealed','recovered','exhausted','no-budget'] as const)(
    'never recaptures or exceeds the budget after a seal error: %s', scenario => {
      const f = fixture();
      try {
        writeFileSync(f.fakeDocker, `#!/bin/bash
set -eu
[[ "$1" = run ]] || exit 0
echo call >> "$FAKE_DOCKER_COUNT"
[[ "$*" == *"-e MULEDGER_SEAL_RECHECK"* ]] || exit 91
echo VERIFIED_STAGED=1
if [[ "$SCENARIO" = no-budget ]]; then
  [[ "$MULEDGER_SEAL_RECHECK" = 0 ]] || exit 92
  echo no-budget >> "$FAKE_DOCKER_LOG"
  exit 1
fi
[[ "$MULEDGER_SEAL_RECHECK" = 1 ]] || exit 93
echo SEAL_RECHECK=1
[[ "$SCENARIO" != unsealed ]] || exit 1
echo "VERIFIED_PENDING=$FAKE_TICKET"
[[ "$SCENARIO" != exhausted ]] || exit 1
echo PUBLISHED_SNAPSHOT=snapshots/2026/11/18/muledger-20261118-023010
`);
        const budget = scenario === 'no-budget' ? 1 : scenario === 'exhausted' ? 2 : 3;
        const ticket = '20261118-023010-42-'+'a'.repeat(64);
        const result = runRunner(f, {
          SCENARIO:scenario, FAKE_TICKET:ticket, MULEDGER_BACKUP_MAX_ATTEMPTS:String(budget),
        });
        expect(result.status).toBe(scenario === 'recovered' ? 0 : 1);
        expect(result.stderr).toContain('ALERT:');
        expect(result.stderr + result.stdout).not.toContain(ticket);
        expect(readFileSync(f.dockerCount,'utf8')).toBe('call\n');
        const unsealed = scenario === 'unsealed' || scenario === 'no-budget';
        expect(JSON.parse(readFileSync(f.statusFile,'utf8'))).toMatchObject({
          status:scenario === 'recovered' ? 'SUCCESS' : 'FAILED', firstFailureAt:expect.any(String),
          attempts:Math.min(2,budget), sealUnconfirmed:unsealed,
          pendingPublication:scenario === 'exhausted' ? ticket : null,
          cleanupStatus:scenario === 'recovered' ? 'SUCCESS' : 'NOT_RUN',
        });
        if (unsealed) expect(result.stderr).toContain('without confirmed seal');
        if (budget === 1) expect(readFileSync(f.dockerLog,'utf8')).toBe('no-budget\n');
      } finally { f.cleanup(); }
    },
  );

  it('records the first failure and retries a verified point without DB or media access', () => {
    const f = fixture();
    try {
      const ticket = '20261118-023010-1-' + 'a'.repeat(64);
      const result = runRunner(f, { FAKE_TICKET: ticket });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('ALERT: Local backup failed on the first attempt');
      expect(result.stdout + result.stderr).not.toContain(ticket);
      expect(JSON.parse(readFileSync(f.statusFile, 'utf8'))).toMatchObject({
        status: 'SUCCESS', attempts: 2, firstFailureAt: expect.any(String),
        pendingPublication: null, cleanupStatus: 'NOT_RUN',
      });
      rmSync(f.dockerCount);
      const failed = runRunner(f, { FAKE_TICKET: ticket, MULEDGER_BACKUP_MAX_ATTEMPTS: '1' });
      expect(failed.status).not.toBe(0);
      expect(JSON.parse(readFileSync(f.statusFile, 'utf8')).pendingPublication).toBe(ticket);
    } finally { f.cleanup(); }
  });
  it('keeps one local publication and its successful status when the separate cloud handoff fails', () => {
    const f = fixture();
    try {
      const cloud = path.join(f.root, 'cloud');
      writeFileSync(cloud, '#!/bin/sh\n[ -z "${DATABASE_URL:-}" ] || exit 1\nprintf "%s" "$4" > "$3.seen"\nexit 75\n');
      chmodSync(cloud, 0o700);
      const config = path.join(f.root, 'offsite.json');
      const result = runRunner(f, { FAKE_PUBLISH_EXIT: '0', MULEDGER_OFFSITE_PYTHON: cloud, MULEDGER_OFFSITE_CONFIG: config });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('retry offsite only');
      expect(readFileSync(config + '.seen', 'utf8')).toBe('submit');
      expect(readFileSync(f.dockerCount, 'utf8')).toBe('1');
      expect(JSON.parse(readFileSync(f.statusFile, 'utf8'))).toMatchObject({
        status:'SUCCESS', exitCode:0, cleanupExitCode:0, cleanupStatus:'WORKER_OK',
      });
      expect(result.stderr).toContain('cleanup: NOT_CONFIRMED');
      const report = spawnSync('bash', [statusChecker, '--status', f.statusFile], {
        encoding:'utf8', env:{NODE_ENV:'test', PATH:process.env.PATH, HOME:f.root, TMPDIR:f.root},
      });
      expect(report.status).toBe(1);
      for (const field of ['LOCAL=HEALTHY','OFFSITE=MISSING','CLEANUP_STATUS=NOT_CONFIRMED','RESULT=ATTENTION']) {
        expect(report.stdout).toContain(field);
      }
    } finally { f.cleanup(); }
  });
  it.each([
    ['75', 'DEFERRED', 0, 'HEALTHY'],
    ['1', 'FAILED', 1, 'CLEANUP_FAILED'],
  ] as const)('does not redump after publication with cleanup exit %s', (exit, cleanup, expectedExit, health) => {
    const f = fixture();
    try {
      const result = runRunner(f, { FAKE_PUBLISH_EXIT: exit });
      expect(result.status).toBe(expectedExit);
      expect(readFileSync(f.dockerCount, 'utf8')).toBe('1');
      const status = JSON.parse(readFileSync(f.statusFile, 'utf8'));
      expect(status).toMatchObject({ status: 'SUCCESS', attempts: 1, cleanupStatus: cleanup,
        cleanupExitCode: Number(exit), publishedSnapshot: 'snapshots/2026/11/18/muledger-20261118-023010' });
      expect(status.lastSuccessfulAt).toBe(status.completedAt);
      const check = spawnSync('bash', [statusChecker, '--status', f.statusFile], { encoding: 'utf8' });
      expect(check.status).toBe(expectedExit);
      expect(check.stdout).toContain(`RESULT=${health}`);
      expect(check.stdout).toContain(`CLEANUP_STATUS=${cleanup}`);
    } finally { f.cleanup(); }
  });

  it('retries inside Docker and records a successful scheduled backup', () => {
    const f = fixture();
    try {
      const result = runRunner(f);

      expect(result.status).toBe(0);
      if (!existsSync(f.dockerCount)) {
        throw new Error(`Docker run was not called. stderr:\n${result.stderr}\nlog:\n${readFileSync(f.dockerLog, 'utf8')}`);
      }
      expect(readFileSync(f.dockerCount, 'utf8')).toBe('3');
      const calls = readFileSync(f.dockerLog, 'utf8');
      expect(calls).toContain('info');
      expect(calls).toContain('image inspect muledger-local-backup:test');
      expect(calls).toContain(`source=${f.upload},target=/data/upload,readonly`);
      expect(calls).toContain(`source=${f.backup},target=/data/backup`);
      expect(calls).not.toContain('secret');

      const status = JSON.parse(readFileSync(f.statusFile, 'utf8'));
      expect(status).toMatchObject({
        schemaVersion: 1,
        status: 'SUCCESS',
        attempts: 3,
        exitCode: 0,
        mode: 'BACKUP',
        maxAgeSeconds: 129600,
      });
      expect(status.lastSuccessfulAt).toBe(status.completedAt);
    } finally {
      f.cleanup();
    }
  });

  it.each(['42', '75'])('still retries an unpublished backup after worker exit %s', (failure) => {
    const f = fixture();
    try {
      const result = runRunner(f, {
        FAKE_DOCKER_SUCCEED_ON: '99',
        FAKE_DOCKER_FAIL_CODE: failure,
        MULEDGER_BACKUP_MAX_ATTEMPTS: '2',
      });

      expect(result.status).toBe(Number(failure));
      expect(readFileSync(f.dockerCount, 'utf8')).toBe('2');
      const status = JSON.parse(readFileSync(f.statusFile, 'utf8'));
      expect(status).toMatchObject({
        schemaVersion: 1,
        status: 'FAILED',
        attempts: 2,
        exitCode: Number(failure),
        publishedSnapshot: null,
        cleanupStatus: 'NOT_RUN',
        mode: 'BACKUP',
        lastSuccessfulAt: null,
      });
    } finally {
      f.cleanup();
    }
  });

  it('stops before Docker when the required NAS mount is not active', () => {
    const f = fixture();
    try {
      const missingMount = '/Volumes/muledger-missing-test-volume';
      writeFileSync(
        f.envFile,
        [
          'DATABASE_URL=mysql://backup-user:secret@192.168.1.3:3306/trading_ledger',
          `UPLOAD_HOST_DIR=${missingMount}/upload`,
          `MULEDGER_LOCAL_BACKUP_ROOT=${missingMount}/backup`,
          'LOCAL_RETENTION_DAYS=30',
          'MULEDGER_BACKUP_MIN_FREE_BYTES=0',
        ].join('\n') + '\n',
      );
      const result = runRunner(f, {
        FAKE_DOCKER_SUCCEED_ON: '1',
        MULEDGER_BACKUP_REQUIRED_MOUNT: missingMount,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Required NAS mount is not active');
      expect(existsSync(f.dockerLog)).toBe(false);
      const status = JSON.parse(readFileSync(f.statusFile, 'utf8'));
      expect(status).toMatchObject({ status: 'FAILED', attempts: 0 });
    } finally {
      f.cleanup();
    }
  });
});

describe('MULEDGER backup status checker', () => {
  it.each(['scheduled', 'receipts', 'host', 'docker', 'running'] as const)(
    'bounds inventory and retains independent results: %s', stage => {
      const f = fixture();
      try {
        const state = path.join(f.root, 'offsite/state');
        const receipts = path.join(state, 'receipts');
        mkdirSync(receipts, {recursive:true});
        mkdirSync(path.join(f.backup,'snapshots'), {recursive:true});
        for (const stamp of ['21000101-000001','21000101-000002']) {
          writeFileSync(path.join(receipts, stamp + '.json'), JSON.stringify({
            point:'snapshots/2100/01/01/muledger-' + stamp, result:'SUCCESS',
          }));
        }
        const inventory = path.join(state, 'inventory-status.json');
        writeFileSync(inventory, '{"ok":true}');
        const started = path.join(f.root, 'started');
        const hang = path.join(f.root, 'hang.cjs');
        writeFileSync(hang, `
          if (process.env.DATABASE_URL) process.exit(9);
          require('node:fs').writeFileSync(${JSON.stringify(started)}, String(process.pid));
          process.on('SIGTERM', () => {});
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
        `);
        writeFileSync(f.fakeDocker, `#!/bin/sh
set -eu
case "$1" in
  ps)
    test "$5" = "label=$(cat "$HOME/label")"
    test -e "$HOME/removed" || echo "${'a'.repeat(64)} ${stage === 'running' ? 'running' : 'created'}"
    exit 0;;
  rm)
    test "$*" = "rm ${'a'.repeat(64)}"
    touch "$HOME/removed"; exit 0;;
  run)
    test "$4" = --label
    echo "$5" > "$HOME/label";;
  *) exit 1;;
esac
case "$*" in *"--rm"*"--network none"*"timeout"*"--kill-after"*"--reader") ;; *) exit 1;; esac
test -z "\${DATABASE_URL:-}"
cat >/dev/null
${stage === 'docker' || stage === 'running' ? 'exec node "' + hang + '"' : 'echo \'["missing","missing"]\''}
`);
        // Substitute a wedged native read only in the target child, never in the supervisor.
        const program = `
          const cp = require('node:child_process'), spawn = cp.spawn;
          cp.spawn = (bin,args,opts) => {
            if (args[1] === '--${stage === 'scheduled' ? 'host' : stage}') {
              return spawn(process.execPath, [${JSON.stringify(hang)}], opts);
            }
            return spawn(bin,args,opts);
          };
          require(process.argv[1]).audit({
            platform:'darwin', localMs:700, dockerMs:900,
          }).then(code => {process.exitCode = code});
        `;
        const result = spawnSync(process.execPath, ['-e', program, path.join(path.dirname(runner),'retained-points.cjs')], {
          encoding:'utf8', timeout:5000, env:{
            NODE_ENV:'test', HOME:f.root, PATH:process.env.PATH, DATABASE_URL:'must-not-leak',
            MULEDGER_OFFSITE_STATE:state, MULEDGER_LOCAL_BACKUP_ROOT:f.backup, LOCAL_RETENTION_DAYS:'30',
            MULEDGER_BACKUP_REQUIRED_MOUNT:stage === 'scheduled' ? f.root : '',
            DOCKER_BIN:f.fakeDocker, MULEDGER_BACKUP_DOCKER_IMAGE:'synthetic',
          },
        });
        expect(result.status).toBe(stage === 'scheduled' ? 1 : 2);
        expect(result.stdout + result.stderr).not.toMatch(/21000101|must-not-leak/);
        const saved = JSON.parse(readFileSync(inventory,'utf8'));
        if (stage === 'scheduled') {
          expect(existsSync(started)).toBe(false);
          expect(saved).toMatchObject({ok:true, hostView:'NOT_REQUESTED', readerView:'OK', missing:2, hostDifferences:null});
        } else {
          const pid = Number(readFileSync(started,'utf8'));
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({code:'ESRCH'}));
          expect(saved.ok).toBe(false);
          if (stage === 'receipts') expect(saved).toMatchObject({receipts:'TIMEOUT', readerView:'NOT_RUN'});
          if (stage === 'host') expect(saved).toMatchObject({hostView:'TIMEOUT', readerView:'OK', missing:2, hostDifferences:null});
          if (stage === 'docker' || stage === 'running') {
            expect(saved).toMatchObject({hostView:'OK', readerView:'TIMEOUT', hostMissing:2, missing:null,
              readerCleanup:stage === 'docker' ? 'REMOVED' : 'UNCONFIRMED'});
            expect(existsSync(path.join(f.root,'removed'))).toBe(stage === 'docker');
          }
        }
      } finally { f.cleanup(); }
    },
  );
  it('scans the current publication without a receipt but does not confirm its retention', () => {
    const f = fixture();
    try {
      const state = path.join(f.root, 'state');
      const stamp = '21000101-000001';
      const point = 'snapshots/2100/01/01/muledger-' + stamp;
      const dir = path.join(f.backup,point);
      mkdirSync(dir, {recursive:true});
      mkdirSync(path.join(state, 'receipts'), {recursive:true});
      const bytes = manifest(stamp);
      const hash = createHash('sha256').update(bytes).digest('hex');
      writeFileSync(path.join(dir, 'manifest.json'), bytes);
      writeFileSync(path.join(dir, 'manifest.json.sha256'), hash + '  manifest.json\n');
      // Run the actual inline reader, mapping only its fixed in-container root.
      writeFileSync(f.fakeDocker, `#!/bin/sh
set -eu
while [ "$1" != "-e" ]; do shift; done
program=$(printf '%s' "$2" | sed "s|'/backup'|process.env.HOME + '/backup'|g")
shift 2
exec node -e "$program" "$@"
`);
      const run = () => spawnSync(process.execPath, [path.join(path.dirname(runner),'retained-points.cjs')], {
        encoding:'utf8', env:{NODE_ENV:'test', HOME:f.root, PATH:process.env.PATH, DOCKER_BIN:f.fakeDocker,
          MULEDGER_OFFSITE_STATE:state, MULEDGER_LOCAL_BACKUP_ROOT:f.backup, MULEDGER_PUBLISHED_POINT:point,
          LOCAL_RETENTION_DAYS:'30', MULEDGER_BACKUP_DOCKER_IMAGE:'synthetic'},
      });
      const status = () => JSON.parse(readFileSync(path.join(state,'inventory-status.json'),'utf8'));
      expect(run().status).toBe(1);
      expect(status()).toMatchObject({checked:1, currentView:'OK', receipts:'CURRENT_UNBOUND'});
      writeFileSync(path.join(state,'receipts',stamp+'.json'), JSON.stringify({
        point,result:'SUCCESS',source_manifest_sha256:hash,
      }));
      expect(run().status).toBe(0);
      expect(status()).toMatchObject({checked:1, currentView:'OK', receipts:'OK', hostDifferences:0});
    } finally { f.cleanup(); }
  });

  it('rejects a different publication even with a valid manifest checksum and does not mistake mount loss for missing points', () => {
    const f = fixture();
    try {
      const inspect = jest.requireActual('./retained-points.cjs').inspect;
      const stamp = '21000101-000001';
      const point = 'snapshots/2100/01/01/muledger-' + stamp;
      const dir = path.join(f.backup,point);
      expect(() => inspect(f.backup,[{point}])).toThrow();
      mkdirSync(dir, {recursive:true});
      const check = (bytes:string, hash?:string) => {
        writeFileSync(path.join(dir, 'manifest.json'), bytes);
        const actual = createHash('sha256').update(bytes).digest('hex');
        writeFileSync(path.join(dir, 'manifest.json.sha256'), actual + '  manifest.json\n');
        return inspect(f.backup,[{point, hash}]);
      };
      expect(check(manifest(stamp))).toEqual(['ok']);
      expect(check(manifest(stamp),'0'.repeat(64))).toEqual(['invalid']);
      expect(check(manifest(stamp).replace('muledger','other'))).toEqual(['invalid']);
      expect(check(manifest('21000101-000002'))).toEqual(['invalid']);
      writeFileSync(path.join(dir, 'manifest.json'), manifest(stamp));
      expect(inspect(f.backup,[{point}])).toEqual(['invalid']);
    } finally { f.cleanup(); }
  });

  it('compares both publication views without giving the reader a DB or writable mounts', () => {
    const f = fixture();
    try {
      const fixtures = ['21000101-000001','21000101-000002','21000101-000003'];
      const state = path.join(f.root, 'state');
      const receipts = path.join(state, 'receipts');
      mkdirSync(receipts, {recursive:true});
      for (const [i, stamp] of fixtures.entries()) {
        const bytes = manifest(stamp);
        const digest = createHash('sha256').update(bytes).digest('hex');
        const point = 'snapshots/2100/01/01/muledger-' + stamp;
        writeFileSync(path.join(receipts, stamp+'.json'), JSON.stringify({
          point, result:'SUCCESS', source_manifest_sha256:i === 1 ? 'b'.repeat(64) : digest,
        }));
        if (i === 2) continue;
        const dir = path.join(f.backup, point);
        mkdirSync(dir, {recursive:true});
        writeFileSync(path.join(dir, 'manifest.json'), bytes);
        writeFileSync(path.join(dir, 'manifest.json.sha256'), digest + '  manifest.json\n');
      }
      writeFileSync(path.join(receipts, '20000101-000002.json'), 'expired and never opened');
      writeFileSync(f.fakeDocker, `#!/bin/sh
set -eu
test -z "\${DATABASE_URL:-}"
case "$*" in *"--network none"*"target=/backup,readonly"*"--kill-after"*"--reader") ;; *) exit 1;; esac
case "$*" in *"--mount"*"--mount"*|*"21000101"*|*"/audit.cjs"*) exit 1;; esac
cat >/dev/null
echo '["ok","invalid","missing"]'
`);
      const audit = () => spawnSync(process.execPath, [path.join(path.dirname(runner),'retained-points.cjs')], {
        encoding: 'utf8', env:{ HOME:f.root, NODE_ENV:'test', PATH:process.env.PATH,
          MULEDGER_OFFSITE_STATE:state, MULEDGER_LOCAL_BACKUP_ROOT:f.backup, LOCAL_RETENTION_DAYS:'30',
          DOCKER_BIN:f.fakeDocker, MULEDGER_BACKUP_DOCKER_IMAGE:'synthetic', DATABASE_URL:'not-forwarded' },
      });
      const result = audit();
      expect(result.status).toBe(1);
      expect(JSON.parse(readFileSync(path.join(state,'inventory-status.json'),'utf8'))).toMatchObject({
        checked:3, missing:1, invalid:1, unreadable:0, hostDifferences:0,
      });
      expect(result.stdout + result.stderr).not.toContain('21000101');
      writeFileSync(f.fakeDocker, '#!/bin/sh\nexit 1\n');
      expect(audit().status).toBe(2);
      expect(JSON.parse(readFileSync(path.join(state,'inventory-status.json'),'utf8')).ok).toBe(false);
    } finally { f.cleanup(); }
  });
  it('separates retained gaps, stale sampling, a previous restore, and a current remote receipt', () => {
    const f = fixture();
    try {
      const dir = path.join(f.root, 'offsite/state');
      mkdirSync(path.join(dir, 'pending'), { recursive: true });
      const now = new Date().toISOString();
      const update = (key: string, value: object) =>
        writeFileSync(path.join(dir, key + '-status.json'), JSON.stringify(value));
      const check = () => spawnSync('bash', [statusChecker, '--status', f.statusFile], {
        encoding: 'utf8', env: { NODE_ENV: 'test', HOME:f.root, PATH: process.env.PATH, TMPDIR:f.root },
      });
      const local = {status:'SUCCESS',lastSuccessfulAt:now,publishedSnapshot:'current'};
      writeFileSync(f.statusFile, JSON.stringify({...local,cleanupStatus:'SUCCESS'}));
      const snapshot='b'.repeat(64);
      update('cloud', {result:'SUCCESS', latest_recovery_point: {point:'current',snapshot,snapshot_time:now}});
      update('inventory', {checkedAt:now,checked:5,missing:2,invalid:0,unreadable:0,hostDifferences:0});
      update('sample',{ok:true,checkedAt:'2020-01-01T00:00:00Z'});
      update('recovery',{ok:true,snapshotSha256:'c'.repeat(64)});
      const result = check();
      expect(result.status).toBe(1);
      for (const event of ['LOCAL=HEALTHY','OFFSITE=HEALTHY','RETAINED=INCOMPLETE','MISSING_COUNT=2',
        'CAPACITY_SAMPLE=STALE','RESTORE=OTHER_POINT','CLEANUP_STATUS=NOT_CONFIRMED']) expect(result.stdout).toContain(event);
      expect(result.stdout).not.toContain(snapshot);
      writeFileSync(f.statusFile, JSON.stringify({...local,cleanupStatus:'DEFERRED',cleanupExitCode:75}));
      expect(check().stdout).toContain('CLEANUP_STATUS=DEFERRED');
      update('inventory', {checkedAt:now, ok:false, receipts:'OK', hostView:'TIMEOUT', readerView:'OK', missing:2});
      const stalled = check();
      expect(stalled.status).toBe(1);
      for (const field of ['RETAINED=FAILED','MISSING_COUNT=2','HOST_VIEW=TIMEOUT','READER_VIEW=OK',
        'CLEANUP_STATUS=DEFERRED','OFFSITE=HEALTHY']) expect(stalled.stdout).toContain(field);
      writeFileSync(f.statusFile, JSON.stringify({...local,cleanupStatus:'WORKER_OK'}));
      update('inventory', {checkedAt:new Date(Date.parse(now)-10000).toISOString(),checked:3,missing:0});
      expect(check().stdout).toContain('CLEANUP_STATUS=NOT_CONFIRMED');
      update('inventory', {checkedAt:now,checked:5,missing:0,invalid:0,unreadable:0,hostDifferences:0});
      update('sample',{ok:true,checkedAt:now});
      update('recovery',{ok:true,snapshotSha256:createHash('sha256').update(snapshot).digest('hex')});
      const healthy = check();
      expect(healthy.stdout).toContain('RESTORE=VERIFIED');
      expect(healthy.stdout).toContain('CLEANUP_STATUS=SUCCESS');
      expect(healthy.status).toBe(0);
      writeFileSync(path.join(dir,'pending','one.json'),'{}');
      expect(check().stdout).toContain('OFFSITE=PENDING');
    } finally { f.cleanup(); }
  });
  it('accepts a fresh successful backup and rejects a stale one', () => {
    const f = fixture();
    try {
      const now = new Date().toISOString();
      writeFileSync(
        f.statusFile,
        JSON.stringify({
          schemaVersion: 1,
          status: 'SUCCESS',
          startedAt: now,
          completedAt: now,
          lastSuccessfulAt: now,
          attempts: 1,
          exitCode: 0,
          mode: 'BACKUP',
        }),
      );

      const fresh = spawnSync('bash', [statusChecker, '--status', f.statusFile], {
        encoding: 'utf8',
        env: { NODE_ENV:'test', HOME:f.root, PATH:process.env.PATH, MULEDGER_BACKUP_MAX_AGE_SECONDS: '129600' },
      });
      expect(fresh.status).toBe(0);
      expect(fresh.stdout).toContain('RESULT=HEALTHY');

      const staleStatus = JSON.parse(readFileSync(f.statusFile, 'utf8'));
      staleStatus.lastSuccessfulAt = '2020-01-01T00:00:00.000Z';
      writeFileSync(f.statusFile, JSON.stringify(staleStatus));

      const stale = spawnSync('bash', [statusChecker, '--status', f.statusFile], {
        encoding: 'utf8',
        env: { NODE_ENV:'test', HOME:f.root, PATH:process.env.PATH, MULEDGER_BACKUP_MAX_AGE_SECONDS: '129600' },
      });
      expect(stale.status).not.toBe(0);
      expect(stale.stdout).toContain('RESULT=STALE');
    } finally {
      f.cleanup();
    }
  });
});
