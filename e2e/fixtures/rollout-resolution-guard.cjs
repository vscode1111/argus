// Prevent a private staged package from resolving missing dependencies in the checkout.
const Module = require('node:module'), path = require('node:path');
const original = Module._resolveFilename;
const allowed = path.resolve(process.env.REHEARSAL_PACKAGE_ROOT, 'node_modules').toLowerCase() + path.sep;
Module._resolveFilename = function (...args) {
  const resolved = original.apply(this, args);
  if (typeof resolved === 'string' && path.isAbsolute(resolved)) {
    const normalized = path.resolve(resolved).toLowerCase();
    if (normalized.includes(path.sep + 'node_modules' + path.sep) && !normalized.startsWith(allowed))
      throw Error('dependency_outside_staged_package');
  }
  return resolved;
};
