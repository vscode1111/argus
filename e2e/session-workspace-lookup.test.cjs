// The ?session= deep link recovers the workspace from the transcript on every connection.
// It must read only as far as the first record with a cwd: reading a whole 100 MB transcript
// synchronously stalled the daemon.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-workspace-lookup-'));
const env = { USERPROFILE: home, HOME: home, ARGUS_CONFIG: path.join(home, 'config.json') };
const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
fs.writeFileSync(env.ARGUS_CONFIG, '{}');

const workspace = path.join(home, 'склад-inventory');
const projectDir = path.join(home, '.claude', 'projects', 'inventory');
fs.mkdirSync(workspace);
fs.mkdirSync(projectDir, { recursive: true });

const { findWorkspaceForSession } = require('../out/backend/sessions');

after(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function transcript(text) {
  const id = randomUUID();
  fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), text);
  return id;
}

const cwdLine = JSON.stringify({ type: 'user', cwd: workspace });

test('a large transcript is read only up to its first cwd', () => {
  const filler = JSON.stringify({ type: 'assistant', text: 'crate '.repeat(1000) }) + '\n';
  const id = transcript(cwdLine + '\n' + filler.repeat(1500));
  const { readSync, readFileSync } = fs;
  let bytes = 0;
  fs.readSync = (...args) => {
    const size = readSync(...args);
    bytes += size;
    return size;
  };
  fs.readFileSync = (...args) => {
    const content = readFileSync(...args);
    bytes += content.length;
    return content;
  };

  try {
    assert.equal(findWorkspaceForSession(id), workspace);
  } finally {
    fs.readSync = readSync;
    fs.readFileSync = readFileSync;
  }

  assert.ok(bytes <= 128 * 1024, `read ${bytes} bytes`);
});

test('a cwd is found after a line longer than one read, broken lines and CRLF', () => {
  const long = JSON.stringify({ type: 'assistant', text: 'ящик'.repeat(50_000) });
  const id = transcript(['{broken', '', long, cwdLine].join('\r\n') + '\r\n');

  assert.equal(findWorkspaceForSession(id), workspace);
});

test('a cwd line split between two reads keeps its multi-byte characters', () => {
  for (let shift = 0; shift < 12; shift++) {
    const lead = 64 * 1024 - Buffer.byteLength(cwdLine) + shift;
    const id = transcript(' '.repeat(lead - 1) + '\n' + cwdLine);

    assert.equal(findWorkspaceForSession(id), workspace);
  }
});

test('a transcript without a cwd resolves to nothing', () => {
  assert.equal(findWorkspaceForSession(transcript('{"type":"summary"}\n')), null);
});
