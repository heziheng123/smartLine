import { WHITEBOARD_CHANGED_EVENT, whiteboardRoomId } from '../../src/whiteboard/protocol.ts';
import type { AuthEnv } from './session.ts';

interface EventContext {
  request: Request;
  env: AuthEnv;
  waitUntil?: (task: Promise<unknown>) => void;
}

/**
 * Tells the account's other devices that a board just changed so they can pull
 * immediately instead of waiting for their heartbeat. The REST endpoints remain
 * the source of truth: a missing Liveblocks key or a failed broadcast only
 * costs latency, never the write itself.
 */
export function notifyWhiteboardChanged(
  context: EventContext,
  owner: string,
  boardId: string,
  etag: string,
): void {
  const secret = context.env.LIVEBLOCKS_SECRET_KEY?.trim();
  if (!secret?.startsWith('sk_')) return;
  const origin = context.request.headers.get('X-SmartLine-Sync-Origin')?.trim().slice(0, 64) || null;
  const room = whiteboardRoomId(`gh_${owner}`);
  const task = fetch(`https://api.liveblocks.io/v2/rooms/${encodeURIComponent(room)}/broadcast_event`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: WHITEBOARD_CHANGED_EVENT, boardId, etag, origin }),
    signal: AbortSignal.timeout(4000),
  }).then(() => undefined).catch(() => undefined);
  if (context.waitUntil) context.waitUntil(task);
  else void task;
}
