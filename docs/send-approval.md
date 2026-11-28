# Argus send approvals

The approval-only Argus host serves a React approval page and issues grants. It has no conversation socket, provider launcher, file preview, or delivery endpoint. The main Argus daemon and its browser and VS Code clients do not acquire approval authority. The approval page uses a read-only watch and a separate, ready-only host control lane with an exact target.

## Service identity and startup

Build the checkout with these commands.

```text
yarn compile
yarn vite build --config webview/vite.approval.config.ts
```

Deploy the compiled service and approval assets into a directory writable only by a trusted installer. Run `node out/backend/sendApprovalMain.js <absolute-config-path>` under the protected approval service identity. Provision a private data directory before startup. Restrict access to the executable, assets, configuration, database and its side files, operator verifier, service process, and vault to trusted principals. On Windows, enforce this with ACLs. Use a separate trusted host when a worker can administer the worker host. Use the approval page from a trusted operator device.

The protected configuration is JSON with these fields.

| Field | Meaning |
|---|---|
| `origin` | Exact HTTPS origin of the approval page. Use a DNS name or localhost, include a non-default port, and omit the trailing slash |
| `host` | Listen address. Defaults to IPv4 loopback |
| `port` | Listen port matching the origin |
| `database` | Absolute path to the protected SQLite database |
| `operatorAuthFile` | Absolute path to a dedicated Argus password verifier JSON file |
| `submitTokenHash` | Lowercase hex SHA-256 of the UTF-8 submission token |
| `signingKeyCommand` | An absolute executable `file` and optional string array `args`. The executable retrieves the key from the protected vault and returns the 32-byte HMAC key as 64 lowercase hex characters on stdout |
| `tls` | Required absolute `certificate` path and `keyCommand` in the same executable/arguments form. The latter returns the PEM TLS key from protected storage |
| `hubPreviewPublicKeyFile` | Absolute path to the protected Hub inspector's Ed25519 public key in PEM SPKI format |
| `operatorCredential` | An `id` encoded as unpadded base64url, an absolute `publicKeyFile` path to a WebAuthn ES256 public key in PEM SPKI format, and the operator's `enrollmentSignature` encoded as unpadded base64url |
| `hostWorkerControlOrigin` | Exact HTTPS origin of the trusted Argus daemon with host worker-control enabled |
| `hostWorkerControlCaFile` | Optional absolute PEM CA bundle path used by the approval service to verify the daemon's HTTPS server certificate. Omit to use the Node trust store |

The operator verifier uses the existing Argus auth record format. Set a dedicated nonempty `user`, a `salt` of 16 random bytes encoded as lowercase hex, and a `hash` of `scryptSync(password, salt, 64)` encoded as lowercase hex, using the salt as the hex string. Set `updatedAt` to the creation time in Unix milliseconds. Create the verifier within the protected environment and keep the operator password on the operator's side. Restart the approval service to revoke all operator sessions after a credential change.

Give the hub a separate 32-byte random lowercase hex submission token. The worker can hold this token and remain a submitter. It grants no operator access. The HMAC key is provisioned only for the protected approval service and is loaded into that service's memory. The vault loader is a trusted executable, and its output is never logged or forwarded. Keep raw credentials out of the configuration and command arguments.

Install the approval certificate's trust chain on the operator's devices before opening the configured HTTPS origin, including on loopback. Use the exact configured hostname and complete TLS validation before entering the password. Plain HTTP exists only in explicitly opted-in, in-memory loopback tests. The standalone entry point always requires TLS. The approval host issues 15-minute operator session tokens, which the page holds in memory and loses on reload.

### Host worker-control authority

Have the trusted host administrator provision a TLS client-authentication leaf certificate for the human operator. Install its private key in the trusted operator device's certificate store, preferably with a device-backed non-exportable key. Configure that device to present the same certificate to the Argus daemon's HTTPS endpoint and the approval origin. Keep the private key outside worker-readable files, environment variables and browser profiles.

