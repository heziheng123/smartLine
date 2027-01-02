import { BOARD_BYTES, boardIdIsValid, explainBoardInvalid, imageKeyIsValid, parseBoard } from '../../../src/whiteboard/model.ts';
import { readLimitedBody } from '../../_lib/r2.ts';
import { jsonResponse } from '../../_lib/session.ts';
import { notifyWhiteboardChanged } from '../../_lib/whiteboardEvents.ts';
import { readWhiteboardObject, whiteboardAccess, whiteboardHeaders, writeWhiteboardObject, type WhiteboardRequest } from '../../_lib/whiteboards.ts';

export async function onRequestGet(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const id = context.params.id;
  if (!boardIdIsValid(id)) return jsonResponse({ error: 'Invalid board ID.' }, 400);
  try {
    const object = await readWhiteboardObject(access, 'board', id, context.request.headers.get('If-None-Match'));
    if (!object) return jsonResponse({ error: 'Whiteboard not found.' }, 404);
    return new Response(object.body, { status: object.body === null ? 304 : 200, headers: whiteboardHeaders(object.etag) });
  } catch {
    return jsonResponse({ error: 'Unable to read whiteboard.' }, 502);
  }
}

export async function onRequestPut(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const id = context.params.id;
  const request = context.request;
  // Some proxies/CDNs downgrade strong ETags to weak ones (`W/"..."`); the stored
  // entity tag never carries the prefix, so normalise before comparing.
  const rawBase = request.headers.get('If-Match');
  const base = rawBase ? rawBase.trim().replace(/^W\//, '') : null;
  const create = request.headers.get('If-None-Match') === '*';
  const invalidWrite = (detail: string) => jsonResponse({ error: 'Invalid whiteboard write.', detail }, 400);
  if (!boardIdIsValid(id)) return invalidWrite(`board id invalid: ${String(id).slice(0, 80)}`);
  if (!request.body) return invalidWrite('request body is empty');
  if (Boolean(base) === create) {
    return invalidWrite(`conflicting conditional headers: If-Match ${base ? 'present' : 'absent'}, If-None-Match ${create ? '*' : 'absent'}`);
  }
  if (base && !/^"[^"]+"$/.test(base)) return invalidWrite(`malformed If-Match: ${(rawBase ?? '').slice(0, 80)}`);
  try {
    const bytes = await readLimitedBody(request.body, BOARD_BYTES);
    if (!bytes) return jsonResponse({ error: 'Whiteboard is too large.' }, 413);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const board = parseBoard(parsed, imageKeyIsValid);
    if (!board || board.id !== id) {
      const detail = board ? `board id mismatch: path ${id.slice(0, 60)}, body ${String(board.id).slice(0, 60)}`
        : explainBoardInvalid(parsed, imageKeyIsValid) ?? 'invalid board document';
      return jsonResponse({ error: 'Invalid whiteboard document.', detail }, 400);
    }
    // Clients from before the library upgrade omit this field when saving their edits.
    if (base && board.management === undefined) {
      const previous = await readWhiteboardObject(access, 'board', id);
      if (previous?.etag === base && previous.body) {
        board.management = parseBoard(JSON.parse(previous.body), imageKeyIsValid)?.management;
      }
    }
    const etag = await writeWhiteboardObject(access, 'board', id, JSON.stringify(board), base);
    if (!etag) return jsonResponse({ error: 'Whiteboard changed on another device.' }, 409);
    // Tell the account's other devices to pull now; failures never affect the write.
    notifyWhiteboardChanged(context, access.owner, id, etag);
    return Response.json({ ok: true }, { headers: whiteboardHeaders(etag) });
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Invalid whiteboard JSON.' }, 400)
      : jsonResponse({ error: 'Unable to write whiteboard.' }, 502);
  }
}
