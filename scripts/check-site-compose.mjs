import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';

const root = realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const label = 'org.opencontainers.image.version';
const project = 'trading-ledger-system';
const sha = /^sha256:[a-f0-9]{64}$/;
const insist = (condition, message) => { if (!condition) throw new Error(message); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function docker(args, json = false) {
  // No ambient Compose or site variables may override the explicitly selected env file.
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CONTEXT']
    .filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const result = spawnSync('docker', args, { cwd: root, env, encoding: 'utf8' });
  // Resolved Compose output and inspect data may contain credentials.
  insist(result.status === 0, 'Docker ' + args[0] + ' failed (exit ' + result.status + '); inspect this stage privately.');
  return json ? JSON.parse(result.stdout) : result.stdout.trim();
}

export function compareReleaseConfigs(current, next, sourceRoot) {
  const left = structuredClone(current), right = structuredClone(next);
  for (const cfg of [left, right]) {
    const app = cfg.services.app;
    insist(cfg.name === project && sha.test(app.image), 'Project or fixed image differs from release policy');
    insist(equal(app.command, ['node', 'server.js']), 'App must start without migrations');
    insist(/^\d+\.\d+\.\d+$/.test(app.labels?.[label]), 'Missing release version label');
    insist(app.build?.context, 'Missing app build context');
  }
  insist(right.services.app.build.context === sourceRoot, 'Candidate build context is not the main checkout');
  const fields = { image: a => a.image, 'build.context': a => a.build.context, [label]: a => a.labels[label] };
  const changed = Object.keys(fields).filter(key => fields[key](left.services.app) !== fields[key](right.services.app));
  for (const cfg of [left, right]) {
    delete cfg.services.app.image;
    delete cfg.services.app.build.context;
    delete cfg.services.app.labels[label];
  }
  insist(equal(left, right), 'Resolved site configuration differs beyond the app image, version or build context');
  return changed;
}

export function verifyRuntime(app, running, cfg, imageEnv) {
  const parseEnv = entries => Object.fromEntries(entries.map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]));
  const ca = app.volumes?.find(m => m.target === caTarget && m.type === 'bind' && m.read_only === true);
  const mounts = running.Mounts.map(m => {
    let source = m.Type === 'volume' ? m.Name : m.Source;
    // Only Docker Desktop's exact alias of the pinned public file is equivalent.
    if (ca?.source.startsWith('/Users/') && m.Type === 'bind' && m.Destination === caTarget &&
        m.RW === false && source === '/host_mnt' + ca.source) source = ca.source;
    return [m.Type, source, m.Destination, m.RW];
  }).sort();
  const expectedMounts = (app.volumes || []).map(m => [m.type, m.type === 'volume' ? cfg.volumes[m.source].name : m.source, m.target, !m.read_only]).sort();
  const networks = Object.keys(app.networks).map(n => cfg.networks[n].name).sort();
  insist(running.State.Running && running.Image === app.image && running.Config.Labels[label] === app.labels[label] &&
    equal(running.Config.Cmd, app.command) && app.restart === running.HostConfig.RestartPolicy.Name, 'Live app image, version, command or restart policy drift');
  insist(equal(parseEnv(running.Config.Env), { ...parseEnv(imageEnv), ...app.environment }), 'Live application environment drift');
  insist(equal(mounts, expectedMounts) && equal(Object.keys(running.NetworkSettings.Networks).sort(), networks), 'Live mounts or networks differ');
  insist(!app.ports?.length && !Object.keys(running.HostConfig.PortBindings ?? {}).length, 'Unexpected app port publishing');
}

const staffKeys = ['MUCONT_STAFF_CALLBACK_URL', 'MUCONT_HANDOVER_BASE_URL',
  'MUCONT_STAFF_SERVICE_TOKEN', 'MUCONT_HANDOVER_SERVICE_TOKEN'];

