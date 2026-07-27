import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Round-trip guard for per-request tagging: a tag/metadata pair supplied on the
// request must survive into call_logs and be filterable/aggregatable afterwards.
// The parser has its own unit test; this one proves the STORAGE + QUERY wiring,
// which is where a missing column or a mismatched named-parameter would break
// silently (saveCallLog swallows its own errors by design).

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-tagging-"));
process.env.DATA_DIR = tmpDir;

const { getDbInstance, resetDbInstance } = await import("@/lib/db/core");
const { getCallLogs, getUsageByTag, saveCallLog } = await import("@/lib/usage/callLogs");

function insertLog(overrides: Record<string, unknown>) {
  return saveCallLog({
    method: "POST",
    path: "/v1/chat/completions",
    status: 200,
    model: "gpt-4o-mini",
    provider: "openai",
    duration: 120,
    tokens: { prompt_tokens: 10, completion_tokens: 5 },
    ...overrides,
  });
}

test.after(() => {
  try {
    resetDbInstance();
  } catch {
    /* already closed */
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("call_logs has the tag + metadata columns after schema init", () => {
  const db = getDbInstance();
  const columns = (db.prepare("PRAGMA table_info(call_logs)").all() as Array<{ name: string }>).map(
    (c) => c.name
  );
  assert.ok(columns.includes("tag"), "expected call_logs.tag");
  assert.ok(columns.includes("metadata"), "expected call_logs.metadata");
});

test("adding the tag columns is idempotent (schema guard re-runs cleanly)", async () => {
  const { ensureCallLogsColumns } = await import("@/lib/db/schemaColumns");
  // Running the guard twice must not throw "duplicate column name".
  assert.doesNotThrow(() => {
    ensureCallLogsColumns(getDbInstance());
    ensureCallLogsColumns(getDbInstance());
  });
});

test("tag + metadata round-trip through saveCallLog into getCallLogs", async () => {
  await insertLog({
    id: "tagged-1",
    tag: "checkout-summarizer",
    metadata: { environment: "prod", user_id: "u_1" },
  });

  const logs = await getCallLogs({ tag: "checkout-summarizer" });
  const row = logs.logs?.find?.((l: { id: string }) => l.id === "tagged-1") ?? logs[0];
  assert.equal(row.tag, "checkout-summarizer");
  assert.deepEqual(row.metadata, { environment: "prod", user_id: "u_1" });
});

test("an untagged request stores NULL and stays out of tag reports", async () => {
  await insertLog({ id: "untagged-1" });
  const db = getDbInstance();
  const row = db.prepare("SELECT tag, metadata FROM call_logs WHERE id = ?").get("untagged-1") as {
    tag: string | null;
    metadata: string | null;
  };
  assert.equal(row.tag, null);
  assert.equal(row.metadata, null);

  const report = getUsageByTag({});
  assert.ok(!report.some((r) => r.tag === null || r.tag === "null"));
});

test("tag filter is exact — 'prod' must not match 'prod-canary'", async () => {
  await insertLog({ id: "exact-1", tag: "prod" });
  await insertLog({ id: "exact-2", tag: "prod-canary" });

  const logs = await getCallLogs({ tag: "prod" });
  const list = logs.logs ?? logs;
  const ids = list.map((l: { id: string }) => l.id);
  assert.ok(ids.includes("exact-1"));
  assert.ok(!ids.includes("exact-2"), "substring match would overstate the segment");
});

test("metadataKey filter matches rows having the key; metadataValue narrows it", async () => {
  await insertLog({ id: "meta-1", tag: "search", metadata: { environment: "prod" } });
  await insertLog({ id: "meta-2", tag: "search", metadata: { environment: "staging" } });
  await insertLog({ id: "meta-3", tag: "search", metadata: { tenant: "acme" } });

  const byKey = await getCallLogs({ metadataKey: "environment" });
  const keyIds = (byKey.logs ?? byKey).map((l: { id: string }) => l.id);
  assert.ok(keyIds.includes("meta-1") && keyIds.includes("meta-2"));
  assert.ok(!keyIds.includes("meta-3"));

  const byValue = await getCallLogs({ metadataKey: "environment", metadataValue: "staging" });
  const valueIds = (byValue.logs ?? byValue).map((l: { id: string }) => l.id);
  assert.ok(valueIds.includes("meta-2"));
  assert.ok(!valueIds.includes("meta-1"));
});

test("getUsageByTag aggregates requests and tokens per tag", async () => {
  await insertLog({
    id: "agg-1",
    tag: "billing",
    tokens: { prompt_tokens: 100, completion_tokens: 20 },
  });
  await insertLog({
    id: "agg-2",
    tag: "billing",
    tokens: { prompt_tokens: 50, completion_tokens: 10 },
  });

  const row = getUsageByTag({}).find((r) => r.tag === "billing");
  assert.ok(row, "expected a 'billing' bucket");
  assert.equal(row.requests, 2);
  assert.equal(row.tokensIn, 150);
  assert.equal(row.tokensOut, 30);
});

test("getUsageByTag counts errors separately from successes", async () => {
  await insertLog({ id: "err-1", tag: "flaky", status: 500 });
  await insertLog({ id: "err-2", tag: "flaky", status: 200 });

  const row = getUsageByTag({}).find((r) => r.tag === "flaky");
  assert.equal(row?.requests, 2);
  assert.equal(row?.errors, 1);
});

test("getUsageByTag can additionally group by a metadata key", async () => {
  await insertLog({ id: "grp-1", tag: "api", metadata: { environment: "prod" } });
  await insertLog({ id: "grp-2", tag: "api", metadata: { environment: "prod" } });
  await insertLog({ id: "grp-3", tag: "api", metadata: { environment: "dev" } });

  const rows = getUsageByTag({ metadataKey: "environment" }).filter((r) => r.tag === "api");
  const prod = rows.find((r) => r.metadataValue === "prod");
  const dev = rows.find((r) => r.metadataValue === "dev");
  assert.equal(prod?.requests, 2);
  assert.equal(dev?.requests, 1);
});

test("an oversized metadata payload is rejected at write time, not stored raw", async () => {
  const huge: Record<string, string> = {};
  for (let i = 0; i < 200; i += 1) huge[`key_${i}`] = "v".repeat(300);
  await insertLog({ id: "huge-1", tag: "bulky", metadata: huge });

  const db = getDbInstance();
  const row = db.prepare("SELECT metadata FROM call_logs WHERE id = ?").get("huge-1") as {
    metadata: string | null;
  };
  assert.equal(row.metadata, null, "oversized metadata must degrade to NULL, not bloat the row");
});
