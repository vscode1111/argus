// A home-relative path (`~/x`, `~\x`) clicked in a message is read from the home folder of
// the machine Argus runs on, not from `/x` (the drive root) with the tilde dropped.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// os.homedir() follows these per call, so a throwaway home keeps the real one untouched.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-tilde-'));
const prior = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
process.env.USERPROFILE = home; process.env.HOME = home;
const { expandHome, readFilePreview } = require('../out/backend/filePreview');

after(() => {
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

test('expandHome resolves only a leading tilde segment', () => {
  assert.equal(expandHome('~/.config/app.json'), path.join(home, '.config', 'app.json'));
  assert.equal(expandHome('~\\.config\\app.json'), path.join(home, '.config', 'app.json'));
  assert.equal(expandHome('~'), path.join(home));
  for (const untouched of ['~user/x.txt', 'notes/~/x.txt', '/srv/x.txt', 'C:\\x.txt', 'x~/y.txt']) {
    assert.equal(expandHome(untouched), untouched);
  }
});

test('a tilde path previews the file under home and answers with the expanded path', () => {
  fs.mkdirSync(path.join(home, '.inventory'));
  fs.writeFileSync(path.join(home, '.inventory', 'stock.txt'), 'twelve crates\n');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-tilde-ws-'));
  try {
    const result = readFilePreview('~/.inventory/stock.txt', workspace);
    assert.equal(result.path, path.join(home, '.inventory', 'stock.txt'));
    assert.match(result.content, /twelve crates/);
    // Absolute after expansion: the workspace containment guard for relative paths does not apply.
    assert.doesNotMatch(result.content, /outside workspace/);
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});
