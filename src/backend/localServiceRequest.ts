import type { IncomingMessage } from 'node:http';
import { isLocalAddress } from './clients';

export function isLocalServiceRequest(req: IncomingMessage): boolean {
  return isLocalAddress(req.socket.remoteAddress ?? '') && req.headers.origin === undefined &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? '');
}
