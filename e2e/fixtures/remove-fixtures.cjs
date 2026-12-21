const fs = require('node:fs');

async function removeFixtures(paths, earlierErrors = []) {
  const errors = [...earlierErrors];
  for (const target of paths) {
    try {
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Test or fixture cleanup failed');
}

module.exports = { removeFixtures };
