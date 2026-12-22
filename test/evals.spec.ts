import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { EVAL_STORE, PRICE, RUNS } from "../src/evals";
import type { AppDigest } from "../src/index";

const base = "https://ops.pistacks.com";
const internal = { "X-PiStack-Internal": "1" };
const origin = { Origin: "https://clearpo.pistacks.com" };
const feedback = { app: "clearpo", email: " Buyer@Example.com ", plan: "starter", targetPrice: "$15/mo" };
const run = { app: "clearpo", runId: "run_1", route: "/api/reconcile", durationMs: 420 };
const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const post = (path: string, body: object, headers: Record<string, string> = {}) =>
  SELF.fetch(base + path, { method: "POST", body: JSON.stringify(body), headers });
const get = (path: string) => SELF.fetch(base + path, { headers: internal });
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

it.each([PRICE, RUNS])("requires exact internal header on GET %s", async path => {
  expect((await SELF.fetch(base + path)).status).toBe(401);
  expect((await SELF.fetch(base + path, { headers: { "X-PiStack-Internal": "true" } })).status).toBe(401);
  expect((await list(path)).count).toBe(0);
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

it("deduplicates across aliases per app and limits contact details to internal responses", async () => {
  const key = { "Idempotency-Key": "price:1" };
  const timestamp = ago(1);
  await post("/v1/event", { ...feedback, timestamp, event: "price_feedback",
    note: "Only need 3 POs 4111 1111 1111 1111 Bearer abc123 sk-test123" }, key);
  expect(await (await post(PRICE, feedback, key)).json()).toMatchObject({ deduplicated: true });
  await post(PRICE, { ...feedback, app: "new-app" }, key);
  await post(PRICE, { ...feedback, timestamp: ago(10) });
  const result = await list(PRICE + "?app=clearpo&limit=1&since=" + timestamp);
  expect(result.count).toBe(1);
  expect(result.items[0]).toMatchObject({ ...feedback, ts: timestamp, email: "buyer@example.com" });
  expect(result.items[0].note).toContain("Only need 3 POs");
  expect(result.items[0].note).not.toMatch(/4111|abc123|test123/);
  const path = "/v1/digest?days=7";
  const publicDigest = await (await SELF.fetch(base + path)).text();
  expect(publicDigest).not.toMatch(/buyer@example|Only need|"priceFeedback":/);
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

it("bounds public writes and prunes old feedback", async () => {
  expect((await post(PRICE, { note: "x".repeat(17000) })).status).toBe(413);
  await post(PRICE, { ...feedback, timestamp: ago(181) });
  for (let i = 0; i < 30; i++) await post(PRICE, feedback);
  expect((await post(PRICE, feedback)).status).toBe(429);
  expect((await list(PRICE)).count).toBe(29);
});

it("rejects unauthorized and oversized runs", async () => {
  expect((await post(RUNS, run)).status).toBe(401);
  expect((await post(RUNS, { ...run, inputPayload: "é".repeat(270000) }, internal)).status).toBe(413);
  expect((await post(RUNS, { ...run, runId: "" }, internal)).status).toBe(400);
});

it.each([{ isSample: true }, { route: "/api/sample-run" }, { event: "sample_run" }])("skips samples %#", async flags => {
  const res = await post(RUNS, { ...run, ...flags }, internal);
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ stored: false, skipped: "sample_run" });
  expect((await list(RUNS)).count).toBe(0);
});

it.each([{ isInternal: true }, { isQA: true }, { inputPayload: { meta: { isReplay: true } } },
  { route: "/qa/test" }, { source: "internal" }])("skips internal runs %#", async flags => {
  expect(await (await post(RUNS, { ...run, ...flags }, internal)).json()).toEqual({ stored: false, skipped: "internal_run" });
  expect((await list(RUNS)).count).toBe(0);
});

it("redacts nested secrets and PANs before persistence, preserving ordinary fields", async () => {
  const res = await post(RUNS, { ...run, inputPayload: [{ apiKey: "hidden", Authorization: "hidden",
    password: "hidden", cookie: "hidden", keep: 42, card: 4111111111111111 }],
    outputPayload: { nested: { access_token: "hidden", secret: "hidden", text: "Bearer hidden" } },
    warnings: ["sk-hidden pk_hidden whsec_hidden"], errors: ["4111-1111-1111-1111"] }, internal);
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
  await post(RUNS, { ...run, inputPayload: payload, outputPayload: payload }, internal);
  const item = (await list(RUNS)).items[0];
  expect(item.truncated).toBe(true);
  for (const field of [item.inputPayload, item.outputPayload]) {
    expect(new TextEncoder().encode(JSON.stringify(field)).length).toBeLessThanOrEqual(65536);
  }
});

it("deduplicates per app, filters inclusively, limits newest first and prunes expired rows", async () => {
  const since = ago(2);
  await post(RUNS, { ...run, ts: ago(31), runId: "expired" }, internal);
  await post(RUNS, { ...run, ts: since }, internal);
  expect(await (await post(RUNS, run, internal)).json()).toEqual({ stored: false, deduplicated: true });
  await post(RUNS, { ...run, app: "other", ts: ago(3) }, internal);
  await post(RUNS, { ...run, runId: "latest" }, internal);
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

it("prevents a future timestamp from extending the retention period", async () => {
  await post(RUNS, { ...run, ts: ago(-90) }, internal);
  await runInDurableObject(env.OPS_DO.getByName(EVAL_STORE), (_, state) => {
    const sql = state.storage.sql;
    expect(Number(sql.exec("SELECT expires_at FROM real_runs").one().expires_at)).toBeLessThanOrEqual(Date.now() + 30 * 86400000);
    sql.exec("UPDATE real_runs SET expires_at = 0");
  });
  expect((await list(RUNS)).items).toEqual([]);
});
