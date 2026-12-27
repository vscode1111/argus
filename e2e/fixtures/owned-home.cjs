const fs = require('node:fs');
const path = require('node:path');

module.exports = function createOwnedHome(parent, prefix) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(parent), prefix));
  const original = fs.lstatSync(root, { bigint: true });
  function verify(candidate = root) {
    const current = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.isSymbolicLink() || !original.ino ||
        current.dev !== original.dev || current.ino !== original.ino ||
        fs.realpathSync.native(candidate) !== candidate) throw Error(`Fixture home identity changed: ${candidate}`);
  }
  async function remove() {
    verify();
    const quarantine = fs.mkdtempSync(path.join(path.dirname(root), '.fixture-cleanup-'));
    const moved = path.join(quarantine, 'home');
    try { fs.renameSync(root, moved); }
    catch (error) { fs.rmdirSync(quarantine); throw error; }
    verify(moved);
    // Node rm unlinks directory junctions and symlinks instead of traversing their targets.
    await fs.promises.rm(moved, { recursive: true, maxRetries: 5, retryDelay: 50 });
    fs.rmdirSync(quarantine);
  }
  return { root, verify, remove };
};
