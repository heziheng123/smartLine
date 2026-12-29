import { boardIdIsValid } from '../../../src/whiteboard/model.ts';
import { jsonResponse } from '../../_lib/session.ts';
import { listWhiteboardObjects, whiteboardAccess, whiteboardHeaders, type WhiteboardRequest } from '../../_lib/whiteboards.ts';

export async function onRequestGet(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const cursor = new URL(context.request.url).searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && !boardIdIsValid(cursor)) return jsonResponse({ error: 'Invalid whiteboard cursor.' }, 400);
  try {
    return Response.json(await listWhiteboardObjects(access, cursor), { headers: whiteboardHeaders() });
  } catch {
    return jsonResponse({ error: 'Whiteboard listing failed.' }, 502);
  }
}
