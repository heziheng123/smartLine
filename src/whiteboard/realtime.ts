import { liveblocksAuthEndpoint, liveblocksPublicKey } from '../auth/config';
import { randomUUID } from './platform';
import { WHITEBOARD_CHANGED_EVENT, whiteboardRoomId } from './protocol';

export interface WhiteboardRealtimeHandlers {
  /** Another device (or another tab) saved a board; pull the change soon. */
  onRemoteChange: () => void;
  /** The realtime connection came back after a drop; catch up on missed events. */
  onReconnect?: () => void;
}

let originToken: string | undefined;

/** Per-tab token echoed in broadcasts so a device ignores its own writes. */
export function syncOriginToken(): string {
  if (originToken) return originToken;
  try {
    const stored = sessionStorage.getItem('smartline.whiteboards.origin');
    if (stored) {
      originToken = stored;
      return stored;
    }
  } catch { /* Storage may be unavailable in private windows. */ }
  originToken = randomUUID();
  try {
    sessionStorage.setItem('smartline.whiteboards.origin', originToken);
  } catch { /* Deduplication degrades to an extra confirming sync. */ }
  return originToken;
}

function realtimeConfigured(): boolean {
  return Boolean(liveblocksAuthEndpoint || liveblocksPublicKey);
}

/**
 * Subscribes to account-scoped whiteboard change hints delivered as Liveblocks
 * room events. The hint carries no data: receiving one only triggers the normal
 * REST sync, so the polling heartbeat in `sync.ts` stays the fallback whenever
 * Liveblocks is not configured, fails to load or the socket drops.
 */
export function subscribeToWhiteboardEvents(owner: string, handlers: WhiteboardRealtimeHandlers): () => void {
  if (!realtimeConfigured()) return () => undefined;
  let stopped = false;
  let teardown: (() => void) | undefined;
  void (async () => {
    try {
      const { liveblocksClient } = await import('../store/client');
      if (stopped) return;
      const connection = liveblocksClient.enterRoom(whiteboardRoomId(owner), { initialPresence: {} });
      const room = connection.room;
      let sawConnection = false;
      let wasConnected = false;
      const unsubscribeEvent = room.subscribe('event', ({ event }) => {
        if (stopped) return;
        const payload = event as unknown as { type?: unknown; origin?: unknown } | null;
        if (!payload || payload.type !== WHITEBOARD_CHANGED_EVENT) return;
        if (typeof payload.origin === 'string' && payload.origin === syncOriginToken()) return;
        handlers.onRemoteChange();
      });
      const unsubscribeStatus = room.subscribe('status', (status) => {
        if (stopped) return;
        if (status === 'connected') {
          if (sawConnection && !wasConnected) handlers.onReconnect?.();
          sawConnection = true;
          wasConnected = true;
        } else {
          wasConnected = false;
        }
      });
      teardown = () => {
        unsubscribeEvent();
        unsubscribeStatus();
        connection.leave();
      };
      if (stopped) teardown();
    } catch (error) {
      // Realtime is an optimisation; polling alone still converges.
      console.warn('[白板实时通道] 不可用，将继续使用定时同步。', error);
    }
  })();
  return () => {
    stopped = true;
    teardown?.();
    teardown = undefined;
  };
}