Set `ARGUS_HOST_WORKER_CERT_FILE` to an absolute path to that certificate's public PEM in both protected service environments. Enable the daemon's HTTPS listener. The daemon pins the exact client certificate on the existing dashboard target socket and requires it for human stop and approval responses. Worker-scoped control tokens retain their graph authorization and cannot establish this authority. Use the operator browser over HTTPS for privileged controls. A local HTTP socket or TLS-terminating proxy cannot convey the client proof.

Enroll an operator authenticator in a trusted WebAuthn registration ceremony for the exact approval hostname. The host worker-control certificate holder signs the UTF-8 bytes of this JSON array with the certificate's private key using SHA-256. Use the exact configured HTTPS origin, credential ID and unpadded base64url P-256 SPKI DER bytes.

```js
JSON.stringify(['argus/host-worker-enrollment/v1', approvalOrigin, credentialId, publicKeySpkiBase64url])
```

Record the resulting credential ID, P-256 SPKI public key and detached signature in the protected configuration. Bring up the daemon before the signer. At startup, sign-in, prepare and decision, the signer verifies that the configured daemon is serving the same active certificate fingerprint over authenticated HTTPS. The signer checks enrollment at startup and requires the pinned client certificate for operator requests. The daemon publishes only the public certificate fingerprint. The signer keeps its HMAC key isolated and the worker sockets have no approval route. To rotate authority, stop both services, update their certificate pins and re-sign the enrollment before restarting.

## Hub API

All POSTs use `Content-Type: application/json`. The configured origin's host is required. Tokens go in `Authorization: Bearer <token>`.

| Method and path | Credential and behavior |
|---|---|
| POST `/send-approval/requests` | Submission token. Body is `{ request, evidence }`. Returns HTTP 201 and `{ receipt }`. Invalid evidence or a mismatched preview returns 400, duplicate IDs return 409, and a full pending queue returns 429 |
| POST `/send-approval/result` | Receipt as bearer, with an empty JSON object. Returns `{ status: "pending" }`, `{ status: "rejected" }`, `{ status: "unavailable" }`, or `{ status: "approved", kind: "sendApproval", grant }` |

Run the Hub's `node dist/src/send-approval-main.js <absolute-config-path> <draft-file>` under a protected inspection identity. Its configuration has `ledgerFile`, `routes` and `previewKeyCommand`. Route records bind the exact company and channel to a resolved provider account and resource and an Access API alias. The key command retrieves the Ed25519 private key from the inspector's vault as PEM. Protect this configuration, the executable, its dependencies and vault. The inspector performs fresh provider reads before loading the key and emits the signed bundle for submission.

Relay the Hub's bundle unchanged. `evidence.original` contains the exact JSON string the Hub hashed before adding `previewHash`. The lowercase hex Ed25519 signature in `evidence.signature` covers the UTF-8 bytes of `JSON.stringify(['workday-hub/send-preview/v1', original, alias])`. Argus verifies the signature, hashes the original, then derives the displayed text, route, referenced heads, ordered claim results and every inspection issue. It admits the submitted envelope only when every field matches the derived envelope. Company and alias casing are preserved. Any unsupported result disables Send and causes the service to refuse it. Older queued previews without authenticated evidence need a fresh preview and request ID.

The operator page uses `POST /send-approval/login`, `GET /send-approval/watch`, and `POST /send-approval/control/prepare` followed by `POST /send-approval/control/decide`. The control calls require the operator token and the exact configured browser origin. A 60-second, one-time WebAuthn challenge binds the session ticket, approval origin, request ID, original digest, displayed envelope hash, and decision. The service validates the enrolled credential, relying party, origin, signature, user presence and verification before it checks the immutable preview again and records the decision. The page refreshes after an uncertain response.

