#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const { findDevelopmentDaemonPort, hasDevelopmentOverrides } = require('./dev-routing.js');

const isWin = process.platform === 'win32';
const viteBin = path.join(__dirname, '..', 'node_modules', '.bin', isWin ? 'vite.cmd' : 'vite');
const reset = '\x1b[0m';
const feColor = '\x1b[36m';
const beColor = '\x1b[32m';
const feTag = `${feColor}[fe]${reset} `;
const beTag = `${beColor}[be]${reset} `;

function forward(stream, tag) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) process.stdout.write(tag + line + '\n');
  });
  stream.on('end', () => { if (buf) process.stdout.write(tag + buf + '\n'); });
}

let fe = null;
let be = null;

function startBackend() {
  const tsxBin = path.join(__dirname, '..', 'node_modules', '.bin', isWin ? 'tsx.cmd' : 'tsx');
  be = spawn(isWin ? `"${tsxBin}"` : tsxBin, [
    'watch', '--clear-screen=false',
    '--include', 'server', '--include', 'src/backend',
    'server/index.ts',
  ], { stdio: ['ignore', 'pipe', 'pipe'], shell: isWin });

  forward(be.stdout, beTag);
  forward(be.stderr, beTag);

  be.on('exit', (code, signal) => {
    // --watch restarts with specific signals; don't kill everything
    if (signal === 'SIGTERM') {
      process.stdout.write(`${beTag}restarting...\n`);
      return;
    }
    process.stdout.write(`${beTag}exited (${signal || code})\n`);
    if (!fe.killed) fe.kill();
    process.exit(code ?? 1);
  });
}

async function start() {
  const standalone = process.argv.includes('--standalone') || hasDevelopmentOverrides();
  const daemonPort = standalone ? undefined : await findDevelopmentDaemonPort();
  const mode = daemonPort === undefined ? 'standalone' : 'shared-daemon';
  fe = spawn(isWin ? `"${viteBin}"` : viteBin, ['--config', 'webview/vite.dev.config.ts', '--mode', mode], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWin,
  });
  forward(fe.stdout, feTag);
  forward(fe.stderr, feTag);
  fe.on('exit', (code, signal) => {
    process.stdout.write(`${feTag}exited (${signal || code})\n`);
    if (be && !be.killed) be.kill();
    process.exit(code ?? 1);
  });

  if (daemonPort === undefined) startBackend();
  else process.stdout.write(`${beTag}using the running Argus daemon on port ${daemonPort}\n`);
}

const shutdown = () => {
  if (fe && !fe.killed) fe.kill();
  if (be && !be.killed) be.kill();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch(error => {
  process.stderr.write(`${beTag}${error.message}\n`);
  process.exitCode = 1;
});
