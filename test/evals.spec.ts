import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { EVAL_STORE, PRICE, RUNS } from "../src/evals";
import worker, { type AppDigest } from "../src/index";

const base = "https://ops.pistacks.com";
const admin = { Authorization: "Bearer test-only" };
const ingest = { Authorization: "Bearer test-ingest" };
const internal = { "X-PiStack-Internal": "1" };
const origin = { Origin: "https://clearpo.pistacks.com" };
const feedback = { app: "clearpo", email: " Buyer@Example.biz ", plan: "starter", targetPrice: "$15/mo" };
const run = { app: "clearpo", runId: "run_1", route: "/api/reconcile", durationMs: 420 };
const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const post = (path: string, body: object, headers: Record<string, string> = {}) =>
  SELF.fetch(base + path, { method: "POST", body: JSON.stringify(body), headers });
const get = (path: string) => SELF.fetch(base + path, { headers: admin });
async function list(path: string) {
  const res = await get(path);
  expect(res.status).toBe(200);
  return res.json<{ items: Record<string, unknown>[]; count: number; since?: string }>();
}

afterEach(async () => {
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    state.storage.sql.exec("DELETE FROM feedback_rate; DELETE FROM price_feedback; DELETE FROM real_runs");
  });
});

it.each([PRICE, RUNS])("requires an admin Bearer for GET %s", async path => {
  for (const headers of [{}, internal, ingest, { Authorization: "test-only" },
    { Authorization: "Bearer test-onlx" }, { Authorization: "Bearer test-only-extra" }]) {
    expect((await SELF.fetch(base + path, { headers })).status).toBe(401);
  }
  expect((await list(path)).count).toBe(0);
});

it("accepts only ingest or admin Bearers for real-run writes", async () => {
  for (const headers of [internal, { Authorization: "test-ingest" }, { Authorization: "Bearer test-ingesx" },
    { Authorization: "Bearer test-inges" }, { Authorization: "Bearer test-only, Bearer test-ingest" }]) {
    expect((await post(RUNS, run, headers)).status).toBe(401);
  }
  expect((await list(RUNS)).count).toBe(0);
  for (const [runId, headers] of [["first", ingest], ["second", admin]] as const) {
    const res = await post(RUNS, { ...run, runId }, headers);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ stored: true });
  }
  expect((await list(RUNS)).count).toBe(2);
});

it("fails closed when secrets are missing and permits independently configured writers", async () => {
  const unbound: Env = { OPS_DO: env.OPS_DO, ALLOWED_ORIGIN_DOMAINS: env.ALLOWED_ORIGIN_DOMAINS };
  for (const path of [PRICE, RUNS]) {
    expect((await worker.fetch(new Request(base + path, { headers: admin }), unbound)).status).toBe(401);
  }
  const digest = await worker.fetch(new Request(base + "/v1/digest", { headers: admin }), unbound);
  expect(await digest.json()).not.toHaveProperty("priceFeedback");
  const write = (headers: HeadersInit, bindings: Env) => worker.fetch(new Request(base + RUNS, {
    method: "POST", headers, body: JSON.stringify(run),
  }), bindings);
  expect((await write(ingest, unbound)).status).toBe(401);
  expect((await write(admin, unbound)).status).toBe(401);
  expect((await write(ingest, { ...unbound, OPS_EVAL_INGEST_TOKEN: "test-ingest" })).status).toBe(202);
  expect((await write(admin, { ...unbound, OPS_ADMIN_TOKEN: "test-only" })).status).toBe(202);
});

it.each([PRICE, "/v1/event", "/v1/ingest", "/v1/beacon"])("allows browser feedback on %s", async path => {
  const pre = await SELF.fetch(base + path, { method: "OPTIONS", headers: origin });
  expect(pre.status).toBe(204);
  expect(pre.headers.get("Access-Control-Allow-Headers")).toContain("Idempotency-Key");
  const res = await post(path, { ...feedback, ...(path === PRICE ? {} : { type: "price_feedback" }) }, origin);
  for (const response of [pre, res]) expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin.Origin);
  expect(res.status).toBe(202);
  expect((await list(PRICE)).count).toBe(1);
});

