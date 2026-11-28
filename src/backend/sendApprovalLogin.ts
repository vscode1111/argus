import { isIP } from 'node:net';

const MAX_PEERS = 128;
const MAX_ACTIVE_VERIFICATIONS = 2;
const MAX_FAILURES = 5;
const WINDOW_MS = 30_000;

interface Peer {
  failures: number;
  deadline: number;
  active: boolean;
}

function peerKey(address: string) {
  const ip = address.replace(/^::ffff:/, '').split('%', 1)[0];
  if (ip === '::1') return '127.0.0.1';
  if (isIP(ip) !== 6) return ip;
  // IPv6 privacy addresses from a single /64 share one verification slot.
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const [left, right] = canonical.split('::');
  if (right === undefined) return left.split(':').slice(0, 4).join(':');
  const prefix = left ? left.split(':') : [];
  const suffix = right ? right.split(':') : [];
  return [...prefix, ...Array<string>(8 - prefix.length - suffix.length).fill('0'), ...suffix].slice(0, 4).join(':');
}

export class SendApprovalLogin {
  private readonly peers = new Map<string, Peer>();
  private active = 0;

  constructor(private readonly now: () => number) {}

  async verify(address: string, attempt: () => boolean | Promise<boolean>): Promise<boolean | undefined> {
    const time = this.now();
    for (const [key, peer] of this.peers) {
      if (!peer.active && peer.deadline <= time) this.peers.delete(key);
    }
    const key = peerKey(address);
    let peer = this.peers.get(key);
    // One peer can hold one slot. The other slot stays available to independent peers.
    if (peer?.active || (peer && peer.failures >= MAX_FAILURES) || this.active >= MAX_ACTIVE_VERIFICATIONS) return;
    if (!peer) {
      if (this.peers.size >= MAX_PEERS) return;
      peer = { failures: 0, deadline: time + WINDOW_MS, active: false };
      this.peers.set(key, peer);
    }
    peer.active = true;
    this.active++;
    try {
      if (await attempt()) {
        this.peers.delete(key);
        return true;
      }
      if (++peer.failures === MAX_FAILURES) peer.deadline = this.now() + WINDOW_MS;
      return false;
    } finally {
      peer.active = false;
      this.active--;
    }
  }
}
