import { IMAGE_BYTES, explainImageInvalid, imageContentKey, imageKeyIsValid } from '../../../src/whiteboard/model.ts';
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
  if (!imageKeyIsValid(id)) return jsonResponse({ error: 'Invalid whiteboard image write.', detail: `invalid image key: ${String(id).slice(0, 80)}` }, 400);
  if (!context.request.body) return jsonResponse({ error: 'Invalid whiteboard image write.', detail: 'request body is empty' }, 400);
  try {
    const bytes = await readLimitedBody(context.request.body, IMAGE_BYTES);
    if (!bytes) return jsonResponse({ error: 'Whiteboard image is too large.' }, 413);
    const image: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const invalid = explainImageInvalid(image);
    if (invalid) return jsonResponse({ error: 'Invalid whiteboard image payload.', detail: invalid }, 400);
    const computed = await imageContentKey(image as Parameters<typeof imageContentKey>[0]);
    if (computed !== id) {
      const record = image as { mimeType?: unknown; dataURL?: unknown };
      const length = typeof record.dataURL === 'string' ? record.dataURL.length : 0;
      return jsonResponse({ error: 'Invalid whiteboard image payload.',
        detail: `content key mismatch: received ${id.slice(0, 16)}…, computed ${computed.slice(0, 16)}…, mimeType ${String(record.mimeType).slice(0, 40)}, dataURL ${length} chars` }, 400);
    }
    await writeWhiteboardObject(access, 'image', id, JSON.stringify(image), null);
    return Response.json({ ok: true }, { headers: whiteboardHeaders() });
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Invalid whiteboard image JSON.' }, 400)
      : jsonResponse({ error: 'Unable to write whiteboard image.' }, 502);
  }
}