export function compareStaffConfigs(current, next, sourceRoot, direction) {
  insist(['enable', 'disable'].includes(direction), 'Unknown staff configuration direction');
  const plain = direction === 'enable' ? current : next;
  const staff = structuredClone(direction === 'enable' ? next : current);
  const env = staff.services.app.environment;
  insist(staffKeys.every(key => !Object.hasOwn(plain.services.app.environment, key) &&
    typeof env[key] === 'string' && env[key].trim() === env[key] && env[key]), 'Expected exactly four new staff settings');
  const [callback, base, incoming, outgoing] = staffKeys.map(key => env[key]);
  const origin = URL.parse(env.MU_CONTRACT_SYNC_BASE_URL)?.origin;
  const url = URL.parse(callback);
  insist(url?.protocol === 'https:' && callback === url.origin + '/platform/auth/staff/callback',
    'Expected fixed HTTPS staff callback');
  insist(origin && base === origin && /^https?:/.test(base), 'Expected existing integration origin');
  for (const key of staffKeys) delete env[key];
  insist([incoming, outgoing].every(value => /^[a-f0-9]{64}$/.test(value) &&
    !Object.values(env).includes(value)) && incoming !== outgoing, 'Expected independent 32-byte hex staff settings');
  insist(compareReleaseConfigs(plain, staff, sourceRoot).length === 0,
    'Staff settings require the identical release and build context');
  return staffKeys.map(key => 'app.environment.' + key);
}

const linkKeys = ['MU_CONTRACT_SYNC_BASE_URL', 'MUCONT_INVOICE_BASE_URL', 'MUCONT_HANDOVER_BASE_URL'];
const pinKey = 'MUCONT_LINK_CA_SHA256';
const caTarget = '/run/secrets/ledger-link-ca.pem';

function checkLink(app, sourceRoot) {
  const env = app.environment;
  insist(linkKeys.every(key => env[key] === 'https://ledger-link:8444'), 'Incomplete or invalid private origin');
  const [mount, ...extra] = (app.volumes ?? []).filter(v => v.target === caTarget);
  const file = mount?.source;
  insist(!extra.length && mount?.type === 'bind' && mount.read_only === true &&
    file === path.join(sourceRoot, 'out/private/ledger-link-recovery/public/ledger-link-ca.pem') &&
    file === realpathSync(file) &&
    !mount.bind?.create_host_path, 'Expected one dedicated read-only link CA');
  const pem = readFileSync(file);
  insist(/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem.toString()) &&
    new X509Certificate(pem).ca && createHash('sha256').update(pem).digest('hex') === env[pinKey],
    'Private CA fingerprint or certificate mismatch');
}

export function compareLinkConfigs(current, next, sourceRoot, direction) {
  insist(['link-enable', 'link-disable'].includes(direction), 'Invalid link configuration direction');
  const before = direction === 'link-enable' ? current : next;
  const after = structuredClone(direction === 'link-enable' ? next : current);
  const old = before.services.app.environment, app = after.services.app;
  const legacy = URL.parse(old.MU_CONTRACT_SYNC_BASE_URL);
  insist(legacy?.hostname === 'host.docker.internal' && ['http:', 'https:'].includes(legacy.protocol) &&
    linkKeys.every(key => old[key] === legacy.origin || old[key] === legacy.origin + '/') &&
    !Object.hasOwn(old, pinKey) && !before.services.app.volumes?.some(v => v.target === caTarget),
    'Expected original local staff configuration');
  const secrets = ['MU_CONTRACT_SYNC_TOKEN', 'MUCONT_INVOICE_READ_TOKEN', 'MUCONT_HANDOVER_SERVICE_TOKEN'];
  insist(secrets.every(k => old[k]?.trim()) && new Set(secrets.map(k => old[k].trim())).size === secrets.length,
    'Expected independent integration credentials');
  checkLink(app, sourceRoot);
  for (const key of linkKeys) app.environment[key] = old[key];
  delete app.environment[pinKey];
  app.volumes = app.volumes.filter(v => v.target !== caTarget);
  insist(compareReleaseConfigs(before, after, sourceRoot).length === 0, 'Link changes require the identical release');
  return [...linkKeys, pinKey].map(k => 'app.environment.' + k).concat('app.volumes.' + caTarget);
}