The protected writer can represent standalone code-host comments. The Hub refuses GitHub inline review replies and GitLab discussion replies before provider inspection. If submitted with valid Hub evidence, Argus returns HTTP 422 and `unsupported-code-host-reply` with the specific reason. Neither form enters the review queue. The card displays full repository, base and head identifiers and escapes non-ASCII and invisible characters in revision identifiers and check labels.

Login throttling uses the direct socket peer, grouping IPv6 privacy addresses by /64. Each peer has one active verification slot and a 30-second lockout after five failed attempts. The service runs at most two password verifications at a time. Devices behind a shared proxy or source address share a peer bucket.

### Native browser acceptance check

On an isolated operator device, load only fixture previews and keep provider delivery disabled. Install the fixture CA for the approval origin and the pinned client certificate with its private key in the device's native certificate store. Enroll an authenticator for that exact origin. Open the approval origin directly in the target browser, with no TLS-intercepting proxy or Playwright client-certificate injection.

1. Select the pinned client certificate if prompted. Confirm watch returns 401 before sign-in and 200 after sign-in. Complete Send and Reject on separate fixture previews. Confirm a single grant receipt for Send and only a rejection status for Reject.
2. Repeat with a clean browser session using a fixture build that sets the approval helper's Fetch credentials mode to `omit`. On a conforming browser, approval Fetch requests fail the client certificate check, even if the initial document navigation authenticated. Record the watch status and the TLS peer seen by the listener. The automated browser test separately asserts the effective Fetch mode for every approval endpoint.
3. Restore the normal build. Repeat without the pinned client certificate and check that operator admission returns 403. Use the intended desktop and phone browser before enabling delivery.

Requests expire after 10 minutes. SQLite persists all request IDs and terminal decisions across restarts. Send commits one grant and the submitter can retrieve it once, within its 120-second lifetime. The service burns the receipt before returning the grant. If that response is lost, use a new preview and request ID for a new decision. Protect receipts and grants as credentials.

## Exact grant format for Access API

The grant contains exactly `requestId`, `company`, `channel`, `destination`, `replyTo`, `textHash`, `referencedHeads`, `previewDigest`, `issuedAt`, `expiresAt`, and `signature`. The digest and text hash are 64 lowercase hex characters. `issuedAt` and `expiresAt` are canonical UTC ISO 8601 with milliseconds. `expiresAt` equals `issuedAt` plus 120 seconds, and is exclusive.

`signature` is lowercase hex HMAC-SHA-256 over the UTF-8 bytes of JavaScript `JSON.stringify` on this array. Retain the array ordering, both nested sequences, and all explicit nulls. The ordered checks are additional signing input taken from the submitted envelope. They travel alongside the grant as consumer input, outside the grant object.

```js
[
  'access-api/write/v2',
  requestId,
  company,
  channel,
  [destination.account, destination.resource, destination.alias, destination.thread],
  replyTo,
  textHash,
  referencedHeads.map(({ pr, headSha, base }) => [[pr.channel, pr.repo, pr.number], headSha, base]),
  previewDigest,
  issuedAt,
  expiresAt,
  checks.map(({ claim, result, observedAt }) => [claim, result, observedAt]),
]
```

Access API's validation-only `parseWriteRequestV2` accepts `{ grant, checks, evidence, text }`. It independently verifies the Hub evidence, compares every bound field and ordered check, checks the resolved route and validity window, and calls the protected HMAC verifier supplied by its trusted caller. The existing dispatch path is unchanged. Before connecting v2 to a provider, wire the protected verifier and live route and revision rechecks into writer admission. Atomically reserve the canonical request ID in the writer's durable ledger before any provider attempt. The receipt prevents a second grant retrieval. The writer's reservation prevents a second use of a grant already returned.

For the offline producer-to-writer contract test, build both sibling projects and set `ARGUS_APPROVAL_CONTRACT_ROOT` to their parent directory. Then build Argus and its approval assets and run `node --test e2e/send-approval.test.cjs`. The test checks the mirrored protocol sources for drift and passes one fixture from the Hub through the Argus signer, Hub forwarding adapter, and Access API validator.
