const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SuperOwnership } = require(process.env.ARGUS_TEST_OUT || '../out/backend/superOwnership');
const id = 'codex:inventory-session';

if (process.argv[2] === 'contend') {
  const store = new SuperOwnership(process.argv[3], (_id, previous) => !previous);
  process.stdout.write(JSON.stringify(store.acquire('inventory', id, process.argv[4]) || null));
} else {
  function fixture(t) {
    const base = path.resolve(__dirname, '../tmp');
    fs.mkdirSync(base, { recursive: true });
    const dir = fs.mkdtempSync(path.join(base, 'ownership-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'graph.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE graph_super_registration (company TEXT PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)');
    db.prepare('INSERT INTO graph_super_registration VALUES (?, ?)').run('inventory', id);
    db.close();
    return file;
  }

  test('unknown and legacy state fail closed, including missing or failing verifier', t => {
    const file = fixture(t);
    assert.equal(new SuperOwnership(file).acquire('inventory', id, 'first'), undefined);
    assert.equal(new SuperOwnership(file, () => false).acquire('inventory', id, 'first'), undefined);
    assert.equal(new SuperOwnership(file, () => { throw Error('unavailable'); }).acquire('inventory', id, 'first'), undefined);
    assert.equal(new SuperOwnership(file, () => true).acquire('other', id, 'first'), undefined);
  });

  test('takeover and release require verified quiescence for the exact generation', t => {
    const file = fixture(t);
    let quiet;
    const store = new SuperOwnership(file, (_id, previous) => previous ? quiet === previous.generation : true);
    const first = store.acquire('inventory', id, 'first');
    assert.ok(first);
    assert.equal(store.acquire('inventory', id, 'second'), undefined);
    assert.equal(store.release(first), false);
    quiet = first.generation;
    const second = store.acquire('inventory', id, 'first');
    assert.ok(second);
    assert.notEqual(second.generation, first.generation);
    assert.equal(store.release(second), false);
    quiet = second.generation;
    assert.equal(store.release(first), false);
    assert.equal(store.release(second), true);
    quiet = undefined;
    assert.equal(store.acquire('inventory', id, 'third'), undefined);
    quiet = second.generation;
    assert.ok(store.acquire('inventory', id, 'third'));
  });

  test('registration replacement cannot erase ownership or authorize the old session', t => {
    const file = fixture(t);
    let quiet;
    const store = new SuperOwnership(file, (_id, previous) => !previous || quiet === previous.generation);
    const first = store.acquire('inventory', id, 'first');
    const db = new DatabaseSync(file);
    db.prepare('UPDATE graph_super_registration SET sessionId=? WHERE company=?').run('codex:replacement-session', 'inventory');
    assert.equal(store.acquire('inventory', id, 'second'), undefined);
    db.prepare('UPDATE graph_super_registration SET sessionId=? WHERE company=?').run(id, 'inventory');
    db.close();
    assert.equal(store.acquire('inventory', id, 'second'), undefined);
    quiet = first.generation;
    assert.ok(store.acquire('inventory', id, 'second'));
  });

  test('independent processes cannot both acquire the same registered session', async t => {
    const file = fixture(t);
    new SuperOwnership(file);
    const run = name => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [__filename, 'contend', file, name], { env: process.env });
      let output = '', error = '';
      child.stdout.on('data', data => output += data);
      child.stderr.on('data', data => error += data);
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(Error(error)));
    });
    const results = await Promise.all([run('first'), run('second')]);
    assert.equal(results.filter(Boolean).length, 1);
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS n FROM super_session_ownership WHERE active=1').get().n, 1);
    db.close();
  });
}
