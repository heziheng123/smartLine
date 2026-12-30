import { BOARD_BYTES, boardIdIsValid, imageKeyIsValid, parseBoard } from '../../../src/whiteboard/model.ts';
import { readLimitedBody } from '../../_lib/r2.ts';
import { jsonResponse } from '../../_lib/session.ts';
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
  const base = request.headers.get('If-Match');
  const create = request.headers.get('If-None-Match') === '*';
  if (!boardIdIsValid(id) || !request.body || Boolean(base) === create
    || (base && !/^"[^"]+"$/.test(base))) return jsonResponse({ error: 'Invalid whiteboard write.' }, 400);
  try {
    const bytes = await readLimitedBody(request.body, BOARD_BYTES);
    if (!bytes) return jsonResponse({ error: 'Whiteboard is too large.' }, 413);
    const board = parseBoard(JSON.parse(new TextDecoder().decode(bytes)), imageKeyIsValid);
    if (!board || board.id !== id) return jsonResponse({ error: 'Invalid whiteboard document.' }, 400);
    // Clients from before the library upgrade omit this field when saving their edits.
    if (base && board.management === undefined) {
      const previous = await readWhiteboardObject(access, 'board', id);
      if (previous?.etag === base && previous.body) {
        board.management = parseBoard(JSON.parse(previous.body), imageKeyIsValid)?.management;
      }
    }
    const etag = await writeWhiteboardObject(access, 'board', id, JSON.stringify(board), base);
    if (!etag) return jsonResponse({ error: 'Whiteboard changed on another device.' }, 409);
    return Response.json({ ok: true }, { headers: whiteboardHeaders(etag) });
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Invalid whiteboard JSON.' }, 400)
      : jsonResponse({ error: 'Unable to write whiteboard.' }, 502);
  }
}
