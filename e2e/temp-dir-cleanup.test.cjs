// Every test file that creates a folder in the OS temp dir must also remove it. Leftover test
// folders are not harmless on Windows: the User Profile Service walks the user Temp on every
// logon, and about 105,000 leftover files there made each logon take 140-170 s (2026-12).
// This is a static guard: a file that calls mkdtemp under os.tmpdir() must contain a removal
// call. It is deliberately coarse; it catches the common case of no cleanup at all.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const E2E = __dirname;
const MAKES_TEMP_DIR = /mkdtemp(?:Sync)?\(\s*(?:path\.)?join\(\s*(?:os\.)?tmpdir\(\)/;
const REMOVES = /\b(?:rmSync|rmdirSync|rm|rmdir)\(/;

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:cjs|js|ts)$/.test(entry.name) ? [full] : [];
  });
}

function offenders(files) {
  return files
    .filter(file => {
      const text = fs.readFileSync(file, 'utf8');
      return MAKES_TEMP_DIR.test(text) && !REMOVES.test(text);
    })
    .map(file => path.relative(E2E, file).replace(/\\/g, '/'));
}

test('every e2e file that creates a temp dir also removes it', () => {
  assert.deepEqual(offenders(sourceFiles(E2E)), []);
});

test('the guard flags a file that creates a temp dir without removing it', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'temp-guard-'));
  try {
    const leaky = path.join(dir, 'leaky.test.cjs');
    fs.writeFileSync(leaky, "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\n");
    const clean = path.join(dir, 'clean.test.cjs');
    fs.writeFileSync(clean, "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\nfs.rmSync(d, { recursive: true });\n");
    assert.deepEqual(offenders([leaky, clean]).map(file => path.basename(file)), ['leaky.test.cjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
