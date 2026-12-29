import { IMAGE_BYTES, imageContentKey, imageIsValid, imageKeyIsValid } from '../../../src/whiteboard/model.ts';
import { readLimitedBody } from '../../_lib/r2.ts';
import { jsonResponse } from '../../_lib/session.ts';
import { readWhiteboardObject, whiteboardAccess, whiteboardHeaders, writeWhiteboardObject, type WhiteboardRequest } from '../../_lib/whiteboards.ts';

export async function onRequestGet(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const id = context.params.id;
  if (!imageKeyIsValid(id)) return jsonResponse({ error: 'Invalid whiteboard image ID.' }, 400);
  try {
    const object = await readWhiteboardObject(access, 'image', id);
    return object
      ? new Response(object.body, { headers: whiteboardHeaders(object.etag) })
      : jsonResponse({ error: 'Whiteboard image not found.' }, 404);
  } catch {
    return jsonResponse({ error: 'Unable to read whiteboard image.' }, 502);
  }
}

export async function onRequestPut(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const id = context.params.id;
  if (!imageKeyIsValid(id) || !context.request.body) return jsonResponse({ error: 'Invalid whiteboard image write.' }, 400);
  try {
    const bytes = await readLimitedBody(context.request.body, IMAGE_BYTES);
    if (!bytes) return jsonResponse({ error: 'Whiteboard image is too large.' }, 413);
    const image: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!imageIsValid(image) || await imageContentKey(image) !== id) {
      return jsonResponse({ error: 'Invalid whiteboard image payload.' }, 400);
    }
    await writeWhiteboardObject(access, 'image', id, JSON.stringify(image), null);
    return Response.json({ ok: true }, { headers: whiteboardHeaders() });
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Invalid whiteboard image JSON.' }, 400)
      : jsonResponse({ error: 'Unable to write whiteboard image.' }, 502);
  }
}
