#!/usr/bin/env node
/**
 * Interactive DeepSeek Harness executor demo: the run directory and the
 * local services behind it. From the AGNAP checkout, after `pnpm build`:
 *
 *   pnpm demo:executor setup [--run-dir D] [--live] [--tool-last]
 *   pnpm demo:executor start  <run-dir>
 *   pnpm demo:executor status <run-dir>
 *   pnpm demo:executor stop   <run-dir> [--remove]
 *   pnpm demo:executor verify <run-dir> [--session PATH ...]
 *
 * `setup` creates a fresh run directory: the owner key pair (owner/), the
 * executor's resource-server key and the grant server's registry, a new
 * agnapd.json with absolute paths and a new SQLite grant state record, and
 * the Harness overlay, which holds no key path. `start` runs the grant server,
 * agnapd and (by default) the local canary as loopback processes. `stop` ends
 * them. `verify` scans the run directory and the demo's Harness session output
 * for the downstream credential, private JWK members and the tool body's
 * marker.
 *
 * The default run sends comments to a local canary with a dummy credential.
 * `setup --live` sends them to https://api.github.com instead; `start` then
 * reads AGNAP_DEMO_GITHUB_TOKEN from its own environment and gives it to
 * agnapd only. The token is never written to the run directory.
 *
 * Runs from `dist/demo/cli.js`; it starts the other packages' built CLIs.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BODY_RAN_MARKER } from './comment-tool.js';
import { scan, walk } from './scan.js';
import type { ScanTarget, Secret } from './scan.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGNAP_ROOT = resolve(HERE, '../../../..');
const HOST = '127.0.0.1';
const PORTS = { grantServer: 4000, agnapd: 4100, canary: 4200 };
const ISSUER = `http://${HOST}:${PORTS.grantServer}/`;
const GITHUB_TOKEN_ENV = 'AGNAP_DEMO_GITHUB_TOKEN';
const CANARY_TOKEN_ENV = 'CANARY_TOKEN';
/** The grant server's default token lifetime; `gnap-server serve` has no flag for it. */
const TOKEN_TTL_SECONDS = 600;
const OWNER_WAIT_SECONDS = 300;

const cli = (pkg: string) => join(AGNAP_ROOT, 'packages', pkg, 'dist', 'cli.js');
const CLIS = { gnapServer: cli('gnap-server'), owner: cli('owner'), agnapd: cli('executor') };
const PLUGIN = join(AGNAP_ROOT, 'packages', 'deepseek', 'dist', 'index.js');
const TOOL_PLUGIN = join(HERE, 'comment-tool.js');
const CANARY = join(AGNAP_ROOT, 'packages', 'executor', 'examples', 'canary.mjs');

type Service = 'grant-server' | 'agnapd' | 'canary';
type Mode = 'canary' | 'live-github';

/** `run.json`: what `setup` chose, and when `start` last ran. */
interface RunMeta {
  demo: 'agnap-deepseek-executor';
  mode: Mode;
  createdAt: string;
  startedAt?: string;
  agnapRoot: string;
  host: string;
  ports: Partial<Record<Service, number>>;
  tokenTtlSeconds: number;
  ownerWaitSeconds: number;
  toolPluginOrder: string;
}

type Pids = Partial<Record<Service, number>>;

/** Paths inside a run directory. */
function layout(run: string) {
  return {
    run,
    meta: join(run, 'run.json'),
    pids: join(run, 'pids.json'),
    logs: join(run, 'logs'),
    log: (service: Service) => join(run, 'logs', `${service}.log`),
    ownerDir: join(run, 'owner'),
    ownerKey: join(run, 'owner', 'owner.jwk'),
    ownerPublicKey: join(run, 'owner', 'owner.pub.jwk'),
    registry: join(run, 'grant-server', 'rs-registry.json'),
    agnapdDir: join(run, 'agnapd'),
    agnapdKey: join(run, 'agnapd', 'agnapd-rs.jwk'),
    agnapdConfig: join(run, 'agnapd', 'agnapd.json'),
    grantState: join(run, 'agnapd', 'grant-state.db'),
    dummyCredential: join(run, 'agnapd', 'dummy-credential'),
    overlay: join(run, 'harness', 'agnap-demo.overlay.yml'),
  };
}
type Layout = ReturnType<typeof layout>;

