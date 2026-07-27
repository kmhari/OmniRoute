---
title: "Request Tagging"
version: 3.8.49
lastUpdated: 2026-07-27
---

# Request Tagging (`x-omniroute-tag` / `x-omniroute-metadata`)

Attach your own analytics dimensions to an LLM call, then slice usage and cost by
them. Comparable to Portkey's `x-portkey-metadata`.

Before this existed, the only caller-controlled dimension in the call log was the
API key itself — so segmenting by feature × environment × tenant meant minting a
combinatorial explosion of keys, and per-end-user attribution was impossible.

## Sending

```bash
curl https://your-omniroute/v1/chat/completions \
  -H "Authorization: Bearer $OMNIROUTE_KEY" \
  -H "Content-Type: application/json" \
  -H "x-omniroute-tag: checkout-summarizer" \
  -H 'x-omniroute-metadata: {"environment":"prod","user_id":"u_42","team":"payments"}' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

Both headers are optional and independent — a malformed metadata header does not
void a valid tag.

Works on `/v1/chat/completions`, `/v1/messages`, and the Responses API, streaming
and non-streaming alike. The pair is parsed **once per request**, so every combo
target and every fallback attempt of the same request carries the same tag —
otherwise a failover attempt would land untagged and under-report the segment.

## Limits

| | Bound | Over-limit behavior |
|---|---|---|
| `x-omniroute-tag` | 64 chars | Truncated |
| `x-omniroute-metadata` raw | 2048 bytes | **Whole header dropped** |
| metadata keys | 16 | Extra keys dropped (first 16 kept) |
| metadata key | 64 chars | Truncated |
| metadata value | 256 chars | Truncated |

Values are coerced to strings (`3` → `"3"`, `true` → `"true"`). Nested objects,
arrays and `null` are dropped; sibling keys survive. CR/LF/NUL are stripped from
both headers.

**Tagging is observability, never control flow.** Every parse failure degrades to
null and the LLM call proceeds. Nothing here can reject a request, change routing,
or alter the upstream payload — the headers are consumed by OmniRoute and never
forwarded upstream.

## Reading it back

```bash
# Usage per tag
GET /api/usage/by-tag?since=2026-07-01T00:00:00Z

# Sub-grouped: one row per tag + environment
GET /api/usage/by-tag?metadataKey=environment

# Raw logs, filtered
GET /api/usage/call-logs?tag=checkout-summarizer
GET /api/usage/call-logs?metadataKey=environment&metadataValue=prod
```

`tag` filtering is an **exact** match — `prod` never matches `prod-canary`, since
substring matching would silently merge segments and overstate the smaller one.

`/api/usage/by-tag` **excludes untagged rows**. Mixing the untagged long tail into
a tag report makes every segment's share wrong. For the untagged total, read the
overall usage summary and subtract.

Both endpoints require management auth.

## Storage

`call_logs.tag` (TEXT, partial-indexed) and `call_logs.metadata` (TEXT, JSON,
queried with `json_extract`). Added by migration `123_call_logs_tag_metadata.sql`,
with the idempotent guard in `src/lib/db/schemaColumns.ts`.

Bounds are enforced at parse time because `call_logs` is rotated by **row count** —
unbounded metadata would silently shrink the retained history window.

## Source map

| Concern | File |
|---|---|
| Parsing + bounds | `open-sse/utils/requestTagging.ts` |
| Request-pipeline read | `open-sse/handlers/chatCore.ts` (`readRequestTagging`) |
| Threading to the log write | `open-sse/handlers/chatCore/attemptLogging.ts` |
| Persist / filter / aggregate | `src/lib/usage/callLogs.ts` (`getUsageByTag`) |
| Schema | `src/lib/db/migrations/123_*.sql`, `src/lib/db/core.ts`, `src/lib/db/schemaColumns.ts` |
| Endpoint | `src/app/api/usage/by-tag/route.ts` |
| Tests | `tests/unit/request-tagging-headers.test.ts`, `tests/unit/request-tagging-persistence.test.ts` |