it("deduplicates across aliases per app and limits contact details to admin responses", async () => {
  const key = { "Idempotency-Key": "price:1" };
  const timestamp = ago(1);
  await post("/v1/event", { ...feedback, timestamp, event: "price_feedback",
    note: "Only need 3 POs 4111 1111 1111 1111 Bearer abc123 sk-test123" }, key);
  expect(await (await post(PRICE, feedback, key)).json()).toMatchObject({ deduplicated: true });
  await post(PRICE, { ...feedback, app: "new-app" }, key);
  await post(PRICE, { ...feedback, timestamp: ago(10) });
  const result = await list(PRICE + "?app=clearpo&limit=1&since=" + timestamp);
  expect(result.count).toBe(1);
  expect(result.items[0]).toMatchObject({ ...feedback, ts: timestamp, email: "buyer@example.biz" });
  expect(result.items[0].note).toContain("Only need 3 POs");
  expect(result.items[0].note).not.toMatch(/4111|abc123|test123/);
  const path = "/v1/digest?days=7";
  for (const headers of [{}, internal, ingest, { Authorization: "Bearer test-onlx" }]) {
    const res = await SELF.fetch(base + path, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const publicDigest = await res.text();
    expect(publicDigest).not.toMatch(/buyer@example|Only need|"(priceFeedback|email|note)":/);
    expect(JSON.parse(publicDigest)).toMatchObject({
      totals: { priceFeedbackCount: 2 },
      apps: expect.arrayContaining([expect.objectContaining({ app: "clearpo", priceFeedbackCount: 1 })]),
    });
  }
  const digest = await (await get(path)).json<{ apps: AppDigest[]; totals: { priceFeedbackCount: number }; priceFeedback: object[] }>();
  expect(digest.totals.priceFeedbackCount).toBe(2);
  for (const app of ["clearpo", "new-app"]) expect(digest.apps.find(a => a.app === app)?.priceFeedbackCount).toBe(1);
  expect(digest.priceFeedback).toHaveLength(2);
  expect(digest.priceFeedback).toContainEqual(result.items[0]);
});

it.each([{ app: "Bad" }, { email: "invalid" }, { email: "x".repeat(250) + "@a.com" },
  { note: "x".repeat(1001) }, { plan: 1 }, { targetPrice: "x".repeat(121) }, { timestamp: "yesterday" }
])("rejects invalid feedback %#", async invalid => {
  expect((await post(PRICE, { ...feedback, ...invalid })).status).toBe(400);
});

it("keeps feedback for 180 days from the earlier event time", async () => {
  const timestamp = ago(179);
  await post(PRICE, { ...feedback, timestamp });
  expect((await list(PRICE)).count).toBe(1);
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    const row = state.storage.sql.exec("SELECT expires_at FROM price_feedback").one();
    expect(row.expires_at).toBe(Date.parse(timestamp) + 180 * 86400000);
  });
});

it("bounds public writes and prunes old feedback", async () => {
  expect((await post(PRICE, { note: "x".repeat(17000) })).status).toBe(413);
  await post(PRICE, { ...feedback, timestamp: ago(181) });
  for (let i = 0; i < 29; i++) {
    expect((await post("/v1/event", { ...feedback, event: "price_feedback" })).status).toBe(202);
  }
  expect((await post("/v1/beacon", { ...feedback, type: "price_feedback" })).status).toBe(429);
  expect((await post(PRICE, feedback)).status).toBe(429);
  expect((await list(PRICE)).count).toBe(29);
});