class DemoError extends Error {
  override readonly name = 'DemoError';
}

function fail(message: string): never {
  throw new DemoError(message);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function writeJson(path: string, value: unknown, flag = 'wx'): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644, flag });
}

function loadRun(argument: string | undefined): { paths: Layout; meta: RunMeta } {
  if (argument === undefined) fail('pass the run directory that `setup` printed');
  const paths = layout(resolve(argument));
  if (!existsSync(paths.meta)) fail(`${paths.run} is not a demo run directory (no run.json)`);
  return { paths, meta: readJson<RunMeta>(paths.meta) };
}

function requireBuilt(): void {
  for (const path of [...Object.values(CLIS), PLUGIN, TOOL_PLUGIN]) {
    if (!existsSync(path)) {
      fail(`${relative(AGNAP_ROOT, path)} is missing; run \`pnpm build\` first`);
    }
  }
}

// ---------------------------------------------------------------- setup

/**
 * The Harness overlay: the demo tool plugin and `@agnap/deepseek` with the
 * profile from harness-e2e/agnap-integration.spec.ts.
 */
function overlayYaml(meta: RunMeta, toolLast: boolean): string {
  const tool = [`    - id: agnap-demo-comment-tool`, `      name: ${JSON.stringify(TOOL_PLUGIN)}`];
  const plugin = [
    `    - id: agnap-deepseek`,
    `      name: ${JSON.stringify(PLUGIN)}`,
    `      config:`,
    `        issuer: ${JSON.stringify(ISSUER)}`,
    `        executorUrl: ${JSON.stringify(`http://${HOST}:${PORTS.agnapd}/`)}`,
    `        tokenTtlSeconds: ${TOKEN_TTL_SECONDS}`,
    `        ownerWaitSeconds: ${OWNER_WAIT_SECONDS}`,
    `        denyUnprofiledTools: true`,
    `        unloadRevokeTimeoutMs: 3000`,
    `        profiles:`,
    `          - toolName: comment`,
    `            operation: github.comment.create`,
    `            arguments:`,
    `              repository:`,
    `                authority: identity`,
    `              issue:`,
    `                authority: identity`,
    `              body:`,
    `                authority: free`,
    `            ceiling:`,
    `              calls: 3`,
  ];
  return [
    `# AGNAP executor demo (${meta.mode}), created ${meta.createdAt}.`,
    '# No key path: in executor mode only agnapd introspects tokens.',
    '- insert:',
    ...(toolLast ? [...plugin, ...tool] : [...tool, ...plugin]),
    '',
  ].join('\n');
}

function agnapdConfig(paths: Layout, live: boolean) {
  return {
    port: PORTS.agnapd,
    host: HOST,
    issuer: ISSUER,
    resourceServer: { id: 'agnapd', privateJwkFile: paths.agnapdKey },
    grantState: { sqlite: paths.grantState },
    connectors: [
      {
        type: 'http',
        baseUrl: live ? 'https://api.github.com' : `http://${HOST}:${PORTS.canary}`,
        credential: {
          header: 'authorization',
          prefix: 'Bearer ',
          env: live ? GITHUB_TOKEN_ENV : CANARY_TOKEN_ENV,
        },
        operations: {
          'github.comment.create': {
            method: 'POST',
            path: '/repos/{+repository}/issues/{issue}/comments',
            body: ['body'],
          },
        },
      },
    ],
  };
}

interface SetupOptions {
  runDir?: string;
  live: boolean;
  toolLast: boolean;
}

