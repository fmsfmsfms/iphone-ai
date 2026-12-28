#!/usr/bin/env node
// `pnpm dev`: runs the backend (tsx watch, http://127.0.0.1:47823, data in
// <repo>/.data, on Windows %LOCALAPPDATA%\iPhone AI Dev, unless IPHONE_AI_DATA_DIR is already set) and the Vite dev server (http://localhost:5173) together with
// prefixed logs. Each run gets a fresh desktop token; once the backend prints
// `LISTENING <port>` the sign-in URL is shown (Vite proxies /auth, /api and /ws
// to the backend). Ctrl-C stops both (a second Ctrl-C force-kills).

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, watch } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'packages', 'server');
const webDir = path.join(root, 'packages', 'web');
const isWindows = process.platform === 'win32';
// Windows: outside the repo, which often sits in a OneDrive-synced folder (live
// database files, screenshots and keys must not be synced).
const defaultDataDir =
  isWindows && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'iPhone AI Dev') : path.join(root, '.data');
const dataDir = process.env.IPHONE_AI_DATA_DIR ? path.resolve(process.env.IPHONE_AI_DATA_DIR) : defaultDataDir;
const BACKEND_PORT = 47823;
let webPort = Number(process.env.IPHONE_AI_WEB_PORT ?? 5173);
const STOP_TIMEOUT_MS = 5000;

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = paint('1');
const dim = paint('2');
const red = paint('31');
const green = paint('32');
const cyan = paint('36');
const magenta = paint('35');

const token = randomBytes(32).toString('hex');
const signInUrl = () => `http://localhost:${webPort}/auth/desktop?token=${token}`;

/** @type {{ name: string, child: import('node:child_process').ChildProcess }[]} */
const services = [];
let stopping = false;
let exitCode = 0;
let listeningCount = 0;

function fail(message) {
  console.error(red(`dev: ${message}`));
  process.exit(1);
}

/** Command and leading arguments that run a package's CLI (macOS: its .bin script). */
function cli(dir, name) {
  if (!isWindows) return [binary(dir, name)];
  // Windows cannot spawn the .bin shell scripts, so run the CLI's JavaScript with this Node.
  const packageDir = path.join(dir, 'node_modules', name);
  const manifest = path.join(packageDir, 'package.json');
  if (!existsSync(manifest)) fail(`${path.relative(root, packageDir)} is missing — run \`pnpm install\` first.`);
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  return [process.execPath, path.join(packageDir, typeof bin === 'string' ? bin : bin[name])];
}

function binary(dir, name) {
  const file = path.join(dir, 'node_modules', '.bin', name);
  if (!existsSync(file)) fail(`${path.relative(root, file)} is missing — run \`pnpm install\` first.`);
  return file;
}

function portIsFree(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

/**
 * Windows: another dev server on 127.0.0.1 does not block ours on ::1, and the
 * browser could then open that one with our sign-in link. So both loopback
 * addresses must be free; otherwise the next free port is used.
 */
async function pickWindowsWebPort() {
  const last = process.env.IPHONE_AI_WEB_PORT ? webPort : webPort + 20;
  for (let port = webPort; port <= last; port += 1) {
    if ((await portIsFree(port, '127.0.0.1')) && (await portIsFree(port, '::1'))) {
      if (port !== webPort) console.log(dim(`port ${webPort} is used by another program; the UI runs on ${port}`));
      webPort = port;
      return;
    }
  }
  fail(`port ${webPort} is in use (another dev server?). Set IPHONE_AI_WEB_PORT to a free port.`);
}

function banner(lines) {
  const width = Math.max(...lines.map((line) => line.length));
  const rule = '─'.repeat(width + 4);
  console.log('');
  console.log(green(`┌${rule}┐`));
  for (const line of lines) console.log(`${green('│')}  ${bold(line.padEnd(width))}  ${green('│')}`);
  console.log(green(`└${rule}┘`));
  console.log('');
}

function onBackendLine(line) {
  const match = /^LISTENING (\d+)\s*$/.exec(line);
  if (!match) return;
  listeningCount += 1;
  if (listeningCount === 1) {
    banner([
      'iPhone AI is running (development)',
      '',
      `Open ${signInUrl()}`,
      '',
      `Backend http://127.0.0.1:${match[1]}  ·  Ctrl-C to stop`,
      'The token changes every time `pnpm dev` starts.',
    ]);
  } else {
    console.log(green(`backend restarted on port ${match[1]} — sign in again if needed: ${signInUrl()}`));
  }
}

function pipeLines(stream, prefix, onLine) {
  readline.createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
    console.log(`${prefix} ${line}`);
    onLine?.(line);
  });
}

function start(name, tint, command, args, options) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    // stdin stays an open pipe for the child's lifetime; each service gets its own
    // process group so Ctrl-C is handled here and the whole tree can be signalled.
    stdio: ['pipe', 'pipe', 'pipe'],
    // Windows has no process groups: the services share this console, so Ctrl-C
    // reaches them directly and the backend shuts down cleanly.
    detached: !isWindows,
  });
  const prefix = tint(`[${name}]`.padEnd(8));
  pipeLines(child.stdout, prefix, options.onLine);
  pipeLines(child.stderr, prefix);
  child.on('error', (error) => {
    console.error(`${prefix} ${red(`failed to start: ${error.message}`)}`);
    stopAll(1);
  });
  child.on('exit', (code, signal) => {
    if (stopping || options.onExit?.(code, signal)) return;
    console.error(`${prefix} ${red(`exited (${signal ?? `code ${code}`}); stopping the other service`)}`);
    stopAll(code || 1);
  });
  services.push({ name, child });
  return child;
}