it("rejects unauthorized and oversized runs", async () => {
  expect((await post(RUNS, run)).status).toBe(401);
  expect((await post(RUNS, { ...run, inputPayload: "é".repeat(270000) }, ingest)).status).toBe(413);
  expect((await post(RUNS, { ...run, runId: "" }, ingest)).status).toBe(400);
});

it.each([{ isSample: true }, { route: "/api/sample-run" }, { event: "sample_run" }])("skips samples %#", async flags => {
  const res = await post(RUNS, { ...run, ...flags }, ingest);
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ stored: false, skipped: "sample_run" });
  expect((await list(RUNS)).count).toBe(0);
});

it.each([{ isInternal: true }, { isQA: true }, { inputPayload: { meta: { isReplay: true } } },
  { route: "/qa/test" }, { source: "internal" }])("skips internal runs %#", async flags => {
  expect(await (await post(RUNS, { ...run, ...flags }, ingest)).json()).toEqual({ stored: false, skipped: "internal_run" });
  expect((await list(RUNS)).count).toBe(0);
});

it("redacts nested secrets and PANs before persistence, preserving ordinary fields", async () => {
  const res = await post(RUNS, { ...run, inputPayload: [{ apiKey: "hidden", Authorization: "hidden",
    password: "hidden", cookie: "hidden", keep: 42, card: 4111111111111111 }],
    outputPayload: { nested: { access_token: "hidden", secret: "hidden", text: "Bearer hidden" } },
    warnings: ["sk-hidden pk_hidden whsec_hidden"], errors: ["4111-1111-1111-1111"] }, ingest);
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({ stored: true, app: run.app, runId: run.runId, id: expect.any(Number) });
  const result = await list(RUNS);
  expect(result.items[0]).toMatchObject({ ...run, inputPayload: [{ keep: 42 }], truncated: false });
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    expect(state.storage.sql.exec("SELECT data FROM real_runs").one().data).not.toMatch(/hidden|4111/);
  });
});

it("truncates by UTF-8 bytes and keeps valid JSON", async () => {
  const payload = "é".repeat(40000);
  await post(RUNS, { ...run, inputPayload: payload, outputPayload: payload }, ingest);
  const item = (await list(RUNS)).items[0];
  expect(item.truncated).toBe(true);
  for (const field of [item.inputPayload, item.outputPayload]) {
    expect(new TextEncoder().encode(JSON.stringify(field)).length).toBeLessThanOrEqual(65536);
  }
});

it("deduplicates per app, filters inclusively, limits newest first and prunes expired rows", async () => {
  const since = ago(2);
  await post(RUNS, { ...run, ts: ago(31), runId: "expired" }, ingest);
  await post(RUNS, { ...run, ts: since }, ingest);
  expect(await (await post(RUNS, run, ingest)).json()).toEqual({ stored: false, deduplicated: true });
  await post(RUNS, { ...run, app: "other", ts: ago(3) }, ingest);
  await post(RUNS, { ...run, runId: "latest" }, ingest);
  expect((await list(RUNS + "?limit=1")).items[0].runId).toBe("latest");
  expect((await list(RUNS + "?app=other")).count).toBe(1);
  expect(await list(RUNS + "?since=" + since)).toMatchObject({ count: 2, since });
  for (const query of ["limit=0", "limit=101", "limit=2.5", "since=x", "app=!"]) {
    expect((await get(RUNS + "?" + query)).status).toBe(400);
  }
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM real_runs").one().n).toBe(3);
  });
});

it("caps digest entries independently of totals and withholds details for non-exact headers", async () => {
  for (let i = 0; i < 51; i++) {
    const res = await post(PRICE, feedback, { "CF-Connecting-IP": "192.0.2." + (i + 1) });
    expect(res.status).toBe(202);
  }
  const path = "/v1/digest?days=7";
  const digest = await (await get(path)).json<{ totals: { priceFeedbackCount: number }; priceFeedback: object[] }>();
  expect(digest.totals.priceFeedbackCount).toBe(51);
  expect(digest.priceFeedback).toHaveLength(50);
  const res = await SELF.fetch(base + path, { headers: { "X-PiStack-Internal": "true" } });
  expect(await res.json()).not.toHaveProperty("priceFeedback");
});

