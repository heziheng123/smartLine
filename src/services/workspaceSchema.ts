// Schema 12: `groups[].children` is stored as `{ id }` references (both in the
// top-level `groups` field and in the entity sidecar) and rehydrated from
// `tasks`, removing a full duplicate copy of every grouped task from the root
// LiveObject. Older clients are rejected by the schema check instead of
// reading the reference format as full child objects.
export const WORKSPACE_SCHEMA_VERSION = 12;

export const SUPPORTED_WORKSPACE_SCHEMA_VERSIONS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, WORKSPACE_SCHEMA_VERSION]);
