import type { SmartLineR2Bucket } from './r2.ts';

export type WorkspacePointKind = 'manual' | 'auto' | 'pre-restore';

export interface WorkspacePointChunk {
  encoding: 'gzip' | 'json';
  data: string;
  rawBytes: number;
  storedBytes: number;
}

export interface WorkspacePointMeta {
  version: 1;
  id: string;
  createdAt: string;
  reason: string;
  kind: WorkspacePointKind;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  storedBytes: number;
  sections: Record<string, string>;
  payloadId?: string;
}

export interface WorkspacePointIndex {
  points: WorkspacePointMeta[];
  deletedIds: string[];
  etag?: string;
}

export const MAX_WORKSPACE_POINTS = 48;
export const MAX_WORKSPACE_POINT_BYTES = 10 * 1024 * 1024;
export const AUTO_SNAPSHOT_SETTINGS_MIN_MINUTES = 5;
export const AUTO_SNAPSHOT_SETTINGS_MAX_MINUTES = 7 * 24 * 60;
export const MAX_WORKSPACE_POINT_INDEX_BYTES = 512 * 1024;

const POINT_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function isValidWorkspacePointId(value: string): boolean {
  return POINT_ID_PATTERN.test(value);
}

export function workspacePointIndexKey(userId: string): string {
  return `users/${userId}/workspace-points/index.json`;
}

export function workspacePointChunkPrefix(userId: string): string {
  return `users/${userId}/workspace-point-chunks/`;
}

export function workspacePointChunkKey(userId: string, hash: string): string {
  return `${workspacePointChunkPrefix(userId)}${hash}`;
}

export function workspacePointPayloadKey(userId: string, payloadId: string): string {
  return `users/${userId}/workspace-points/payloads/${payloadId}.json`;
}

export function matchesWorkspaceAccount(request: Request, userId: string): boolean {
  return request.headers.get('X-SmartLine-Account') === `gh_${userId}`;
}

export function workspaceSettingsKey(userId: string): string {
  return `users/${userId}/workspace-settings.json`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseWorkspacePointMeta(value: unknown): WorkspacePointMeta | null {
  if (!isRecord(value)) return null;
  const { version, id, createdAt, reason, kind, deviceId, deviceName, fingerprint, storedBytes, sections } = value;
  if (version !== 1) return null;
  if (typeof id !== 'string' || !isValidWorkspacePointId(id)) return null;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) return null;
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > 200) return null;
  if (kind !== 'manual' && kind !== 'auto' && kind !== 'pre-restore') return null;
  if (typeof deviceId !== 'string' || deviceId.length > 128) return null;
  if (typeof deviceName !== 'string' || deviceName.length > 80) return null;
  if (typeof fingerprint !== 'string' || fingerprint.length === 0 || fingerprint.length > 2048) return null;
  if (typeof storedBytes !== 'number' || !Number.isFinite(storedBytes) || storedBytes < 0) return null;
  if (!isRecord(sections)) return null;
  const normalizedSections: Record<string, string> = {};
  for (const [section, hash] of Object.entries(sections)) {
    if (typeof hash !== 'string' || !HASH_PATTERN.test(hash)) return null;
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(section)) return null;
    normalizedSections[section] = hash;
  }
  return {
    version: 1,
    id,
    createdAt,
    reason,
    kind,
    deviceId,
    deviceName,
    fingerprint,
    storedBytes,
    sections: normalizedSections,
    ...(typeof value.payloadId === 'string' && isValidWorkspacePointId(value.payloadId)
      ? { payloadId: value.payloadId } : {}),
  };
}

export function parseWorkspacePointChunk(value: unknown): WorkspacePointChunk | null {
  if (!isRecord(value)) return null;
  const { encoding, data, rawBytes, storedBytes } = value;
  if (encoding !== 'gzip' && encoding !== 'json') return null;
  if (typeof data !== 'string') return null;
  if (typeof rawBytes !== 'number' || !Number.isFinite(rawBytes) || rawBytes < 0 || rawBytes > MAX_WORKSPACE_POINT_BYTES * 4) return null;
  if (typeof storedBytes !== 'number' || !Number.isFinite(storedBytes) || storedBytes < 0 || storedBytes > MAX_WORKSPACE_POINT_BYTES * 4) return null;
  return { encoding, data, rawBytes, storedBytes };
}