function setup(options: SetupOptions): void {
  requireBuilt();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const run = resolve(options.runDir ?? join(tmpdir(), 'agnap-executor-demo', stamp));
  if (existsSync(run)) fail(`${run} already exists; every run needs a fresh directory`);
  const paths = layout(run);
  mkdirSync(run, { recursive: true, mode: 0o700 });
  for (const dir of [
    paths.logs,
    dirname(paths.registry),
    paths.agnapdDir,
    dirname(paths.overlay),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // The owner's key pair, in its own 0700 directory; only the public key goes to the grant server.
  execFileSync(process.execPath, [CLIS.owner, 'keygen', paths.ownerDir], { stdio: 'ignore' });

  // The executor's resource-server key; keygen prints one registry entry.
  const entry = JSON.parse(
    execFileSync(process.execPath, [CLIS.agnapd, 'keygen', paths.agnapdKey, '--id', 'agnapd'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  ) as unknown;
  writeJson(paths.registry, [entry]);
  writeJson(paths.agnapdConfig, agnapdConfig(paths, options.live));
  if (!options.live) {
    writeFileSync(paths.dummyCredential, `agnap-demo-dummy-${randomBytes(12).toString('hex')}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
  }

  const meta: RunMeta = {
    demo: 'agnap-deepseek-executor',
    mode: options.live ? 'live-github' : 'canary',
    createdAt: new Date().toISOString(),
    agnapRoot: AGNAP_ROOT,
    host: HOST,
    ports: {
      'grant-server': PORTS.grantServer,
      agnapd: PORTS.agnapd,
      ...(options.live ? {} : { canary: PORTS.canary }),
    },
    tokenTtlSeconds: TOKEN_TTL_SECONDS,
    ownerWaitSeconds: OWNER_WAIT_SECONDS,
    toolPluginOrder: options.toolLast ? 'after @agnap/deepseek' : 'before @agnap/deepseek',
  };
  writeFileSync(paths.overlay, overlayYaml(meta, options.toolLast), { flag: 'wx' });
  writeJson(paths.meta, meta);

  console.log(`run directory: ${run}  (${meta.mode})`);
  console.log(`  owner key pair      ${relative(run, paths.ownerDir)}/`);
  console.log(`  grant server        ${relative(run, paths.registry)}`);
  console.log(`  agnapd              ${relative(run, paths.agnapdConfig)}`);
  console.log(`  Harness overlay     ${relative(run, paths.overlay)}`);
  console.log('\nnext:');
  if (options.live) console.log(`  read -rs ${GITHUB_TOKEN_ENV} && export ${GITHUB_TOKEN_ENV}`);
  console.log(`  pnpm demo:executor start ${run}`);
}

// ---------------------------------------------------------------- start / stop

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: HOST, port });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

async function waitForPort(port: number, child: ChildProcess, service: Service, paths: Layout) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      fail(`${service} exited with code ${child.exitCode}; see ${paths.log(service)}`);
    }
    if (await portOpen(port)) return;
    await sleep(100);
  }
  fail(`${service} did not listen on ${HOST}:${port}; see ${paths.log(service)}`);
}

/** The environment a service gets: no inherited secrets, plus what it needs. */
function serviceEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'SYSTEMROOT']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

function launch(service: Service, args: string[], env: Record<string, string>, paths: Layout) {
  const out = openSync(paths.log(service), 'a', 0o600);
  const child = spawn(process.execPath, args, {
    cwd: paths.run,
    env,
    detached: true,
    stdio: ['ignore', out, out],
  });
  closeSync(out);
  child.unref();
  return child;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPids(paths: Layout): Pids {
  return existsSync(paths.pids) ? readJson<Pids>(paths.pids) : {};
}

function entries<V>(record: Partial<Record<Service, V>>): [Service, V][] {
  return Object.entries(record) as [Service, V][];
}

async function start(argument: string | undefined): Promise<void> {
  requireBuilt();
  const { paths, meta } = loadRun(argument);
  const running = entries(readPids(paths)).filter(([, pid]) => alive(pid));
  if (running.length > 0) {
    fail(`already running (${running.map(([service]) => service).join(', ')}); stop it first`);
  }
  const live = meta.mode === 'live-github';
  let credential: string;
  if (live) {
    credential = process.env[GITHUB_TOKEN_ENV]?.trim() ?? '';
    if (credential === '') {
      fail(`export ${GITHUB_TOKEN_ENV} in this terminal first (read -rs ${GITHUB_TOKEN_ENV})`);
    }
  } else {
    credential = readFileSync(paths.dummyCredential, 'utf8').trim();
  }
  for (const [service, port] of entries(meta.ports)) {
    if (await portOpen(port)) fail(`${HOST}:${port} (${service}) is already in use`);
  }

  const services: [Service, string[], Record<string, string>][] = [
    [
      'grant-server',
      [
        CLIS.gnapServer,
        'serve',
        '--port',
        String(PORTS.grantServer),
        '--issuer',
        ISSUER,
        '--rs-registry',
        paths.registry,
        '--owner-key',
        paths.ownerPublicKey,
        '--continue-wait',
        '1',
      ],
      serviceEnv(),
    ],
    [
      'agnapd',
      [CLIS.agnapd, 'serve', '--config', paths.agnapdConfig],
      serviceEnv({ [live ? GITHUB_TOKEN_ENV : CANARY_TOKEN_ENV]: credential }),
    ],
  ];
  if (!live) services.push(['canary', [CANARY, String(PORTS.canary)], serviceEnv()]);

  const pids: Pids = {};
  try {
    for (const [service, args, env] of services) {
      const child = launch(service, args, env, paths);
      if (child.pid === undefined) fail(`${service} did not start; see ${paths.log(service)}`);
      pids[service] = child.pid;
      writeJson(paths.pids, pids, 'w');
      const port = meta.ports[service];
      if (port !== undefined) await waitForPort(port, child, service, paths);
    }
  } catch (error) {
    stopPids(pids);
    writeJson(paths.pids, {}, 'w');
    throw error;
  }
  meta.startedAt = new Date().toISOString();
  writeJson(paths.meta, meta, 'w');

  const harnessDir = process.env.HARNESS_DIR ?? '/absolute/path/to/deepseek-harness';
  console.log(`started ${Object.keys(pids).join(', ')} for ${paths.run}`);
  for (const [service, port] of entries(meta.ports)) {
    const log = relative(paths.run, paths.log(service));
    console.log(`  ${service.padEnd(12)} http://${HOST}:${port}/   log: ${log}`);
  }
  console.log('\nterminal 2, the owner:');
  console.log(`  node ${CLIS.owner} watch --url ${ISSUER} --key ${paths.ownerKey}`);
  console.log('\nterminal 3, DeepSeek Harness (pinned checkout, existing model configuration):');
  console.log(`  cd ${harnessDir} && pnpm dsh web --patch ${paths.overlay}`);
  if (!live) {
    console.log('\nwatch the canary:');
    console.log(`  tail -f ${paths.log('canary')}`);
  }
  console.log('\nwhen done:');
  console.log(`  pnpm demo:executor stop ${paths.run}`);
  console.log(`  pnpm demo:executor verify ${paths.run}`);
}

/** Send SIGTERM to each live service's process group. */
function stopPids(pids: Pids): [Service, number][] {
  const stopped: [Service, number][] = [];
  for (const [service, pid] of entries(pids)) {
    if (!alive(pid)) continue;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        continue;
      }
    }
    stopped.push([service, pid]);
  }
  return stopped;
}

async function stop(argument: string | undefined, remove: boolean): Promise<void> {
  const { paths } = loadRun(argument);
  const stopped = stopPids(readPids(paths));
  for (let i = 0; i < 50 && stopped.some(([, pid]) => alive(pid)); i++) await sleep(100);
  for (const [, pid] of stopped) if (alive(pid)) process.kill(pid, 'SIGKILL');
  writeJson(paths.pids, {}, 'w');
  const names = stopped.map(([service]) => service).join(', ');
  console.log(stopped.length === 0 ? 'nothing was running' : `stopped ${names}`);
  if (remove) {
    rmSync(paths.run, { recursive: true, force: true });
    console.log(`removed ${paths.run}`);
  }
}

interface CanaryLine {
  n: number;
  method: string;
  url: string;
}

function status(argument: string | undefined): void {
  const { paths, meta } = loadRun(argument);
  const pids = readPids(paths);
  const started = meta.startedAt !== undefined ? `, started ${meta.startedAt}` : '';
  console.log(`${paths.run}  (${meta.mode}${started})`);
  for (const [service, port] of entries(meta.ports)) {
    const pid = pids[service];
    const state = pid !== undefined && alive(pid) ? `running (pid ${pid})` : 'stopped';
    console.log(`  ${service.padEnd(12)} ${HOST}:${port}  ${state}`);
  }
  if (meta.mode === 'canary' && existsSync(paths.log('canary'))) {
    const calls = readFileSync(paths.log('canary'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as CanaryLine);
    console.log(`  canary count ${calls.length}`);
    for (const call of calls) console.log(`    ${call.n}. ${call.method} ${call.url}`);
  }
}

// ---------------------------------------------------------------- verify

/** The pinned Harness's session directories that changed since `start`. */
function recentSessions(meta: RunMeta): string[] {
  const configured = process.env.DSH_HOME?.trim();
  const home = configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh');
  const root = join(resolve(home.replace(/^~(?=$|[/\\])/, homedir())), 'sessions');
  if (!existsSync(root)) fail(`no Harness session store at ${root}; pass --session PATH`);
  if (meta.startedAt === undefined) fail('the run was never started, so no session belongs to it');
  const since = Date.parse(meta.startedAt);
  const picked = readdirSync(root)
    .map((entry) => join(root, entry))
    .filter((path) => walk(path).some((file) => statSync(file).mtimeMs >= since));
  if (picked.length === 0) {
    fail(
      `no session under ${root} changed since the run started (${meta.startedAt}); pass --session PATH`,
    );
  }
  return picked;
}

function verify(argument: string | undefined, sessionPaths: string[]): void {
  const { paths, meta } = loadRun(argument);
  const secrets: Secret[] = [];
  if (meta.mode === 'live-github') {
    const token = process.env[GITHUB_TOKEN_ENV]?.trim() ?? '';
    if (token === '')
      fail(`export ${GITHUB_TOKEN_ENV} so verify can look for it (it is not printed)`);
    secrets.push({ name: GITHUB_TOKEN_ENV, value: token });
  } else {
    const value = readFileSync(paths.dummyCredential, 'utf8').trim();
    secrets.push({ name: 'dummy downstream credential', value });
  }
  // The exact files that hold these by design: the owner and executor private
  // keys, the credential's own file, and the canary log, which records the
  // credential arriving downstream.
  const excluded = new Set([
    paths.ownerKey,
    paths.agnapdKey,
    paths.dummyCredential,
    paths.log('canary'),
  ]);

  const sessions =
    sessionPaths.length > 0 ? sessionPaths.map((path) => resolve(path)) : recentSessions(meta);
  const targets: ScanTarget[] = [
    {
      label: 'run directory',
      root: paths.run,
      files: walk(paths.run).filter((file) => !excluded.has(file)),
      session: false,
    },
    ...sessions.map((root) => {
      if (!existsSync(root)) fail(`session output ${root} does not exist`);
      return { label: 'Harness session', root, files: walk(root), session: true };
    }),
  ];
  const { scanned, findings } = scan(targets, secrets, BODY_RAN_MARKER);

  console.log(`scanned ${scanned} files`);
  for (const target of targets) console.log(`  ${target.label}: ${target.root}`);
  console.log(`  excluded: ${[...excluded].map((file) => relative(paths.run, file)).join(', ')}`);
  if (findings.length > 0) {
    console.log('\nFAIL');
    for (const finding of findings) console.log(`  ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log('\nPASS: no downstream credential, private JWK material or tool body marker found');
}

// ---------------------------------------------------------------- main

const USAGE =
  'usage: demo setup [--run-dir D] [--live] [--tool-last] | start|status|verify <run-dir> ' +
  '[--session PATH ...] | stop <run-dir> [--remove]';

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      'run-dir': { type: 'string' },
      live: { type: 'boolean' },
      'tool-last': { type: 'boolean' },
      remove: { type: 'boolean' },
      session: { type: 'string', multiple: true },
    },
    allowPositionals: true,
    strict: true,
  });
  const [command, runDir] = positionals;
  switch (command) {
    case 'setup':
      return setup({
        ...(values['run-dir'] !== undefined ? { runDir: values['run-dir'] } : {}),
        live: values.live === true,
        toolLast: values['tool-last'] === true,
      });
    case 'start':
      return start(runDir);
    case 'stop':
      return stop(runDir, values.remove === true);
    case 'status':
      return status(runDir);
    case 'verify':
      return verify(runDir, values.session ?? []);
    case undefined:
    default:
      fail(USAGE);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
