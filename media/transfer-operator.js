'use strict';

const el = id => document.getElementById(id);
let token, credentialId, snapshot, ticket;
let extensionTicket, extensionSelection = 0;
let relayTicket, relaySelection = 0;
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
  setReviewGoals(params);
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
  el('reviewExtension').hidden = result.reviewCycleExtension !== 1;
  el('relayControls').hidden = result.ownerRelay !== 1;
  el('reviewOperation').value = crypto.randomUUID();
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

function clearReviewPreview() {
  extensionSelection++;
  extensionTicket = undefined;
  el('reviewExtensionPreview').hidden = true;
}

function reviewScope() {
  const selected = el('reviewGoal').value;
  if (selected !== '') return snapshot?.scopes[Number(selected)];
}

function setReviewDeliverables() {
  el('reviewDeliverable').replaceChildren();
  for (const cycle of reviewScope()?.data?.reviewCycles ?? []) if (cycle.count > 0) {
    el('reviewDeliverable').add(new Option(cycle.deliverable, cycle.deliverable));
  }
  clearReviewPreview();
}

function setReviewGoals(params) {
  const goals = el('reviewGoal');
  goals.replaceChildren();
  snapshot.scopes.forEach((scope, index) => {
    if (scope.data?.reviewSlots !== 2) return;
    const option = new Option(scope.company + ' / ' + scope.goal, String(index));
    goals.add(option);
    if (scope.company === params.get('company') && scope.goal === params.get('goal')) option.selected = true;
  });
  setReviewDeliverables();
}

el('reviewGoal').addEventListener('change', setReviewDeliverables);
el('reviewExtension').addEventListener('input', clearReviewPreview);
el('newReviewOperation').addEventListener('click', () => {
  el('reviewOperation').value = crypto.randomUUID();
  clearReviewPreview();
});
el('reviewExtension').addEventListener('submit', run(async () => {
  clearReviewPreview();
  const generation = extensionSelection, scope = reviewScope();
  if (!scope || !el('reviewDeliverable').value) throw Error('Select an expanded goal and a recorded deliverable.');
  const result = await request('prepare-review-extension', {
    storeId: snapshot.storeId, scopeRevision: scope.revision, company: scope.company, goal: scope.goal,
    deliverable: el('reviewDeliverable').value, increment: el('reviewIncrement').valueAsNumber,
    reason: el('reviewReason').value, operationId: el('reviewOperation').value.trim()
  });
  if (generation !== extensionSelection) return;
  extensionTicket = result;
  const { grant, count, maximum, newMaximum, replay } = result.preview;
  el('reviewExtensionSummary').textContent = [
    grant.company + ' / ' + grant.goal + ' / ' + grant.deliverable,
    'Reason — ' + grant.reason,
    'Operation — ' + grant.operationId,
    replay ? 'Recover the recorded approval. Current count ' + count + ' of ' + maximum + '.'
      : 'Used cycles ' + count + '. Increase the limit from ' + maximum + ' to ' + newMaximum + '.'
  ].join('\n');
  el('reviewExtensionPreview').hidden = false;
  status('Review the exact extension before confirming. The preview expires in 30 seconds.');
}));
el('reviewExtensionConfirm').addEventListener('click', run(async () => {
  if (!extensionTicket) throw Error('Prepare a fresh extension preview.');
  const frozen = extensionTicket;
  clearReviewPreview();
  const generation = extensionSelection;
  const proof = await assertion(frozen.challenge);
  if (generation !== extensionSelection) return;
  try {
    const result = await request('confirm-review-extension', { handle: frozen.handle, assertion: proof });
    el('reviewExtensionReceipt').textContent = JSON.stringify(result, null, 2);
    status(result.replayed ? 'Existing extension receipt recovered.' : 'Review-cycle extension approved.');
  } catch (error) {
    if (error instanceof TransferRequestError && error.code !== 'invalid_request') throw error;
    const { operationId } = frozen.preview.grant;
    status('Confirmation outcome is unknown for ' + operationId +
      '. Refresh goals, preview this operation ID with the original details, and confirm with the passkey to recover its receipt.');
  }
}));

function clearRelayPreview() {
  relayTicket = undefined;
  relaySelection++;
  el('relayPreview').hidden = true;
  el('relayText').textContent = '';
}

async function refreshRelays() {
  clearRelayPreview();
  const generation = relaySelection, requests = await request('list-relays', {});
  if (generation !== relaySelection) return;
  const choices = el('relayRequest');
  choices.replaceChildren();
  for (const relay of requests) {
    const choice = new Option(relay.sender + ' → ' + relay.target + ' · ' + relay.id, relay.id);
    if (relay.offlineScope) choice.dataset.offlineScope = JSON.stringify(relay.offlineScope);
    choices.add(choice);
  }
  status(requests.length ? 'Select a relay request to review.' : 'No pending relay requests.');
}

async function previewRelay(action) {
  clearRelayPreview();
  const choices = el('relayRequest'), id = choices.value, generation = relaySelection;
  if (!id) throw Error('Select a relay request.');
  const offline = choices.selectedOptions[0]?.dataset.offlineScope;
  const ticket = await request('prepare-relay', { id, action,
    ...(action === 'approve' && offline ? { offlineResume: JSON.parse(offline) } : {}) });
  if (generation !== relaySelection) return;
  relayTicket = ticket;
  const { sender, target, workspace, expiresAt, digest, offlineScope } = ticket.preview;
  el('relaySummary').textContent = [
    action === 'approve' ? 'Deliver one read-only turn' : 'Reject this request',
    'Sender — ' + sender, 'Target — ' + target, 'Workspace — ' + workspace,
    ...(offlineScope ? [action === 'approve' ? 'Resume this offline Codex conversation once' : 'Offline Codex conversation',
      'Company — ' + offlineScope.company, 'Goal — ' + offlineScope.goal] : []),
    'Request — ' + id, 'Text digest — ' + digest, 'Expires — ' + new Date(expiresAt).toLocaleTimeString()
  ].join('\n');
  el('relayText').textContent = ticket.preview.text;
  el('relayPreview').hidden = false;
}

el('relayRefresh').addEventListener('click', run(refreshRelays));
el('relayRequest').addEventListener('change', clearRelayPreview);
el('relayPreviewApprove').addEventListener('click', run(() => previewRelay('approve')));
el('relayPreviewReject').addEventListener('click', run(() => previewRelay('reject')));
el('relayConfirm').addEventListener('click', run(async () => {
  const frozen = relayTicket;
  if (!frozen) throw Error('Prepare a fresh relay preview.');
  clearRelayPreview();
  const generation = relaySelection;
  const proof = await assertion(frozen.challenge);
  if (generation !== relaySelection) return;
  try {
    const result = await request('confirm-relay', { handle: frozen.handle, assertion: proof });
    status('Relay ' + result.disposition + ' for ' + result.id +
      (result.disposition === 'outcome-unknown' ? '. Inspect the target before taking further action.' : '.'));
  } catch (error) {
    if (error instanceof TransferRequestError && error.code !== 'invalid_request') throw error;
    status('Relay outcome is unknown for ' + frozen.preview.id + '. Inspect the target before taking further action.');
  }
}));