/**
 * Mirrors the client retention policy: keep the newest three points, then one
 * per hour within 48 hours, one per day within 30 days, one per month beyond
 * that, and never more than MAX_WORKSPACE_POINTS entries.
 */
export function retainWorkspacePoints<T extends { id: string; createdAt: string }>(points: T[], now = Date.now()): T[] {
  const sorted = [...points].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const keep = new Map<string, T>();
  sorted.slice(0, 3).forEach((point) => keep.set(point.id, point));
  const recentHours = new Set<string>();
  const daily = new Set<string>();
  const monthly = new Set<string>();
  for (const point of sorted.slice(3)) {
    const created = Date.parse(point.createdAt);
    const ageHours = (now - created) / 3_600_000;
    if (!Number.isFinite(ageHours)) continue;
    if (ageHours <= 48) {
      const hour = point.createdAt.slice(0, 13);
      if (recentHours.has(hour)) continue;
      recentHours.add(hour);
      keep.set(point.id, point);
      continue;
    }
    if (ageHours <= 30 * 24) {
      const day = point.createdAt.slice(0, 10);
      if (daily.has(day)) continue;
      daily.add(day);
      keep.set(point.id, point);
      continue;
    }
    const month = point.createdAt.slice(0, 7);
    if (monthly.has(month)) continue;
    monthly.add(month);
    keep.set(point.id, point);
  }
  return [...keep.values()]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, MAX_WORKSPACE_POINTS);
}

/** Reads the single index object holding all point metadata (one R2 read). */
export async function readWorkspacePointIndex(
  bucket: SmartLineR2Bucket,
  userId: string,
): Promise<WorkspacePointIndex> {
  const object = await bucket.get(workspacePointIndexKey(userId));
  if (!object) return { points: [], deletedIds: [] };
  try {
    const raw = JSON.parse(await new Response(object.body).text()) as { points?: unknown; deletedIds?: unknown };
    if (!Array.isArray(raw.points)) throw new Error('Invalid recovery point index.');
    const points = raw.points.map(parseWorkspacePointMeta);
    if (points.some((point) => point === null)) throw new Error('Invalid recovery point metadata.');
    const deletedIds = Array.isArray(raw.deletedIds)
      ? raw.deletedIds.filter((id): id is string => typeof id === 'string' && isValidWorkspacePointId(id)) : [];
    return { points: (points as WorkspacePointMeta[]).sort((left, right) => right.createdAt.localeCompare(left.createdAt)), deletedIds,
      etag: object.httpEtag };
  } catch {
    throw new Error('Recovery point index could not be read.');
  }
}

/** Compare-and-set write of the index object; returns false when the index
 * changed concurrently (etag mismatch) so the caller can retry. */
export async function writeWorkspacePointIndex(
  bucket: SmartLineR2Bucket,
  userId: string,
  points: WorkspacePointMeta[],
  etag?: string,
  deletedIds: string[] = [],
): Promise<boolean> {
  const sorted = [...points].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const body = JSON.stringify({ version: 1, points: sorted, deletedIds });
  if (body.length > MAX_WORKSPACE_POINT_INDEX_BYTES) throw new Error('Workspace point index is too large.');
  const conditions = new Headers();
  if (etag) conditions.set('If-Match', etag);
  else conditions.set('If-None-Match', '*');
  const written = await bucket.put(workspacePointIndexKey(userId), body, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { owner: userId },
    onlyIf: conditions,
  });
  return written !== null;
}

export async function listWorkspacePointMetas(
  bucket: SmartLineR2Bucket,
  userId: string,
): Promise<WorkspacePointMeta[]> {
  return (await readWorkspacePointIndex(bucket, userId)).points;
}

export function isValidAutoSnapshotIntervalMinutes(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= AUTO_SNAPSHOT_SETTINGS_MIN_MINUTES
    && value <= AUTO_SNAPSHOT_SETTINGS_MAX_MINUTES;
}
