import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AppDigest } from "../src/index";

const base = "https://ops.pistacks.com";

const postEvent = (path: string, body: object, headers: Record<string, string> = {}) =>
  SELF.fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function readDigest() {
  const response = await SELF.fetch(base + "/v1/digest");
  return response.json<{ apps: AppDigest[]; totals: Record<string, number> }>();
}

describe("event idempotency", () => {
  afterEach(async () => {
    for (const app of ["cleardpp", "cleardora"]) {
      await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
        state.storage.sql.exec("DELETE FROM event_keys; DELETE FROM funnel_daily; DELETE FROM funnel_events");
      });
    }
  });

  const event = { app: "cleardpp", kind: "funnel", stage: "checkout_paid", orderId: "order-123", amountCents: 1200, isBot: false };
  const headers = { "Idempotency-Key": "checkout_paid:order-123" };

  it("counts a paid checkout once per app across retries and concurrent deliveries", async () => {
    const first = await postEvent("/v1/event", event, headers);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ ok: true, app: event.app });
    expect((await readDigest()).totals.paidCheckouts).toBe(1);

    const retry = await postEvent("/v1/event", event, headers);
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ ok: true, deduplicated: true });
    const other = { ...event, app: "cleardora" };
    const responses = await Promise.all([1, 2].map(() => postEvent("/v1/event", other, headers)));
    expect(responses.map(r => r.status)).toEqual([202, 202]);
    const results = await Promise.all(responses.map(r => r.json<{ deduplicated?: boolean }>()));
    expect(results.filter(r => r.deduplicated)).toHaveLength(1);

    const { apps, totals } = await readDigest();
    expect(totals.paidCheckouts).toBe(2);
    for (const app of [event.app, other.app]) {
      expect(apps.find(a => a.app === app)?.humanFunnel.checkout_paid).toBe(1);
      expect(await env.OPS_DO.getByName(app).recentFunnel("2000-01-01", 10)).toHaveLength(1);
    }
  });

  it("counts every unkeyed delivery", async () => {
    for (let i = 0; i < 2; i++) {
      const response = await postEvent("/v1/event", event);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true, app: event.app });
    }
    expect((await readDigest()).totals.paidCheckouts).toBe(2);
  });

  it("shares keys across aliases, prefers the header and expires after 30 days", async () => {
    const key = headers["Idempotency-Key"];
    await postEvent("/v1/event", { ...event, eventId: "other" }, headers);
    for (const [path, field] of [["ingest", "idempotencyKey"], ["beacon", "eventId"]]) {
      const response = await postEvent("/v1/" + path, { ...event, [field]: key });
      expect(await response.json()).toMatchObject({ deduplicated: true });
    }
    await runInDurableObject(env.OPS_DO.getByName(event.app), (_, state) => {
      state.storage.sql.exec("UPDATE event_keys SET created_at = ?", Date.now() - 31 * 86400000);
    });
    expect((await postEvent("/v1/event", event, headers)).status).toBe(202);
    expect((await readDigest()).totals.paidCheckouts).toBe(2);
  });

  it("does not report an unstored error fingerprint on a cross-kind retry", async () => {
    await postEvent("/v1/event", event, headers);
    const retry = await postEvent("/v1/event", { app: event.app, kind: "error" }, headers);
    expect(await retry.json()).toEqual({ ok: true, app: event.app, deduplicated: true });
    expect((await readDigest()).apps.find(a => a.app === event.app)?.openErrors).toEqual([]);
  });

  it("rolls back the key and daily increment if the raw funnel insert fails", async () => {
    const stub = env.OPS_DO.getByName(event.app);
    const payload = { kind: "funnel" as const, stage: event.stage, qualifiedPaid: true, route: "/", isBot: false, isInternal: false };
    await stub.recordEvent(payload);
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec("CREATE UNIQUE INDEX force_failure ON funnel_events(stage)");
      try {
        await expect(instance.recordEvent(payload, "retry")).rejects.toThrow(/UNIQUE/);
      } finally {
        state.storage.sql.exec("DROP INDEX force_failure");
      }
    });
    expect((await readDigest()).totals.paidCheckouts).toBe(1);
    expect(await stub.recordEvent(payload, "retry")).toEqual({ ok: true });
    expect((await readDigest()).totals.paidCheckouts).toBe(2);
  });

  it("rejects malformed keys before recording the event", async () => {
    for (const key of ["", "two words", "a".repeat(256)]) {
      expect((await postEvent("/v1/event", event, { "Idempotency-Key": key })).status).toBe(400);
    }
    expect((await postEvent("/v1/event", { ...event, eventId: {} })).status).toBe(400);
    expect((await readDigest()).totals.paidCheckouts).toBe(0);
  });
});