function signalGroup(child, signal) {
  if (!child.pid) return;
  if (isWindows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // The backend shuts down cleanly (and releases the iPhone) when its stdin
    // closes, which also happens if this script dies. Anything else, and a
    // backend that hangs, is ended with everything it started.
    if (signal === 'SIGTERM' && child === windowsBackend) child.stdin.end();
    else {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Group already gone.
  }
}

/** The backend on Windows (see startWindowsBackend). */
let windowsBackend = null;

/**
 * Windows: runs the backend and restarts it when its source changes. `tsx watch`
 * can only kill it there, which would skip the clean shutdown that releases
 * held touches on the iPhone.
 */
function startWindowsBackend(options) {
  let restartTimer = null;
  let restarting = false;
  const launch = () => {
    restarting = false;
    const index = services.findIndex(({ child }) => child === windowsBackend);
    if (index !== -1) services.splice(index, 1);
    windowsBackend = start('server', cyan, process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      ...options,
      env: { ...options.env, IPHONE_AI_EXIT_WITH_STDIN: '1' },
      onExit: () => {
        if (restarting) launch();
        else console.error(red('backend exited; it starts again when a source file changes'));
        return true;
      },
    });
  };
  const restart = () => {
    if (stopping || restarting) return;
    if (windowsBackend.exitCode !== null || windowsBackend.signalCode !== null) {
      launch();
      return;
    }
    restarting = true;
    const child = windowsBackend;
    signalGroup(child, 'SIGTERM');
    setTimeout(() => signalGroup(child, 'SIGKILL'), STOP_TIMEOUT_MS).unref();
  };
  for (const dir of [path.join(serverDir, 'src'), path.join(root, 'packages', 'shared', 'src')]) {
    watch(dir, { recursive: true }, () => {
      clearTimeout(restartTimer);
      restartTimer = setTimeout(restart, 300);
    });
  }
  launch();
}

/** `interrupted`: the services got the same Ctrl-C / console close from Windows and are already stopping. */
function stopAll(code = 0, interrupted = false) {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  console.log(dim('\nstopping backend and web…'));
  if (!(isWindows && interrupted)) for (const { child } of services) signalGroup(child, 'SIGTERM');
  const pending = services.filter(({ child }) => child.exitCode === null && child.signalCode === null);
  if (pending.length === 0) process.exit(exitCode);
  let remaining = pending.length;
  for (const { child } of pending) {
    child.once('exit', () => {
      remaining -= 1;
      if (remaining === 0) {
        // Grandchildren (e.g. Mirroir) share the group; make sure none is left behind.
        for (const service of services) signalGroup(service.child, 'SIGTERM');
        process.exit(exitCode);
      }
    });
  }
  setTimeout(() => {
    console.error(red('services did not stop in time; killing them'));
    for (const { child } of services) signalGroup(child, 'SIGKILL');
    process.exit(exitCode || 1);
  }, STOP_TIMEOUT_MS);
}

process.on('SIGINT', () => {
  if (stopping) {
    for (const { child } of services) signalGroup(child, 'SIGKILL');
    process.exit(130);
  }
  stopAll(0, true);
});
process.on('SIGTERM', () => stopAll(0));
process.on('SIGHUP', () => stopAll(0, true));
process.on('exit', () => {
  for (const { child } of services) signalGroup(child, 'SIGTERM');
});

async function main() {
  if (!existsSync(path.join(serverDir, 'src', 'main.ts'))) fail('packages/server/src/main.ts does not exist yet.');
  const [tsx, ...tsxArgs] = cli(serverDir, 'tsx'); // Windows: only checks that it is installed
  const [vite, ...viteArgs] = cli(webDir, 'vite');

  if (!(await portIsFree(BACKEND_PORT, '127.0.0.1'))) {
    fail(`port ${BACKEND_PORT} is in use (another \`pnpm dev\` or backend running?).`);
  }
  if (isWindows) await pickWindowsWebPort();
  else if (!(await portIsFree(webPort, 'localhost'))) fail(`port ${webPort} is in use (another Vite dev server?).`);

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);

  const childColor = color ? { FORCE_COLOR: '1' } : {};
  const nodeOptions = [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' ');

  console.log(dim(`data: ${dataDir}`));
  const backend = {
    cwd: serverDir,
    env: {
      ...process.env,
      ...childColor,
      NODE_ENV: 'development',
      NODE_OPTIONS: nodeOptions,
      IPHONE_AI_PORT: String(BACKEND_PORT),
      IPHONE_AI_HOST: '127.0.0.1',
      IPHONE_AI_DATA_DIR: dataDir,
      IPHONE_AI_DESKTOP_TOKEN: token,
      IPHONE_AI_WEB_PORT: String(webPort),
    },
    onLine: onBackendLine,
  };
  if (isWindows) startWindowsBackend(backend);
  else start('server', cyan, tsx, [...tsxArgs, 'watch', '--clear-screen=false', 'src/main.ts'], backend);
  start('web', magenta, vite, [...viteArgs, '--port', String(webPort), '--strictPort'], {
    cwd: webDir,
    env: { ...process.env, ...childColor, IPHONE_AI_WEB_PORT: String(webPort) },
  });
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
