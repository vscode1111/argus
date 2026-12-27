const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

test('SP-F2 provider trust comes only from a fully qualified owner entry', () => {
  const config = process.env.ARGUS_CONFIG;
  assert.ok(config && path.resolve(config).startsWith(path.resolve(__dirname, '..', 'tmp') + path.sep));
  const { recordTrustedProviderLaunch, providerEndProven } = require('../out/backend/supervisorEvidence');
  const { resolveCodexBinary } = require('../out/backend/providers/executable');
  const proof = { provesProcessEnd: () => true };
  const binary = process.execPath;
  const cases = [
    ['no setting, resolver choice', undefined, resolveCodexBinary(), false],
    ['no setting, absolute binary', undefined, binary, false],
    ['listed binary', [binary], binary, true],
    ['listed drive-root-relative spelling', [binary.slice(2)], binary.slice(2), false],
    ['listed relative spelling', [path.join('.', path.basename(binary))], path.join('.', path.basename(binary)), false],
    ['different spelling of a listed binary', [binary], binary.toUpperCase(), false],
  ];
  let stamp = Date.now() / 1000 - cases.length * 10;
  for (const [label, list, executable, expected] of cases) {
    fs.writeFileSync(config, JSON.stringify(list ? { trustedProviderBinaries: list } : {}));
    fs.utimesSync(config, stamp, stamp);
    stamp += 10;
    const child = new EventEmitter();
    recordTrustedProviderLaunch(child, executable);
    assert.equal(providerEndProven(child, proof), expected, label);
  }
});
