const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('VSIX ships owner tools and excludes development artifacts', {
  skip: process.platform !== 'win32' || !process.env.ARGUS_TEST_VSCE,
}, () => {
  const source = path.resolve(process.env.ARGUS_TEST_PACKAGE_ROOT || path.join(__dirname, '..'));
  const root = mkdtempSync(path.join(tmpdir(), 'argus-vsix-fixture-'));
  const required = [
    'vault-install/install-owner-vault.ps1', 'vault-install/manifest.json',
    'scripts/hub-pilot.js', 'scripts/restart-daemon-detached.js', 'out/backend/hubVaultProbe.js',
  ];
  const forbidden = [
    'e2e/private.sqlite-wal', 'tmp/artifact.json', 'dist/files.json', 'other.vsix',
    '.dev-nonce', 'AGENTS.md', 'CLAUDE.md', 'nested/.temp/file.txt', '!notes/file.md', 'private.sqlite', 'media/private.sqlite-shm',
  ];
  try {
    const pkg = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8'));
    delete pkg.scripts['vscode:prepublish'];
    for (const file of [...required, pkg.main, '.vscodeignore', 'README.md', pkg.icon].filter(Boolean)) {
      const dest = path.join(root, file);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.join(source, file), dest);
    }
    writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
    for (const file of forbidden) {
      const dest = path.join(root, file);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, 'disposable packaging canary');
    }
    const packageResult = spawnSync(process.execPath, [process.env.ARGUS_TEST_VSCE, 'package',
      '--no-dependencies', '--allow-missing-repository', '--out', 'fixture.vsix'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.equal(packageResult.status, 0, packageResult.stderr || packageResult.stdout);
    assert.ok(existsSync(path.join(root, 'fixture.vsix')));
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const inspect = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      "$zip=[IO.Compression.ZipFile]::OpenRead((Join-Path (Get-Location).Path 'fixture.vsix')); " +
      'try { $zip.Entries.FullName } finally { $zip.Dispose() }'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    assert.equal(inspect.status, 0, inspect.stderr);
    const entries = new Set(inspect.stdout.trim().split(/\r?\n/));
    for (const file of required) assert.ok(entries.has('extension/' + file), 'Missing shipped file: ' + file);
    for (const file of forbidden) assert.ok(!entries.has('extension/' + file), 'Shipped development artifact: ' + file);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
