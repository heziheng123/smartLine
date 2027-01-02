export function canonicalizeWorkspaceValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeWorkspaceValue);
  if (value && typeof value === 'object') {
    // Locale-independent ordering keeps hashes identical across devices.
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonicalizeWorkspaceValue(item)]));
  }
  return value;
}

/**
 * Deep JSON equality without allocating canonical copies.
 *
 * Equivalent to `JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b))`:
 * - object key order is irrelevant and `undefined` properties count as absent;
 * - `undefined` array elements and non-finite numbers serialize as `null`.
 *
 * Synchronous hot paths (three-way merge, queue dedupe, convergence checks)
 * used to build two fully canonicalized copies before every comparison, which
 * made even `workspaceValuesEqual(tasks, tasks)` cost O(size of tasks).
 */
export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return jsonValueEqual(left, right);
}

function normalizeJsonLeaf(value: unknown): unknown {
  return typeof value === 'number' && !Number.isFinite(value) ? null : value;
}

function jsonValueEqual(left: unknown, right: unknown): boolean {
  const a = normalizeJsonLeaf(left);
  const b = normalizeJsonLeaf(right);
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const leftArray = a as unknown[];
    const rightArray = b as unknown[];
    if (leftArray.length !== rightArray.length) return false;
    for (let index = 0; index < leftArray.length; index += 1) {
      const leftItem = leftArray[index] === undefined ? null : leftArray[index];
      const rightItem = rightArray[index] === undefined ? null : rightArray[index];
      if (!jsonValueEqual(leftItem, rightItem)) return false;
    }
    return true;
  }
  const leftRecord = a as Record<string, unknown>;
  const rightRecord = b as Record<string, unknown>;
  let leftCount = 0;
  for (const key of Object.keys(leftRecord)) {
    if (leftRecord[key] === undefined) continue;
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key) || rightRecord[key] === undefined) return false;
    if (!jsonValueEqual(leftRecord[key], rightRecord[key])) return false;
  }
  let rightCount = 0;
  for (const key of Object.keys(rightRecord)) {
    if (rightRecord[key] !== undefined) rightCount += 1;
  }
  return leftCount === rightCount;
}

export async function hashWorkspaceValueDirect(value: unknown): Promise<string> {
  const serialized = JSON.stringify(canonicalizeWorkspaceValue(value)) ?? 'undefined';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function compareWorkspaceFields(
  lefts: Record<string, unknown>[],
  right: Record<string, unknown>,
  fieldNames: readonly string[],
): string[][] {
  const mismatches = lefts.map(() => [] as string[]);
  for (const field of fieldNames) {
    lefts.forEach((left, index) => {
      if (!jsonValuesEqual(left[field], right[field])) {
        mismatches[index].push(field);
      }
    });
  }
  return mismatches;
}
