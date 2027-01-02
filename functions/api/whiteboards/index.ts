import { boardIdIsValid } from '../../../src/whiteboard/model.ts';
import { jsonResponse } from '../../_lib/session.ts';
import { listWhiteboardObjects, whiteboardAccess, whiteboardHeaders, type WhiteboardRequest } from '../../_lib/whiteboards.ts';

export async function onRequestGet(context: WhiteboardRequest): Promise<Response> {
  const access = await whiteboardAccess(context);
  if (access instanceof Response) return access;
  const cursor = new URL(context.request.url).searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && !boardIdIsValid(cursor)) return jsonResponse({ error: 'Invalid whiteboard cursor.' }, 400);
  try {
    const listing = await listWhiteboardObjects(access, cursor, cursor ? undefined : context.request.headers.get('If-None-Match'));
    if (listing.notModified) return new Response(null, { status: 304, headers: whiteboardHeaders(listing.etag) });
    return Response.json({ entries: listing.entries, cursor: listing.cursor }, { headers: whiteboardHeaders(listing.etag) });
  } catch {
    return jsonResponse({ error: 'Whiteboard listing failed.' }, 502);
  }
}
