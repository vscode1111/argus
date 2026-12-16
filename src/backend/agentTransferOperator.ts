import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { previewTransfer } from './agentTransferPreview';
import type { ReviewExtensionPreview } from './reviewExtension';

type Preview = ReturnType<typeof previewTransfer>;
type Connection = object;
type Verification = (assertion: unknown, challenge: string, principal: string) => boolean | Promise<boolean>;
interface ConnectionState { principal: string; generation: string }
interface Ticket { connection: Connection; generation: string; principal: string; purpose: 'confirm' | 'lookup' | 'review-extension' | 'relay'; binding: string; challenge: string; deadline: number }
interface Options { verify: Verification; now?: () => number; ttlMs?: number }

/** A confirmation rejected before committing any effect. */
export class TransferRefusal extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'graph_transfer_refused');
  }
}

/** Internal capability lifecycle. connect() must only receive an independently authenticated principal. */
export class TransferOperatorCapabilities {
  private readonly connections = new Map<Connection, ConnectionState>();
  private readonly tickets = new Map<string, Ticket>();
  private verifying = 0;
  private readonly now: () => number;
  private readonly ttlMs: number;
  constructor(private readonly options: Options) {
    this.now = options.now ?? (() => performance.now());
    this.ttlMs = options.ttlMs ?? 30_000;
    if (typeof options.verify !== 'function' || !Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1 || this.ttlMs > 60_000) throw Error('transfer_capability_invalid_configuration');
  }
  connect(principal: string): Connection {
    if (typeof principal !== 'string' || !principal || principal.length > 128 || this.connections.size >= 256) throw Error('transfer_capability_invalid_principal');
    const connection = Object.freeze({});
    this.connections.set(connection, { principal, generation: randomBytes(32).toString('hex') });
    return connection;
  }
  disconnect(connection: Connection): void {
    this.connections.delete(connection);
    for (const [handle, ticket] of this.tickets) if (ticket.connection === connection) this.tickets.delete(handle);
  }
  private time(): number {
    const now = this.now(); if (!Number.isFinite(now)) throw Error('transfer_capability_invalid_clock'); return now;
  }
  private operation(value: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw Error('transfer_capability_invalid_operation'); return value;
  }
  private store(value: string): string {
    if (typeof value !== 'string' || !value || value.length > 128) throw Error('transfer_capability_invalid_store'); return value;
  }
  private confirmBinding(preview: Preview, operationId: string): string {
    if (!preview || typeof preview !== 'object') throw Error('transfer_capability_invalid_preview');
    const { digest, ...body } = preview;
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || createHash('sha256').update(JSON.stringify(body)).digest('hex') !== digest || body.version !== 1 || !Number.isSafeInteger(body.storeRevision) || body.storeRevision < 0 || !Number.isSafeInteger(body.scopeRevision) || body.scopeRevision < 0) throw Error('transfer_capability_invalid_preview');
    return JSON.stringify({ storeId: this.store(body.storeId), storeRevision: body.storeRevision, scopeRevision: body.scopeRevision, previewDigest: digest, operationId: this.operation(operationId) });
  }
  private lookupBinding(storeId: string, operationId: string): string { return JSON.stringify({ storeId: this.store(storeId), operationId: this.operation(operationId) }); }
  private issue(connection: Connection, purpose: Ticket['purpose'], binding: string) {
    const owner = this.connections.get(connection), now = this.time();
    if (!owner) throw Error('transfer_capability_disconnected');
    for (const [key, ticket] of this.tickets) if (ticket.deadline <= now) this.tickets.delete(key);
    if (this.tickets.size >= 256) throw Error('transfer_capability_capacity');
    const handle = randomBytes(32).toString('hex'), deadline = now + this.ttlMs;
    if (this.tickets.has(handle)) throw Error('transfer_capability_collision');
    const challenge = createHash('sha256').update(JSON.stringify(['argus/transfer-operator/v1', purpose, owner.principal, owner.generation, binding, handle, deadline])).digest('base64url');
    this.tickets.set(handle, { connection, generation: owner.generation, principal: owner.principal, purpose, binding, challenge, deadline });
    return { handle, challenge };
  }
  prepareConfirm(connection: Connection, preview: Preview, operationId: string) { return this.issue(connection, 'confirm', this.confirmBinding(preview, operationId)); }
  prepareLookup(connection: Connection, storeId: string, operationId: string) { return this.issue(connection, 'lookup', this.lookupBinding(storeId, operationId)); }
  prepareReviewExtension(connection: Connection, preview: ReviewExtensionPreview) {
    return this.issue(connection, 'review-extension', JSON.stringify(preview));
  }
  private async consume<T>(connection: Connection, handle: string, assertion: unknown, purpose: Ticket['purpose'], binding: () => string, action: (current: () => boolean) => T | PromiseLike<T>): Promise<T> {
    const ticket = this.tickets.get(handle);
    if (!ticket) throw Error('transfer_capability_unavailable');
    this.tickets.delete(handle);
    const current = () => { const owner = this.connections.get(connection); return ticket.connection === connection && !!owner && owner.generation === ticket.generation && owner.principal === ticket.principal && this.time() < ticket.deadline; };
    if (!current() || ticket.purpose !== purpose || ticket.binding !== binding()) throw Error('transfer_capability_mismatch');
    if (this.verifying >= 256) throw Error('transfer_capability_capacity');
    let verified: boolean;
    this.verifying++;
    try { verified = await this.options.verify(assertion, ticket.challenge, ticket.principal); }
    finally { this.verifying--; }
    if (verified !== true || !current() || ticket.binding !== binding()) throw Error('transfer_capability_refused');
    try { return await action(() => current() && ticket.binding === binding()); }
    catch (error) {
      // Once confirmation starts, arbitrary callback failures cannot prove whether a commit occurred.
      if (purpose === 'confirm' && !(error instanceof TransferRefusal)) throw Error('transfer_capability_outcome_unknown');
      throw error;
    }
  }
  /** Trusted action must return a promise covering all its effects; detached work cannot be observed here. */
  confirm<T>(connection: Connection, handle: string, assertion: unknown, preview: Preview, operationId: string, action: (authorized: { preview: Preview; operationId: string }) => T | PromiseLike<T>): Promise<T> {
    return this.consume(connection, handle, assertion, 'confirm', () => this.confirmBinding(preview, operationId), () => action({ preview: JSON.parse(JSON.stringify(preview)) as Preview, operationId }));
  }
  lookup<T>(connection: Connection, handle: string, assertion: unknown, storeId: string, operationId: string, read: (authorized: { storeId: string; operationId: string }) => T | PromiseLike<T>): Promise<T> {
    return this.consume(connection, handle, assertion, 'lookup', () => this.lookupBinding(storeId, operationId), () => read({ storeId, operationId }));
  }
  confirmReviewExtension<T>(connection: Connection, handle: string, assertion: unknown, preview: ReviewExtensionPreview, action: () => T): Promise<T> {
    return this.consume(connection, handle, assertion, 'review-extension', () => JSON.stringify(preview), action);
  }
  prepareRelay(connection: Connection, binding: string) { return this.issue(connection, 'relay', binding); }
  confirmRelay<T>(connection: Connection, handle: string, assertion: unknown, binding: string, action: (current: () => boolean) => Promise<T>): Promise<T> {
    return this.consume(connection, handle, assertion, 'relay', () => binding, action);
  }
}