it("expires runs at 30 days and removes the expired row on the next write", async () => {
  const ts = ago(30);
  await post(RUNS, { ...run, ts }, ingest);
  expect((await list(RUNS)).count).toBe(0);
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    const row = state.storage.sql.exec("SELECT expires_at FROM real_runs").one();
    expect(row.expires_at).toBe(Date.parse(ts) + 30 * 86400000);
  });
  const res = await post(RUNS, { ...run, ts: ago(29) }, ingest);
  expect(await res.json()).toMatchObject({ stored: true });
  expect((await list(RUNS)).count).toBe(1);
});

it("prevents a future timestamp from extending the retention period", async () => {
  await post(RUNS, { ...run, ts: ago(-90) }, ingest);
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    const sql = state.storage.sql;
    expect(Number(sql.exec("SELECT expires_at FROM real_runs").one().expires_at)).toBeLessThanOrEqual(Date.now() + 30 * 86400000);
    sql.exec("UPDATE real_runs SET expires_at = 0");
  });
  expect((await list(RUNS)).items).toEqual([]);
});

it("reuses expired feedback and run keys beyond the 100-row prune batch", async () => {
  const headers = { "Idempotency-Key": "reuse" };
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    const sql = state.storage.sql;
    const series = "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<205)";
    sql.exec(`${series} INSERT INTO price_feedback (app,email,created_at,expires_at,ts_iso)
      SELECT 'clearpo','old@example.org',0,0,'' FROM n`);
    sql.exec(`${series} INSERT INTO real_runs (app,run_id,expires_at,ts_iso,data)
      SELECT 'clearpo','old-'||i,0,'','{}' FROM n`);
  });
  // Insert the conflicting rows after the backlog, with a later expiry.
  await post(PRICE, { ...feedback, timestamp: ago(181) }, headers);
  await post(RUNS, { ...run, ts: ago(31) }, ingest);
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    for (const table of ["price_feedback", "real_runs"]) {
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n).toBe(106);
    }
  });
  expect(await (await post(PRICE, feedback, headers)).json()).not.toHaveProperty("deduplicated");
  expect(await (await post(RUNS, run, ingest)).json()).toMatchObject({ stored: true });
  expect((await list(PRICE)).count).toBe(1);
  expect((await list(RUNS)).count).toBe(1);
});

it("stores only the scrubbed path for a real run", async () => {
  await post(RUNS, { ...run, route: "/user/alice%40example.org#private?code=abc" }, ingest);
  expect((await list(RUNS)).items[0].route).toBe("/user/[REDACTED_EMAIL]");
});

it("excludes QA feedback from counts while retaining admin records and genuine near matches", async () => {
  const entries = [
    ...["a@foo.bar.invalid", "a@example.com", "b@example.org", "c@example.net",
      "QA@customer.biz", "test@customer.biz", "bot@customer.biz",
      "testing@customer.biz", "robot@customer.biz", "qa+buyer@customer.biz", "a@notexample.org"]
      .map(email => ({ email })),
    ...["For qa VERIFICATION.", "Please Disregard this", "a Synthetic Test", "synthetic testers"].map(note => ({ note })),
  ];
  for (const entry of entries) expect((await post(PRICE, { ...feedback, ...entry })).status).toBe(202);
  expect((await list(PRICE)).items).toHaveLength(entries.length);
  expect(await (await get("/v1/digest")).json()).toMatchObject({
    totals: { priceFeedbackCount: 5 },
    apps: expect.arrayContaining([expect.objectContaining({ app: feedback.app, priceFeedbackCount: 5 })]),
  });
});
