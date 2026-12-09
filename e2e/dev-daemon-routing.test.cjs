const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');

const repo = path.resolve(__dirname, '..');
const launcher = path.join(repo, 'scripts', 'dev.js');
const configFile = path.join(repo, 'webview', 'vite.dev.config.ts');
const run = promisify(execFile);

async function daemonFixture(t, healthPid = process.pid) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'argus-dev-route-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const daemon = http.createServer((req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404);
    res.end(JSON.stringify({ pid: healthPid }));
  });
  await new Promise(resolve => daemon.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => daemon.close(resolve)));
  const port = daemon.address().port;
  const file = path.join(dir, 'daemon.json');
  await fs.writeFile(file, JSON.stringify({ port, pid: process.pid }));
  return { dir, file, port };
}

async function launchedProcesses(file, args = [], configPath = '') {
  const instrumented = `
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    const launcher = process.argv[1];
    require('child_process').spawn = (bin, args) => {
      console.log('child: ' + JSON.stringify({ bin, args }));
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return child;
    };
    require(launcher);
  `;
  const { stdout } = await run(process.execPath, ['-e', instrumented, launcher, ...args], {
    cwd: repo,
    env: { ...process.env, ARGUS_DAEMON_FILE: file, ARGUS_CONFIG: configPath, ARGUS_GRAPH_DB: '' },
    timeout: 10_000,
  });
  return stdout.split(/\r?\n/).filter(line => line.startsWith('child: ')).map(line => JSON.parse(line.slice(7)));
}

test('the default dev launch connects its frontend to the registered daemon without starting a second backend', async t => {
  const { file } = await daemonFixture(t);
  const children = await launchedProcesses(file);
  assert.equal(children.length, 1, 'only Vite should start when the daemon already owns the sessions');
  assert.match(children[0].bin, /vite/);
  assert.ok(children[0].args.includes('shared-daemon'));
});

test('standalone and isolated configurations keep the watched backend', async t => {
  const { dir, file } = await daemonFixture(t);
  for (const children of [
    await launchedProcesses(file, ['--standalone']),
    await launchedProcesses(file, [], path.join(dir, 'private-config.json')),
    await launchedProcesses(path.join(dir, 'missing-registration.json')),
  ]) {
    assert.equal(children.length, 2);
    assert.ok(children[0].args.includes('standalone'));
    assert.ok(children[1].args.includes('server/index.ts'));
  }
});

test('a health response from a different process cannot replace a live registered daemon', async t => {
  const { file } = await daemonFixture(t, process.pid + 1);
  await assert.rejects(launchedProcesses(file), error => {
    assert.match(error.stderr, /registered Argus daemon did not answer/);
    assert.doesNotMatch(error.stdout, /child: /);
    return true;
  });
});

test('the shared dev frontend keeps LAN binding and renders the daemon port in the browser page', async t => {
  const { dir, file, port } = await daemonFixture(t);
  const vite = pathToFileURL(require.resolve('vite')).href;
  const script = `
    import http from 'node:http';
    const { createServer } = await import(process.argv[1]);
    const server = await createServer({
      configFile: process.argv[2], mode: 'shared-daemon', cacheDir: process.argv[3],
      logLevel: 'silent', server: { middlewareMode: true, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const frontend = http.createServer(server.middlewares);
    try {
      await new Promise(resolve => frontend.listen(0, '127.0.0.1', resolve));
      const response = await fetch('http://127.0.0.1:' + frontend.address().port, { headers: { Connection: 'close' } });
      const html = await response.text();
      console.log(JSON.stringify({ host: server.config.server.host, target: html.match(/name="argus-backend-port" content="([0-9]+)"/)?.[1] }));
    } finally {
      await new Promise(resolve => frontend.close(resolve));
      await server.close();
    }
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script, vite, configFile, dir], {
    cwd: repo,
    env: { ...process.env, ARGUS_DAEMON_FILE: file, ARGUS_CONFIG: '', ARGUS_GRAPH_DB: '' },
    timeout: 12_000,
  });
  assert.deepEqual(JSON.parse(stdout), { host: true, target: String(port) });
});
