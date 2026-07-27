/**
 * Per-request tagging: `x-omniroute-tag` + `x-omniroute-metadata`.
 *
 * OmniRoute's call log has always been sliceable only by dimensions it derives
 * itself (api_key_id, provider, model, combo_name, ...). Callers had no way to
 * attach their OWN dimensions — feature, environment, tenant, end-user — so the
 * only workaround was minting one API key per segment, which does not compose
 * across more than a couple of axes.
 *
 * These two headers close that gap:
 *   x-omniroute-tag       one short label, indexed, for the common "group by
 *                         feature" case.
 *   x-omniroute-metadata  a small flat JSON object for everything else, stored
 *                         as JSON TEXT and queried with SQLite json_extract.
 *
 * DESIGN RULE — tagging is observability, never control flow. Every parse
 * failure degrades to null and the LLM call proceeds untouched. Rejecting a
 * request because its analytics tag was malformed would trade a real user
 * outcome for a reporting detail, which is never the right trade. Callers must
 * therefore treat `null` as "untagged", not as an error.
 *
 * Bounds exist so an unbounded header cannot bloat every call_logs row: the log
 * table is rotated by row count, so a fat metadata blob would silently shrink
 * the retained history window.
 */

export const TAG_MAX_LENGTH = 64;
export const METADATA_MAX_RAW_BYTES = 2048;
export const METADATA_MAX_KEYS = 16;
export const METADATA_MAX_KEY_LENGTH = 64;
export const METADATA_MAX_VALUE_LENGTH = 256;

export type RequestMetadata = Record<string, string>;

export type RequestTagging = {
  tag: string | null;
  metadata: RequestMetadata | null;
};

const TAG_HEADER = "x-omniroute-tag";
const METADATA_HEADER = "x-omniroute-metadata";

/** Strip CR/LF/NUL so a tag can never be reflected into a header or log line. */
function stripControlChars(value: string): string {
  return value.replace(/[\r\n\0]/g, "");
}

function sanitizeScalar(value: string, maxLength: number): string {
  return stripControlChars(value).trim().slice(0, maxLength);
}

/**
 * Parse `x-omniroute-tag` into a bounded, control-char-free label.
 * Over-long tags are TRUNCATED rather than rejected — a truncated tag still
 * groups usefully, whereas dropping it loses the row's only dimension.
 */
export function parseRequestTagHeader(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const tag = sanitizeScalar(raw, TAG_MAX_LENGTH);
  return tag.length > 0 ? tag : null;
}

function coerceScalarValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return String(value);
  // Nested objects/arrays and null are dropped: the column is a flat key/value
  // store queried with json_extract, and allowing depth would make the analytics
  // filter shape unbounded.
  return null;
}

/**
 * Parse `x-omniroute-metadata` into a flat `Record<string, string>`.
 * Returns null when absent, malformed, non-object, or empty after sanitizing.
 */
export function parseRequestMetadataHeader(raw: unknown): RequestMetadata | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Guard on raw byte length BEFORE parsing so an oversized payload is never
  // materialized into objects.
  if (Buffer.byteLength(trimmed, "utf8") > METADATA_MAX_RAW_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const out: RequestMetadata = {};
  let kept = 0;
  for (const [rawKey, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
    if (kept >= METADATA_MAX_KEYS) break;
    const scalar = coerceScalarValue(rawValue);
    if (scalar === null) continue;
    const key = sanitizeScalar(rawKey, METADATA_MAX_KEY_LENGTH);
    if (!key) continue;
    const value = sanitizeScalar(scalar, METADATA_MAX_VALUE_LENGTH);
    if (!value) continue;
    if (!(key in out)) kept += 1;
    out[key] = value;
  }

  return kept > 0 ? out : null;
}

function readHeaderValue(
  headers: Headers | Record<string, unknown> | null | undefined,
  name: string
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return null;
}

/**
 * Read both tagging headers off an inbound request. The two are independent:
 * a malformed metadata header never voids a valid tag, and vice versa.
 */
export function readRequestTagging(
  headers: Headers | Record<string, unknown> | null | undefined
): RequestTagging {
  return {
    tag: parseRequestTagHeader(readHeaderValue(headers, TAG_HEADER)),
    metadata: parseRequestMetadataHeader(readHeaderValue(headers, METADATA_HEADER)),
  };
}

/** Serialize parsed metadata for the call_logs TEXT column. */
export function serializeRequestMetadata(metadata: RequestMetadata | null): string | null {
  if (!metadata || Object.keys(metadata).length === 0) return null;
  try {
    return JSON.stringify(metadata);
  } catch {
    return null;
  }
}
