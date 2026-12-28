#!/usr/bin/env node
// `pnpm package:win` — builds the Windows app into release/iPhone AI/ (a folder with
// "iPhone AI.exe" and everything it needs; there is no installer yet):
//   iPhone AI.exe   the shell (src-windows, Rust)
//   node.exe        the Node.js that runs this script; its signature must be valid
//   server/, web/   backend, bridge and UI
//   claude-code/    the Agent SDK's Claude Code (left out with --no-claude-code)
//   go-ios/ios.exe  starts WebDriverAgent on the iPhone (--go-ios <path to ios.exe>;
//                   without it the iPhone connection has to be started by hand)
// Nothing is downloaded; cargo works offline with --offline.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('package:win runs on Windows only; use pnpm package:mac on a Mac.');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const goIos = value('--go-ios');
const serverDir = path.join(root, 'packages', 'server');
const webDir = path.join(root, 'packages', 'web');
const shellDir = path.join(root, 'src-windows');
const target = process.env.CARGO_TARGET_DIR ?? path.join(shellDir, 'target');
const out = path.join(root, 'release', 'iPhone AI');

function run(command, commandArgs, cwd) {
  console.log(`> ${path.basename(command)} ${commandArgs.join(' ')}`);
  const { status, error } = spawnSync(command, commandArgs, { cwd, stdio: 'inherit' });
  if (error || status !== 0) throw new Error(`${command} failed (${error?.message ?? status})`);
}

/** The signer's name, or an error if Windows does not trust the file's signature. */
function signer(file) {
  const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"';
  const answer = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { env: { ...process.env, FILE: file, PSModulePath: '' }, encoding: 'utf8' }).trim();
  const [status, subject] = answer.split('|');
  if (status !== 'Valid') throw new Error(`${file} has no valid signature (${status}).`);
  return subject;
}

const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
console.log(`iPhone AI ${version} for Windows`);

const node = process.execPath;
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error(`Node.js 22.13 or later is needed, not ${process.version}.`);
const nodeSigner = signer(node);
if (!/OpenJS Foundation|Node\.js Foundation/.test(nodeSigner)) throw new Error(`node.exe is signed by someone else: ${nodeSigner}`);

run(node, [path.join(serverDir, 'scripts', 'bundle.mjs')], serverDir);
run(node, [path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], webDir);
run('cargo', ['build', '--release', '--locked', ...(args.includes('--offline') ? ['--offline'] : [])], shellDir);

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, 'server'), { recursive: true });
const copy = (from, to) => cpSync(from, path.join(out, to), { recursive: true });
copy(path.join(target, 'release', 'iphone-ai-windows.exe'), 'iPhone AI.exe');
copy(node, 'node.exe');
for (const file of ['server.mjs', 'iphone-bridge.mjs', 'iphone-stream.mjs']) copy(path.join(serverDir, 'dist', file), `server/${file}`);
copy(path.join(webDir, 'dist'), 'web');
copy(path.join(root, 'LICENSE'), 'LICENSE.txt');
copy(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'THIRD_PARTY_NOTICES.md');
if (goIos) copy(path.resolve(goIos), 'go-ios/ios.exe');
else console.warn('Without --go-ios: the iPhone connection has to be started by hand.');
if (!args.includes('--no-claude-code')) {
  const sdk = createRequire(path.join(serverDir, 'package.json')).resolve('@anthropic-ai/claude-agent-sdk');
  const claude = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-win32-${process.arch}/claude.exe`);
  console.log(`claude.exe: ${signer(claude)}`);
  copy(claude, 'claude-code/claude.exe');
}
writeFileSync(path.join(out, 'version.txt'), `${version}\n`);
for (const file of ['iPhone AI.exe', 'node.exe', 'server/server.mjs', 'web/index.html']) {
  if (!existsSync(path.join(out, file)) || statSync(path.join(out, file)).size === 0) throw new Error(`${file} is missing.`);
}
console.log(`Node.js ${process.version} (${nodeSigner.split(',')[0]})\nready: ${out}`);
