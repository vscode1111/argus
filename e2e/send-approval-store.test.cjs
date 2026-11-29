const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SendApprovalStore } = require('../out/backend/sendApprovalStore');

const legacySchema = `
  CREATE TABLE send_approvals (
    id TEXT PRIMARY KEY, preview TEXT, digest TEXT NOT NULL, receipt TEXT UNIQUE,
    deadline INTEGER NOT NULL, decision TEXT, issued_at INTEGER, grant_json TEXT
  );
  CREATE INDEX send_approval_pending ON send_approvals(deadline) WHERE decision IS NULL;
  CREATE INDEX send_approval_receipt_expiry ON send_approvals(issued_at)
    WHERE decision IN ('send', 'reject') AND receipt IS NOT NULL;
`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'argus-approval-schema-'));
  let db;
  t.after(() => {
    try { db?.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const file = join(root, 'approvals.sqlite');
  const open = () => new SendApprovalStore(file, undefined, undefined, () => 0).close();
  db = new DatabaseSync(file);
  return { db, open };
}

test('legacy approval migration preserves pending, decided and expired records across reopens', t => {
  const { db, open } = fixture(t);
  db.exec(legacySchema);
  const insert = db.prepare('INSERT INTO send_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('pending', 'preview', 'pending-digest', 'pending-receipt', 100, null, null, null);
  insert.run('sent', null, 'sent-digest', 'sent-receipt', 100, 'send', 20, '{"grant":"fixture"}');
  insert.run('rejected', null, 'rejected-digest', 'rejected-receipt', 100, 'reject', 21, null);
  insert.run('expired', null, 'expired-digest', null, 100, 'expired', null, null);
  const expected = db.prepare('SELECT * FROM send_approvals ORDER BY id').all();
  for (let attempt = 0; attempt < 2; attempt++) {
    open();
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(db.prepare('SELECT * FROM send_approvals ORDER BY id').all(), expected);
  }
  assert.throws(() => db.exec("UPDATE send_approvals SET decision = 'invalid' WHERE id = 'pending'"), /CHECK constraint failed/);
  assert.deepEqual(db.prepare("SELECT name FROM pragma_index_list('send_approvals') WHERE partial = 1 ORDER BY name").all().map(row => row.name),
    ['send_approval_pending', 'send_approval_receipt_expiry']);
});

test('fresh approval files get version 1, and unsupported versions stay untouched', t => {
  const { db, open } = fixture(t);
  open();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.throws(() => db.exec("INSERT INTO send_approvals(id,digest,deadline,decision) VALUES ('test','digest',100,'invalid')"), /CHECK constraint failed/);
  db.exec('PRAGMA user_version = 2');
  assert.throws(open, /Unsupported send approvals schema version/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
});

test('migration rolls back the legacy table and version when a legacy decision violates the constraint', t => {
  const { db, open } = fixture(t);
  db.exec(legacySchema);
  db.exec("INSERT INTO send_approvals(id,digest,deadline,decision) VALUES ('test','digest',100,'invalid')");
  assert.throws(open, /CHECK constraint failed/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(db.prepare('SELECT decision FROM send_approvals').get().decision, 'invalid');
});
