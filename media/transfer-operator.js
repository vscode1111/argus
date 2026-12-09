'use strict';

const el = id => document.getElementById(id);
let token, credentialId, snapshot, ticket;
const status = text => {
  el('status').textContent = text;
};
const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const encode = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const transferErrors = {
  graph_transfer_worker_unknown: 'Open the worker conversation in Argus, then prepare a new preview.',
  graph_transfer_worker_busy: 'The worker still has pending activity. Prepare a new preview when it is idle.',
  graph_transfer_revision_conflict: 'The graph changed. Refresh the goals and prepare a new preview.',
  graph_transfer_scope_conflict: 'The goal changed. Refresh the goals and prepare a new preview.',
  target_proof_changed: 'The destination evidence changed. Prepare a new preview.'
};
class TransferRequestError extends Error {
  constructor(code) {
    super(transferErrors[code] || code);
    this.code = code;
  }
}

async function request(route, data) {
  const response = await fetch('/operator/transfer/' + route, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(token && {
        Authorization: 'Bearer ' + token
      })
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(10000)
  });
  const value = await response.json();
  if (!response.ok) throw new TransferRequestError(value.error || 'Request failed');
  return value;
}
async function assertion(challenge) {
  if (!window.isSecureContext || !window.PublicKeyCredential || !navigator.credentials) {
    throw Error('A secure top-level page and passkey are required');
  }
  const result = await navigator.credentials.get({
    publicKey: {
      challenge: decode(challenge),
      rpId: location.hostname,
      timeout: 30000,
      allowCredentials: [{
        type: 'public-key',
        id: decode(credentialId)
      }],
      userVerification: 'required'
    }
  });
  if (!(result instanceof PublicKeyCredential) || !(result.response instanceof AuthenticatorAssertionResponse)) {
    throw Error('Passkey confirmation is required');
  }
  return {
    id: result.id,
    clientDataJSON: encode(result.response.clientDataJSON),
    authenticatorData: encode(result.response.authenticatorData),
    signature: encode(result.response.signature)
  };
}
function selectedScope() {
  return snapshot.scopes[Number(el('scope').value)];
}
function setWorkers() {
  const scope = selectedScope();
  el('worker').replaceChildren();
  for (const [key, worker] of Object.entries(scope?.data?.workers || {})) if (worker.sessionId) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = `${key} (${worker.role}): ${worker.sessionId}`;
    el('worker').append(option);
  }
  ticket = undefined;
  el('previewSection').hidden = true;
}
async function refresh() {
  snapshot = await request('snapshot', {});
  el('scope').replaceChildren();
  snapshot.scopes.forEach((scope, index) => {
    if (!scope.data?.orchestratorConfiguration?.sessionId) return;
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `${scope.company} / ${scope.goal}`;
    el('scope').append(option);
  });
  const params = new URLSearchParams(location.search);
  const match = snapshot.scopes.findIndex(scope =>
    scope.company === params.get('company') && scope.goal === params.get('goal'));
  if (match >= 0 && [...el('scope').options].some(option => option.value === String(match))) {
    el('scope').value = String(match);
  }
  setWorkers();
  status('Select an exact worker and destination.');
}
function run(action) {
  return async event => {
    event?.preventDefault();
    try {
      await action();
    } catch (error) {
      status(error.message || 'Request failed');
    }
  };
}
el('login').addEventListener('submit', run(async () => {
  if (location.protocol !== 'https:' || !window.isSecureContext) throw Error('HTTPS is required');
  const data = new FormData(el('login')),
    result = await request('login', {
      user: data.get('user'),
      password: data.get('password')
    });
  token = result.token;
  credentialId = result.credentialId;
  el('login').reset();
  el('login').hidden = true;
  el('controls').hidden = false;
  await refresh();
}));
el('refresh').addEventListener('click', run(refresh));
el('scope').addEventListener('change', setWorkers);
el('worker').addEventListener('change', () => {
  ticket = undefined;
  el('previewSection').hidden = true;
});
el('prepare').addEventListener('click', run(async () => {
  const scope = selectedScope(),
    source = snapshot.nodes.find(node => node.id === scope?.data?.orchestratorConfiguration?.sessionId);
  const target = {
    id: el('destination').value.trim(),
    providerId: el('provider').value,
    workspace: el('workspace').value.trim()
  };
  if (!scope || !source || !el('worker').value || !target.id || !target.workspace) {
    throw Error('Select a goal, worker, and exact destination.');
  }
  const operationId = crypto.randomUUID(),
    input = {
      company: scope.company,
      goal: scope.goal,
      source: {
        id: source.id,
        providerId: source.providerId,
        workspace: source.workspace
      },
      target,
      selection: {
        key: el('worker').value
      },
      storeId: snapshot.storeId,
      storeRevision: snapshot.storeRevision,
      scopeRevision: scope.revision
    };
  ticket = await request('prepare', {
    input,
    operationId
  });
  el('operation').value = operationId;
  const p = ticket.preview;
  el('reviewSource').textContent = `${p.source.id} (${p.source.providerId}, ${p.source.workspace})`;
  el('reviewDestination').textContent = `${p.target.id} (${p.target.providerId}, ${p.target.workspace})`;
  el('reviewWorker').textContent =
    `${p.workers[0].key}: ${p.workers[0].binding.sessionId} (${p.workers[0].binding.role})`;
  el('reviewReports').textContent = p.workers[0].supervisorsAfter.join(', ');
  el('reviewOwner').textContent = p.primaryOwnerAfter;
  el('preview').textContent = JSON.stringify(p, null, 2);
  el('previewSection').hidden = false;
  status('Review the server preview before confirming.');
}));
el('confirm').addEventListener('click', run(async () => {
  if (!ticket) throw Error('Prepare a fresh preview first.');
  const frozen = ticket;
  ticket = undefined;
  el('previewSection').hidden = true;
  const proof = await assertion(frozen.challenge);
  try {
    const result = await request('confirm', {
      handle: frozen.handle,
      assertion: proof
    });
    el('receipt').textContent = JSON.stringify(result, null, 2);
    status('Transfer confirmed. Keep the operation ID for receipt recovery.');
  } catch (error) {
    if (error instanceof TransferRequestError && error.code !== 'transfer_capability_outcome_unknown') {
      status(error.message);
    } else {
      status('Confirmation outcome is unknown. Use the saved operation ID below to look up the receipt.');
    }
  }
}));
el('lookup').addEventListener('click', run(async () => {
  const operationId = el('operation').value.trim();
  if (!operationId) throw Error('Enter an operation ID.');
  const challenge = await request('prepare-lookup', {
    operationId
  });
  const proof = await assertion(challenge.challenge);
  const result = await request('lookup', {
    handle: challenge.handle,
    assertion: proof,
    storeId: challenge.storeId,
    operationId
  });
  el('receipt').textContent = JSON.stringify(result, null, 2);
  status('Receipt lookup completed.');
}));
for (const id of ['destination', 'provider', 'workspace']) el(id).addEventListener('input', () => {
  ticket = undefined;
  el('previewSection').hidden = true;
});