const collaborationKey = 'COLLABORATION_STAFF_SERVICE_TOKEN';
function checkCollaboration(app) {
  const env = app.environment;
  const token = env[collaborationKey];
  insist(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) &&
    Object.values(env).filter(value => value === token).length === 1,
    'Expected one independent collaboration service credential');
}

export function compareCollaborationConfigs(current, next, sourceRoot, direction) {
  insist(['collaboration-enable','collaboration-disable'].includes(direction), 'Invalid collaboration direction');
  const plain = direction === 'collaboration-enable' ? current : next;
  const enabled = structuredClone(direction === 'collaboration-enable' ? next : current);
  insist(!Object.hasOwn(plain.services.app.environment, collaborationKey), 'Collaboration already configured');
  checkCollaboration(enabled.services.app);
  delete enabled.services.app.environment[collaborationKey];
  insist(compareReleaseConfigs(plain, enabled, sourceRoot).length === 0, 'Collaboration requires identical release');
  return ['app.environment.' + collaborationKey];
}

function check(envFile, override, direction) {
  const ids = docker(['ps', '-q', '--filter', 'label=com.docker.compose.project=' + project, '--filter', 'label=com.docker.compose.service=app']).split(/\s+/);
  insist(ids.length === 1 && ids[0], 'Expected one running app');
  const [running] = docker(['inspect', ids[0]], true);
  const labels = running.Config.Labels;
  const cwd = labels['com.docker.compose.project.working_dir'];
  const files = labels['com.docker.compose.project.config_files'].split(',');
  const render = (dir, list) => docker(['compose', '--project-directory', dir, '--env-file', realpathSync(envFile),
    '-p', project, ...list.flatMap(f => ['-f', f]), 'config', '--format', 'json'], true);
  const current = render(cwd, files), next = render(root, [path.join(root, 'docker-compose.yml'), realpathSync(override)]);
  const isLinked = file => ['site.link.override.json','site.collaboration.override.json'].includes(path.basename(file));
  if (isLinked(override)) checkLink(next.services.app, root);
  if (path.basename(override) === 'site.collaboration.override.json') checkCollaboration(next.services.app);
  if (path.basename(files.at(-1)) === 'site.collaboration.override.json') checkCollaboration(current.services.app);
  const compare = direction?.startsWith('collaboration-') ? compareCollaborationConfigs : direction?.startsWith('link-') ? compareLinkConfigs : compareStaffConfigs;
  const changed = direction ? compare(current, next, root, direction) : compareReleaseConfigs(current, next, root);
  const evidence = direction ? { direction, approvalSha256: digest([direction, running.Id, files, override, current, next]) } : {};
  const app = current.services.app;
  if (isLinked(files.at(-1))) {
    checkLink(app, root);
    const observed = docker(['exec', running.Id, 'node', '-e',
      "console.log(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(process.argv[1])).digest('hex'))", caTarget]);
    insist(observed === app.environment[pinKey], 'Mounted public CA differs from release pin');
  }
  verifyRuntime(app, running, current, docker(['image', 'inspect', '--format', '{{json .Config.Env}}', running.Image], true));
  insist(docker(['image', 'inspect', '--format', '{{.Id}}', next.services.app.image]) === next.services.app.image, 'Candidate image is not present locally');
  return { ...evidence, changed, services: Object.keys(current.services), currentFiles: files.length, candidateFiles: 2,
    oldConfigSha256: digest(current), newConfigSha256: digest(next), appEnvironmentKeysChecked: Object.keys(app.environment).length,
    currentImage: app.image, candidateImage: next.services.app.image, currentVersion: app.labels[label], candidateVersion: next.services.app.labels[label] };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    insist(process.argv.length === 4 || (process.argv.length === 5 && ['enable','disable','link-enable','link-disable','collaboration-enable','collaboration-disable'].includes(process.argv[4])), 'Usage: node scripts/check-site-compose.mjs ENV_FILE SITE_OVERRIDE [enable|disable|link-enable|link-disable|collaboration-enable|collaboration-disable]');
    console.log(JSON.stringify(check(process.argv[2], process.argv[3], process.argv[4]), null, 2));
  } catch (err) { console.error('[site-preflight] ' + err.message); process.exitCode = 1; }
}
