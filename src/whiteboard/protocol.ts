/**
 * Wire contract shared by the whiteboard REST handlers and the browser realtime
 * listener. The room is scoped to one account and uses the same
 * `workspace-<identity>-` prefix that the Liveblocks auth endpoint already
 * authorises, so no extra room permissions are needed.
 */
export const WHITEBOARD_CHANGED_EVENT = 'WHITEBOARD_CHANGED';

/** `accountId` is the session identity (`gh_<githubUserId>`), not the raw numeric id. */
export function whiteboardRoomId(accountId: string): string {
  return `workspace-${accountId}-whiteboards`;
}
