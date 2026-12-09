import type { UIMessage, StreamingState } from '../types';

export type SessionPreview = { messages: UIMessage[]; streaming: StreamingState | null };
const MAX_PREVIEWS = 5;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

export class SessionPreviewCache {
  private readonly entries = new Map<string, SessionPreview>();
  private key(workspace: string, id: string): string { return JSON.stringify([workspace, id]); }
  get(workspace: string, id: string): SessionPreview | undefined {
    const key = this.key(workspace, id), value = this.entries.get(key);
    if (value) { this.entries.delete(key); this.entries.set(key, value); }
    return value;
  }
  put(workspace: string, id: string, preview: SessionPreview): void {
    const key = this.key(workspace, id);
    this.entries.delete(key);
    if (new TextEncoder().encode(JSON.stringify(preview)).byteLength > MAX_PREVIEW_BYTES) return;
    this.entries.set(key, preview);
    while (this.entries.size > MAX_PREVIEWS) this.entries.delete(this.entries.keys().next().value!);
  }
  delete(workspace: string, id: string): void { this.entries.delete(this.key(workspace, id)); }
}
