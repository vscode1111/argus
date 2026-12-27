const cp = require('node:child_process'), fs = require('node:fs'), path = require('node:path'), { createHash } = require('node:crypto');
const spawn = cp.spawn, histories = new Map(), workspaces = new Map(), titles = new Map();
if (process.env.ARGUS_TEST_DIRECT_CLAUDE === '1') {
  const vpn = require('../../out/backend/providerVpn');
  const command = vpn.providerCommand;
  vpn.providerCommand = (provider, mode, binary, args, shell) => command(provider, mode, provider === 'claude' ? process.execPath : binary, args,
    provider === 'claude' ? false : shell);
}
const sessions = require('../../out/backend/sessions'), find = sessions.findWorkspaceForSession;
// Argus asks with claude:<uuid>; the fake CLI reports the bare UUID.
sessions.findWorkspaceForSession = id => workspaces.get(id) ?? workspaces.get(String(id).replace(/^claude:/, '')) ?? find(id);
cp.spawn = (binary, args, options) => {
  const supervised = binary === process.env.ARGUS_CODEX_SUPERVISOR || binary === process.env.ARGUS_CLAUDE_SUPERVISOR;
  const original = args;
  if (supervised) args = args.slice(1);
  if (args?.[0] !== 'app-server' && !args?.includes('--input-format')) return spawn(binary, original, options);
  const rpc = args[0] === 'app-server', resumed = args[args.indexOf('--resume') + 1];
  const forwarding = process.env.ARGUS_TEST_FORWARDING_PROVIDER;
  const launched = supervised ? original[0] : binary;
  if (rpc && [process.execPath, process.env.ARGUS_TEST_FORWARD_DISCOVERED].includes(launched) && forwarding && fs.existsSync(forwarding + '.ready')) {
    const script = path.join(__dirname, 'forwarding-provider.cjs');
    const pipe = process.env.ARGUS_TEST_FORWARD_PIPE;
    const args = [script, forwarding, ...(pipe ? [pipe, process.env.ARGUS_TEST_FORWARD_BARRIER] : [])];
    const child = supervised ? spawn(binary, [process.execPath, ...args], options)
      : spawn(binary, args, { ...options, shell: false });
    process.send?.({ type: 'forwardingLauncher', pid: child.pid, selected: launched });
    if (pipe) {
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (data, ...rest) => {
        const request = JSON.parse(String(data));
        if (request.method === 'turn/start' && request.params.input?.some(part => part.text?.includes(process.env.ARGUS_TEST_FORWARD_BARRIER))) {
          process.send?.({ type: 'forwardingTurn', pid: child.pid, thread: request.params.threadId });
        }
        return write(data, ...rest);
      };
    }
    return child;
  }
  const serverModule = path.resolve(__dirname, '../../out/backend/index.js');
  process.send?.({ type: 'fakeSpawn', serverModule, serverHash: createHash('sha256').update(fs.readFileSync(serverModule)).digest('hex'),
    moduleLoaded: !!require.cache[serverModule], daemonPort: options.env?.ARGUS_DAEMON_PORT, hasIdentity: typeof options.env?.ARGUS_AGENT_TOKEN === 'string' });
  const providerArgs = [path.join(__dirname, 'delivery-provider.cjs'), rpc ? 'rpc' : 'stream', !rpc && args.includes('--resume') ? resumed : ''];
  const pidFile = supervised ? path.join(options.env.ARGUS_TEST_RUNTIME_HOME, 'fixture-provider-' + require('node:crypto').randomUUID()) : undefined;
  const child = supervised
    ? spawn(binary, [process.execPath, ...providerArgs, pidFile], options)
    : spawn(process.execPath, providerArgs, { ...options, shell: false });
  let session, buffer = '', pending = [];
  function bind(id) {
    if (!session && process.env.ARGUS_TEST_CAPTURE_IDENTITY === '1') {
      process.send?.({ type: 'identity', id, agentToken: options.env.ARGUS_AGENT_TOKEN, scopeToken: options.env.ARGUS_AGENT_SCOPE_TOKEN });
    }
    session = id; workspaces.set(id, options.cwd); if (!histories.has(id)) histories.set(id, []);
    for (const text of pending) histories.get(id).push({ id: String(histories.get(id).length), role: 'user', content: text }); pending = [];
  }
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (data, ...rest) => {
    try {
      const message = JSON.parse(String(data));
      if (rpc && process.env.ARGUS_TEST_DETACHED_OWNER === '1') {
        if (message.method === 'turn/start') process.send?.({ type: 'nativeStart', pid: child.pid, pidFile,
          sessionId: `codex:${message.params.threadId}`, payload: message.params.input?.[0]?.text });
        if (message.method === 'turn/start' && process.env.ARGUS_MANAGED_APPROVALS === '1') {
          process.send?.({ type: 'approvalPolicy', approval: message.params.approvalPolicy, sandbox: message.params.sandboxPolicy.type });
        }
        if ([901, 902, 941, 942, 943].includes(message.id) && !message.method) {
          process.send?.({ type: 'nativeAnswer', id: message.id, rejected: !!message.error, decision: message.result?.decision });
        }
      }
      const text = rpc ? ['turn/start', 'turn/steer'].includes(message.method) ? message.params.input?.filter(c => c.type === 'text').map(c => c.text).join('') : undefined
        : message.type === 'user' ? message.message.content?.filter(c => c.type === 'text').map(c => c.text).join('') : undefined;
      if (!rpc && text !== undefined && process.env.ARGUS_HUB_INTERLOCK_DB) {
        process.send?.({ type: 'nativeClaudeStart', pid: child.pid, pidFile, sessionId: session ?? (resumed && `claude:${resumed}`), payload: text });
      }
      if (text?.includes('Managed worker approval pending.')) {
        process.send?.({ type: 'nativeApprovalWake', target: session ?? (!rpc && args.includes('--resume') ? 'claude:' + resumed : undefined), text });
      }
      if (text === 'Verify ordinary capacity recovery') process.send?.({ type: 'ordinaryCapacityWrite' });
      if (text === 'Test provider watchdog hold') process.send?.({ type: 'ordinaryWatchdogWrite', text });
      if (text !== undefined) { if (session) histories.get(session).push({ id: String(histories.get(session).length), role: 'user', content: text }); else pending.push(text); }
    } catch {}
    return write(data, ...rest);
  };
  child.stdout.on('data', data => {
    buffer += String(data); let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      try { const message = JSON.parse(line); if (message.type === 'system' && message.subtype === 'init') bind('claude:' + message.session_id);
        else if (message.result?.thread?.id) bind('codex:' + message.result.thread.id);
      } catch {}
    }
  });
  return child;
};
const registry = require('../../out/backend/providers/registry');
for (const provider of registry.providers()) {
  provider.load = async id => histories.get(id) ?? [];
  provider.loadPage = async id => ({ messages: histories.get(id) ?? [] });
  provider.withHistoryReader = async (id, _cwd, action) => action(async () => ({ messages: histories.get(id) ?? [] }));
  if (process.env.ARGUS_TEST_CAPTURE_IDENTITY === '1') {
    provider.rename = async (id, cwd, title) => {
      if (workspaces.get(id) !== cwd) throw Error('Synthetic session is unavailable');
      titles.set(id, title);
    };
  }
  provider.list = async cwd => [...histories].filter(([id]) => workspaces.get(id) === cwd && (id.startsWith('codex:') ? 'codex' : 'claude') === provider.descriptor.id)
    .map(([id]) => ({ id, title: titles.get(id) ?? 'Synthetic inventory', providerId: provider.descriptor.id, updatedAt: 1 }));
  // The agent graph resolves node titles through listTitles, not list; without this the
  // real transcript reader finds nothing for these fake sessions and the graph falls back
  // to stored node titles, so the synthetic native title would never be exercised.
  const listTitles = provider.listTitles;
  provider.listTitles = async (cwd, ids) => {
    if (provider.descriptor.id === 'codex' && fs.existsSync(path.join(cwd, 'detached-production-codex-titles'))) {
      const titles = await listTitles(cwd, ids);
      process.send?.({ type: 'productionCatalogTitles', titles });
      return titles;
    }
    return (await provider.list(cwd)).filter(s => ids.includes(s.id)).map(({ id, title }) => ({ id, title }));
  };
}
