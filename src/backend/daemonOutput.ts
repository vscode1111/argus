// Detached launchers may disappear before the daemon. Output transport errors
// must never feed the uncaught exception reporter.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
