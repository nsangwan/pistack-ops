import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AppDigest } from "../src/index";
import { mcpLabels, trackCheckout } from "../src/hygiene";
import { scrubPii } from "../src/scrub";

const base = "https://ops.pistacks.com";

describe.each([base, "https://ops.preps.in"])("CORS on %s", (host) => {
  it.each([
    "https://pistacks.com",
    "https://clearinvoice.pistacks.com",
    "https://clearfiduciary.pistacks.com",
    "https://cleardraw.pistacks.com",
    "https://clearepr.pistacks.com",
    "https://clearspa.pistacks.com",
    "https://preps.in",
    "https://clearinvoice.preps.in",
  ])("echoes %s for credentialed requests", async (origin) => {
    const headers = { Origin: origin };
    const preflight = await SELF.fetch(host + "/v1/beacon", {
      method: "OPTIONS",
      headers: { ...headers, "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(204);
    const script = await SELF.fetch(host + "/beacon.js", { headers });
    for (const res of [preflight, script]) {
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(res.headers.get("Vary")).toBe("Origin");
    }
  });

  it.each([
    "https://evil-pistacks.com",
    "https://pistacks.com.example.org",
    "https://evilpreps.in",
    "http://clearinvoice.pistacks.com",
    "null",
  ])("denies CORS for %s", async (origin) => {
    const res = await SELF.fetch(host + "/v1/beacon", { method: "OPTIONS", headers: { Origin: origin } });
    expect(res.headers.has("Access-Control-Allow-Origin")).toBe(false);
  });
});

describe("pistack-ops Telemetry, Friction & Self-Healing Spine", () => {
  it("serves /beacon.js with PiStackOps client hooks", async () => {
    const res = await SELF.fetch(`${base}/beacon.js`, {
      headers: { Origin: "https://clearinvoice.preps.in" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://clearinvoice.preps.in");
    const script = await res.text();
    expect(script).toContain("window.PiStackOps");
    expect(script.match(/explicitStage === '[a-z_]+'/g)).toEqual([
      "explicitStage === 'lead_intent'",
      "explicitStage === 'proof_click'",
      "explicitStage === 'upgrade_click'",
    ]);
    expect(script).toContain("https://ops.pistacks.com/v1/beacon");
  });

  it("scrubs PII, deduplicates runtime error groups, and resolves fixed fingerprints", async () => {
    const ingest1 = await SELF.fetch(`${base}/v1/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app: "clearinvoice-eu",
        kind: "error",
        route: "/api/v1/compile",
        errorName: "TypeError",
        message: "Failed parsing VAT for buyer cfo@acme-gmbh.de with IBAN DE89370400440532013000",
        stack: "at compileCii (src/compiler.ts:88:12) Bearer secret_tok_123456789",
        isBot: false,
      }),
    });
    expect(ingest1.status).toBe(202);
    const { fingerprint } = (await ingest1.json()) as { fingerprint: string };
    expect(fingerprint).toHaveLength(24);

    // Duplicate error increments count
    await SELF.fetch(`${base}/v1/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app: "clearinvoice-eu",
        kind: "error",
        route: "/api/v1/compile",
        errorName: "TypeError",
        message: "Failed parsing VAT for buyer cfo@acme-gmbh.de with IBAN DE89370400440532013000",
        isBot: false,
      }),
    });

    const digestRes = await SELF.fetch(`${base}/v1/digest`);
    expect(digestRes.status).toBe(200);
    const digest = (await digestRes.json()) as {
      totals: { openErrorGroups: number };
      apps: Array<{ app: string; openErrors: Array<{ fingerprint: string; message: string; sample_stack: string; count: number }> }>;
    };
    const appDigest = digest.apps.find((a) => a.app === "clearinvoice-eu")!;
    expect(appDigest.openErrors).toHaveLength(1);
    expect(appDigest.openErrors[0].count).toBe(2);
    expect(appDigest.openErrors[0].message).toContain("[REDACTED_EMAIL]");
    expect(appDigest.openErrors[0].message).toContain("[REDACTED_IBAN]");
    expect(appDigest.openErrors[0].sample_stack).toContain("[REDACTED_TOKEN]");

    // Resolve the error after self-healing fix
    const resolveRes = await SELF.fetch(`${base}/v1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-only" },
      body: JSON.stringify({ app: "clearinvoice-eu", fingerprint }),
    });
    expect(resolveRes.status).toBe(200);

    const afterDigest = (await (await SELF.fetch(`${base}/v1/digest`)).json()) as typeof digest;
    expect(afterDigest.apps.find((a) => a.app === "clearinvoice-eu")!.openErrors).toHaveLength(0);
  });

  it("preserves Polar webhook rule names in the digest", async () => {
    const ingest = await SELF.fetch(`${base}/v1/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app: "agentready",
        kind: "friction",
        route: "/api/webhooks/polar",
        category: "billing",
        rule: "polar_webhook_invalid_signature",
        message: "Invalid Polar webhook HMAC signature.",
      }),
    });
    expect(ingest.status).toBe(202);

    const response = await SELF.fetch(`${base}/v1/digest?days=1`);
    expect(response.status).toBe(200);
    const digest = (await response.json()) as {
      apps: Array<{ app: string; topFriction: Array<{ rule_key: string }> }>;
    };
    const app = digest.apps.find((a) => a.app === "agentready");
    const ruleKey = "/api/webhooks/polar::polar_webhook_invalid_signature";
    expect(app?.topFriction.map((f) => f.rule_key)).toContain(ruleKey);

    // The worker shares agentready friction groups across tests.
    const cleanup = await SELF.fetch(`${base}/v1/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-only" },
      body: JSON.stringify({ app: "agentready", ruleKey }),
    });
    expect(cleanup.status).toBe(200);
  });

  it.each(["polar_oat_1234567890", "polar_cl_abcdef12345", "sk_live_abcdef12345"])("redacts %s", (token) => {
    expect(scrubPii(token)).toBe("[REDACTED_KEY]");
  });

  it("resolves only the matching friction group and rejects an empty action", async () => {
    const app = "agentready";
    const post = (path: string, fields: Record<string, string>) =>
      SELF.fetch(`${base}/v1/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-only" },
        body: JSON.stringify({ app, ...fields }),
      });
    const frictionKeys = async () => {
      const response = await SELF.fetch(`${base}/v1/digest`);
      const digest = (await response.json()) as {
        apps: Array<{ app: string; topFriction: Array<{ rule_key: string }> }>;
      };
      return digest.apps.find((a) => a.app === app)!.topFriction.map((f) => f.rule_key).sort();
    };

    await post("ingest", { kind: "friction", route: "/" });
    await post("ingest", { kind: "friction", route: "/", rule: "other" });
    expect((await post("resolve", {})).status).toBe(400);
    expect(await frictionKeys()).toEqual(["/::general", "/::other"]);

    const response = await post("resolve", { ruleKey: "/::general" });
    expect(response.status).toBe(200);
    expect(await frictionKeys()).toEqual(["/::other"]);
  });

  it("separates human funnel conversions from bot hits and tracks verifier friction", async () => {
    // Human pageview from Google
    await SELF.fetch(`${base}/v1/beacon`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        app: "clearrecon",
        kind: "funnel",
        stage: "pageview",
        route: "/tally-vendor-reconciliation",
        referrer: "https://www.google.com/search?q=tally+reconciliation",
      }),
    });

    // Bot hit
    await SELF.fetch(`${base}/v1/beacon`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)",
      },
      body: JSON.stringify({
        app: "clearrecon",
        kind: "funnel",
        stage: "pageview",
        route: "/tally-vendor-reconciliation",
      }),
    });

    // Contextual verifier friction
    await SELF.fetch(`${base}/v1/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app: "clearrecon",
        kind: "friction",
        route: "/api/reconcile",
        category: "verifier_fail",
        rule: "TALLY_DATE_PARSE",
        message: "Unrecognized fiscal year header format in uploaded ledger CSV",
      }),
    });

    const digest = (await (await SELF.fetch(`${base}/v1/digest`)).json()) as {
      apps: Array<{
        app: string;
        humanFunnel: Record<string, number>;
        botHits: number;
        topReferrers: Array<{ host: string; count: number }>;
        topFriction: Array<{ rule_key: string; count: number }>;
      }>;
    };
    const cr = digest.apps.find((a) => a.app === "clearrecon")!;
    expect(cr.humanFunnel.pageview).toBe(1);
    expect(cr.botHits).toBe(1);
    expect(cr.topReferrers[0].host).toBe("www.google.com");
    expect(cr.topFriction[0].rule_key).toContain("TALLY_DATE_PARSE");

    const dash = await SELF.fetch(`${base}/dashboard`);
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("TALLY_DATE_PARSE");
  });
});

const postEvent = (path: string, body: object, headers: Record<string, string> = {}) =>
  SELF.fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function readDigest(app?: string) {
  const response = await SELF.fetch(base + "/v1/digest" + (app ? "?app=" + app : ""));
  return response.json<{ apps: AppDigest[]; totals: Record<string, number> }>();
}

it("counts funnel posts to /v1/event in the default digest", async () => {
  const app = "tailradar";
  const event = { app, kind: "funnel", stage: "real_run" };
  expect((await postEvent("/v1/event", event)).status).toBe(202);
  expect((await postEvent("/v1/event", event, { "User-Agent": "Mozilla/5.0" })).status).toBe(202);
  const { apps } = await readDigest();
  expect(apps.find(row => row.app === app)).toMatchObject({
    botHits: 1,
    humanFunnel: { real_run: 1 },
  });
});

it("tracks shards 22–35 after clearbid in the default digest", async () => {
  const health = await SELF.fetch(base + "/health");
  expect(await health.json()).toMatchObject({ shards: 35 });

  const shards = [
    "clearfiduciary", "cleardraw", "clearepr", "clearspa",
    "prop65-catalog-watch", "subguard-ca", "wageproof", "recallshield", "abatewatch",
    "demurrageguard", "tailradar", "practicepulse", "certvault", "tikappeal",
  ];
  for (const app of shards) {
    const event = { app, kind: "funnel", stage: "sample_run", isBot: false };
    expect((await postEvent("/v1/ingest", event)).status).toBe(202);
  }
  const { apps } = await readDigest();
  expect(apps).toHaveLength(35);
  expect(apps.slice(20).map(a => a.app)).toEqual(["clearbid", ...shards]);
  for (const shard of apps.slice(21)) {
    expect(shard.humanFunnel.sample_run).toBe(1);
  }
});

it.each(["/", "/health", "/beacon.js", "/dashboard", "/v1/digest"])("matches GET headers for HEAD %s", async (path) => {
  const headers = { Origin: "https://agentready.preps.in" };
  const get = await SELF.fetch(base + path, { headers });
  const head = await SELF.fetch(base + path, { method: "HEAD", headers });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(get.headers));
});

it.each([
  ["proof_click", "proofClicks"],
  ["own_data_compile_success", "ownDataCompileSuccesses"],
  ["lead_intent", "leadIntents"],
  ["upgrade_click", "upgradeClicks"],
  ["checkout_paid", "paidCheckouts"],
  ["sample_run", "sampleRuns"],
  ["real_run", "humanToolRuns"],
  ["own_data_success", "ownDataSuccesses"],
] as const)("counts %s only in %s", async (stage, metric) => {
  const { totals, apps } = await readDigest();
  const event = { app: "agentready", kind: "funnel", stage, isBot: false, orderId: "order", amountCents: 1200 };
  const funnel = apps.find(a => a.app === event.app)!.humanFunnel;
  expect((await postEvent("/v1/ingest", event)).status).toBe(202);
  const after = await readDigest();
  expect(after.totals).toEqual({ ...totals, [metric]: totals[metric] + 1 });
  expect(after.apps.find(a => a.app === event.app)?.humanFunnel).toEqual({ ...funnel, [stage]: (funnel[stage] || 0) + 1 });
});

it("ranks human conversions by stage and route across referrers, excluding runs", async () => {
  const app = "pistack-site";
  const audit = "/services/billing-leakage-audit";
  const dashboard = "/services/excel-sales-dashboard";
  for (const [stage, route, referrer] of [
    ["upgrade_click", dashboard],
    ["upgrade_click", audit],
    ["proof_click", audit],
    ["proof_click", audit],
    ["proof_click", audit, "https://search.example/"],
    ["lead_intent", dashboard],
    ["lead_intent", dashboard],
    ["own_data_success", "/setup"],
    ["own_data_compile_success", "/setup"],
    ["checkout_paid", "/white-label"],
    ["sample_run", "/samples/freshbooks"],
    ["real_run", "/setup"],
  ]) {
    const event = { app, kind: "funnel", stage, route, referrer, isBot: false, orderId: "order", amountCents: 1200 };
    expect((await postEvent("/v1/ingest", event)).status).toBe(202);
  }
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.topConversionRoutes).toMatchObject([
    { stage: "proof_click", route: audit, count: 3 },
    { stage: "lead_intent", route: dashboard, count: 2 },
    { stage: "checkout_paid", route: "/white-label", count: 1 },
    { stage: "own_data_compile_success", route: "/setup", count: 1 },
    { stage: "own_data_success", route: "/setup", count: 1 },
    { stage: "upgrade_click", route: audit, count: 1 },
    { stage: "upgrade_click", route: dashboard, count: 1 },
  ]);
  expect(digest.topPageRoutes).toEqual([]);
  expect(digest.humanFunnel).toMatchObject({ sample_run: 1, real_run: 1, upgrade_click: 2 });
});

it("groups only human runs by stage and scrubbed route across referrers", async () => {
  const app = "clearsync-importer";
  const event = { app, kind: "funnel", isBot: false };
  for (const [stage, route, referrer] of [
    ["sample_run", "/api/v1/map"],
    ["real_run", "/api/v1/validate"],
    ["real_run", "/api/v1/map"],
    ["real_run", "/api/v1/map"],
    ["real_run", " /api/v1/map ", "https://search.example/"],
    ["mcp_call", "/mcp"],
    ["mcp_call", "/mcp", "https://search.example/"],
    ["sample_run", "/sample/12345678"],
    ["sample_run", "/sample/87654321"],
    ["pageview", "/api/v1/map"],
    ["own_data_success", "/api/v1/map"],
    ["upgrade_click", "/api/v1/map"],
  ]) {
    expect((await postEvent("/v1/ingest", { ...event, stage, route, referrer })).status).toBe(202);
  }
  for (const stage of ["real_run", "sample_run", "mcp_call"]) {
    await postEvent("/v1/ingest", { ...event, stage, route: "/api/v1/map", isBot: true });
    await postEvent("/v1/ingest", { ...event, stage, route: "/mcp" }, { "X-PiStack-Internal": "1" });
  }
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.botHits).toBe(3);
  expect(digest.internalHits).toBe(3);
  expect(digest.topRunRoutes).toMatchObject([
    { stage: "real_run", route: "/api/v1/map", count: 3 },
    { stage: "mcp_call", route: "/mcp", count: 2 },
    { stage: "sample_run", route: "/sample/[REDACTED_NUM]", count: 2 },
    { stage: "real_run", route: "/api/v1/validate", count: 1 },
    { stage: "sample_run", route: "/api/v1/map", count: 1 },
  ]);
});

it("caps run routes at ten across stages and breaks ties by stage then route", async () => {
  const app = "clearintake-monday";
  const event = { app, kind: "funnel", isBot: false };
  const routes = Array.from("abcdefghijk", letter => "/" + letter);
  for (const route of [...routes].reverse()) {
    await postEvent("/v1/ingest", { ...event, stage: "real_run", route });
  }
  await postEvent("/v1/ingest", { ...event, stage: "mcp_call", route: "/mcp" });
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.topRunRoutes).toMatchObject([
    { stage: "mcp_call", route: "/mcp", count: 1 },
    ...routes.slice(0, 9).map(route => ({ stage: "real_run", route, count: 1 })),
  ]);
  expect(digest.humanFunnel).toEqual({ real_run: 11, mcp_call: 1 });
});

it("combines human pageviews across referrers and groups blank routes under /", async () => {
  const app = "clearsheet-mcp";
  const event = { app, kind: "funnel", stage: "pageview", isBot: false };
  for (const route of ["/setup", "/setup", "", "   ", "/white-label", "/samples/freshbooks"]) {
    await postEvent("/v1/beacon", { ...event, route });
  }
  await postEvent("/v1/beacon", { ...event, route: "/setup", referrer: "https://search.example/" });
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.topPageRoutes).toEqual([
    { route: "/setup", count: 3 },
    { route: "/", count: 2 },
    { route: "/samples/freshbooks", count: 1 },
    { route: "/white-label", count: 1 },
  ]);
  expect(digest.topConversionRoutes).toEqual([]);
});

it("limits tied route rankings to 12 conversions and 10 pages without truncating the funnel", async () => {
  const app = "clearapprove-monday";
  const routes = Array.from("abcdefghijklm", letter => "/" + letter);
  for (const route of [...routes].reverse()) {
    for (const stage of ["pageview", "lead_intent"]) {
      await postEvent("/v1/ingest", { app, kind: "funnel", stage, route, isBot: false });
    }
  }
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.topConversionRoutes.map(row => row.route)).toEqual(routes.slice(0, 12));
  expect(digest.topPageRoutes.map(row => row.route)).toEqual(routes.slice(0, 10));
  expect(digest.humanFunnel).toEqual({ pageview: 13, lead_intent: 13 });
});

it.each(["pageview", "own_data_success", "own_data_compile_success", "proof_click"])("excludes internal and bot %s from human counts", async stage => {
  const { totals, apps } = await readDigest();
  const event = { app: "agentready", kind: "funnel", stage };
  const before = apps.find(a => a.app === event.app)!;
  await postEvent("/v1/beacon", event, { "X-PiStack-Internal": "1" });
  await postEvent("/v1/beacon", { ...event, isInternal: true });
  await postEvent("/v1/beacon", event, { "User-Agent": "GPTBot/1.2" });
  const after = await readDigest();
  expect(after.totals).toEqual(totals);
  expect(after.apps.find(a => a.app === event.app)).toEqual({
    ...before, internalHits: before.internalHits + 2, botHits: before.botHits + 1,
    directPageviews: { ...before.directPageviews, bot: before.directPageviews.bot + Number(stage === "pageview") },
  });
});

it("separates funnel stages in the dashboard summary and app row", async () => {
  const app = "clearcast-monday";
  const before = await readDigest();
  for (const stage of [
    "real_run", "own_data_success", "own_data_success", "own_data_compile_success",
    "sample_run", "sample_run", "sample_run", "mcp_call", "proof_click", "lead_intent", "lead_intent",
  ]) {
    await postEvent("/v1/beacon", { app, kind: "funnel", stage, isBot: false });
  }
  const html = await (await SELF.fetch(base + "/dashboard")).text();
  expect(html).toContain(`<strong>${before.totals.humanToolRuns + 1}</strong><span>Real Own-Data Runs`);
  expect(html).toContain(`<strong>${before.totals.ownDataSuccesses + 2}</strong><span>Own-Data Successes</span>`);
  expect(html).toContain("<th>Own-Data Successes <code>(own_data_success)</code></th>");
  expect(html).toContain(`<strong>${before.totals.ownDataCompileSuccesses + 1}</strong><span>Compile Successes</span>`);
  expect(html).toContain("<th>Compile Successes <code>(own_data_compile_success)</code></th>");
  expect(html).toContain(`<strong>${before.totals.proofClicks + 1}</strong><span>Proof Clicks</span>`);
  expect(html).toContain("<th>Proof Clicks <code>(proof_click)</code></th>");
  expect(html).toContain(`<strong>${before.totals.sampleRuns + 3}</strong><span>Sample Runs`);
  expect(html).toContain(`<strong>${before.totals.leadIntents + 2}</strong><span>Lead Intents</span>`);
  expect(html).toMatch(/<th>Lead Intents<\/th>\s*<th>Upgrade Clicks<\/th>\s*<th>Paid Checkouts<\/th>/);
  const row = html.split('<th scope="row">clearcast-monday</th>')[1].split("</tr>")[0];
  expect(Array.from(row.matchAll(/<td>(\d+)<\/td>/g), match => Number(match[1])))
    .toEqual([0, 0, 0, 1, 2, 1, 3, 1, 1, 2, 0, 0, 0]);
});

it("keeps smoke events out of human totals, referrals, bots and issue queues", async () => {
  const app = "cleardpp";
  const before = await readDigest();
  const headers = { "X-PiStack-Internal": "1" };
  const event = { app, kind: "funnel", isBot: false, referrer: "https://smoke.example/" };
  for (const stage of ["pageview", "sample_run", "real_run", "own_data_success", "mcp_call", "upgrade_click", "checkout_paid"]) {
    expect((await postEvent("/v1/ingest", { ...event, stage }, headers)).status).toBe(202);
  }
  for (const path of ["/v1/ingest", "/v1/beacon"]) {
    await postEvent(path + "?internal=1", { ...event, stage: "real_run", isInternal: false });
  }
  await postEvent("/v1/ingest", { ...event, isBot: true }, { "X-PiStack-Internal": "true" });
  await postEvent("/v1/ingest", { ...event, isInternal: true });
  await postEvent("/v1/beacon", { ...event, isInternal: true });
  for (const kind of ["error", "friction"]) {
    expect((await postEvent("/v1/ingest", { app, kind }, headers)).status).toBe(202);
    expect((await postEvent("/v1/beacon", { app, kind, isInternal: true })).status).toBe(202);
  }
  const after = await readDigest();
  expect(after.totals).toEqual(before.totals);
  expect(after.apps.find(a => a.app === app)).toEqual({
    app, mcpSummary: [], mcpToolCalls: 0, mcpDiscoveryCalls: 0, unverifiedCheckoutEvents: 0, directPageviews: { human: 0, bot: 0 }, priceFeedbackCount: 0, internalHits: 12, botHits: 0, humanFunnel: {}, topReferrers: [], openErrors: [], topFriction: [],
    topConversionRoutes: [], topRunRoutes: [], topPageRoutes: [],
  });
});

async function runBeacon(webdriver = false, search = "", stored: string | null = null) {
  const script = await (await SELF.fetch(base + "/beacon.js")).text();
  const sent: Blob[] = [];
  const run = new Function("navigator", "location", "localStorage", "document", "window", script);
  let onClick: (event: object) => void;
  const document = {
    querySelector: () => null,
    addEventListener(type: string, listener: typeof onClick) {
      if (type === "click") onClick = listener;
    },
  };
  run(
    { webdriver, sendBeacon: (_: string, blob: Blob) => sent.push(blob) },
    { hostname: "agentready.preps.in", pathname: "/", search },
    { getItem: (key: string) => key === "pistack_internal" ? stored : null },
    document,
    { addEventListener() {} }
  );
  function click(attributes: Record<string, string>) {
    const element = {
      getAttribute: (name: string) => attributes[name] ?? null,
      hasAttribute: (name: string) => name in attributes,
    };
    onClick({ target: { closest: () => element } });
  }
  return { sent, click };
}

it("prioritizes lead markers over checkout links and explicit upgrades", async () => {
  const { sent, click } = await runBeacon();
  click({ "data-ops-stage": "lead_intent", href: "https://buy.polar.sh/checkout", "data-ops-context": "x".repeat(125) });
  click({ "data-ops-lead": "", "data-ops-stage": "upgrade_click", href: "/scope" });
  const clicks = await Promise.all(sent.slice(1).map(async blob => JSON.parse(await blob.text())));
  expect(clicks).toMatchObject([
    { kind: "funnel", stage: "lead_intent", context: "x".repeat(120) },
    { kind: "funnel", stage: "lead_intent", context: "/scope" },
  ]);
});

it("handles proof clicks after leads and before upgrades, emitting one stage per click", async () => {
  const { sent, click } = await runBeacon();
  click({ "data-ops-stage": "proof_click", href: "https://buy.polar.sh/proof", "data-ops-context": "x".repeat(125) });
  click({ "data-ops-proof": "", "data-ops-upgrade": "", href: "/workbook.xlsx" });
  click({ "data-ops-proof": "", "data-ops-lead": "", href: "/scope" });
  const clicks = await Promise.all(sent.slice(1).map(async blob => JSON.parse(await blob.text())));
  expect(clicks).toMatchObject([
    { kind: "funnel", stage: "proof_click", context: "x".repeat(120) },
    { kind: "funnel", stage: "proof_click", context: "/workbook.xlsx" },
    { kind: "funnel", stage: "lead_intent", context: "/scope" },
  ]);
});

it("tracks explicit upgrades and Polar checkout links while ignoring pricing navigation", async () => {
  const { sent, click } = await runBeacon();
  click({ "data-ops-stage": "upgrade_click", "data-ops-context": "credits:cs5h" });
  click({ href: "https://buy.polar.sh/checkout", "data-ops-context": "x".repeat(125) });
  click({ href: "/pricing" });
  click({ "data-ops-upgrade": "", href: "/plans" });
  click({ "data-ops-stage": "other" });
  const clicks = await Promise.all(sent.slice(1).map(async blob => JSON.parse(await blob.text())));
  expect(clicks).toMatchObject(["credits:cs5h", "x".repeat(120), "/plans"].map(context => ({
    kind: "funnel", stage: "upgrade_click", context,
  })));
});

it.each([
  [true, "", null, true],
  [false, "?internal=1", null, true],
  [false, "", "1", true],
  [false, "?internal=0", null, false],
] as const)("runs beacon with webdriver=%s search=%s storage=%s", async (webdriver, search, stored, expected) => {
  const { sent } = await runBeacon(webdriver, search, stored);
  expect(JSON.parse(await sent[0].text())).toMatchObject({ stage: "pageview", isInternal: expected });
});

it("requires admin auth and clears only the requested app and stage before an exclusive UTC day", async () => {
  const app = "cleardora";
  const stage = "checkout_paid";
  const payload = { app, clearFunnelStage: stage };
  const clear = (extra = {}) => postEvent("/v1/resolve", { ...payload, ...extra }, { Authorization: "Bearer test-only" });
  const today = new Date().toISOString().slice(0, 10);
  for (const fields of [{ app, stage }, { app, stage: "pageview" }, { app: "clearcbam", stage }]) {
    await postEvent("/v1/ingest", { ...fields, kind: "funnel", isBot: false, orderId: "order", amountCents: 1200 });
  }
  expect((await postEvent("/v1/resolve", payload)).status).toBe(401);
  expect((await clear({ beforeDay: "2026-02-30" })).status).toBe(400);
  expect((await clear({ clearFunnelStage: " " })).status).toBe(400);
  expect(await (await clear({ beforeDay: today })).json()).toMatchObject({ deletedRows: 0 });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  expect(await (await clear({ beforeDay: tomorrow })).json()).toMatchObject({ deletedRows: 1 });
  await postEvent("/v1/ingest", { app, stage, kind: "funnel", isBot: false, orderId: "order", amountCents: 1200 });
  expect(await (await clear()).json()).toMatchObject({ resolved: true, deletedRows: 1 });
  const { apps } = await readDigest();
  expect(apps.find(a => a.app === app)?.humanFunnel).toEqual({ pageview: 1 });
  expect(apps.find(a => a.app === "clearcbam")?.humanFunnel).toEqual({ checkout_paid: 1 });
});

it("classifies localhost and 127.0.0.1 origin or referrer hits as internal without polluting human funnels", async () => {
  const before = (await readDigest()).apps.find(a => a.app === "clearrecon");
  const beforeInternal = before?.internalHits ?? 0;
  await postEvent("/v1/ingest", { app: "clearrecon", kind: "funnel", stage: "real_run", referrer: "http://127.0.0.1:8787/", isBot: false });
  await postEvent("/v1/ingest", { app: "clearrecon", kind: "funnel", stage: "own_data_success", isBot: false }, { Origin: "http://localhost:8787" });
  const after = (await readDigest()).apps.find(a => a.app === "clearrecon");
  expect(after?.humanFunnel?.real_run).toBe(before?.humanFunnel?.real_run);
  expect(after?.humanFunnel?.own_data_success).toBe(before?.humanFunnel?.own_data_success);
  expect(after?.internalHits).toBe(beforeInternal + 2);
});

const recent = (query = "", headers = { Authorization: "Bearer test-only" } as Record<string, string>) =>
  SELF.fetch(base + "/v1/recent-funnel" + query, { headers });

it("gates recent events and validates the range and app", async () => {
  expect((await recent("", { "X-PiStack-Internal": "1" })).status).toBe(401);
  expect((await recent("", {})).status).toBe(401);
  expect((await recent("?internal=1", { "X-PiStack-Internal": "true" })).status).toBe(401);
  expect((await recent("", { Authorization: "Bearer test-only" })).status).toBe(200);
  for (const query of ["?days=0", "?days=31", "?limit=201", "?limit=NaN", "?app=unknown"]) {
    expect((await recent(query)).status).toBe(400);
  }
});

it.each([
  ["prop65-catalog-watch", "prop65watch"],
  ["subguard-ca", "subguard"],
  ["wageproof", "wageproof"],
  ["recallshield", "recallshield"],
  ["abatewatch", "abatewatch"],
  ["demurrageguard", "demurrageguard"],
  ["tailradar", "tailradar"],
  ["practicepulse", "practicepulse"],
  ["certvault", "certvault"],
  ["tikappeal", "tikappeal"],

  ["pistack-site", "hub"],
  ["clearsheet-mcp", "clearsheet"],
  ["clearsync-importer", "clearsync"],
])("preserves the canonical referrer for %s and redacts lookalikes", async (app, label) => {
  const host = label + ".pistacks.com";
  for (const referrer of [host, host + ".example.org", "private." + host]) {
    const event = { app, kind: "funnel", stage: "mcp_call", referrer: "https://" + referrer };
    expect((await postEvent("/v1/ingest", event)).status).toBe(202);
  }
  const { events } = await (await recent("?limit=3&app=" + app)).json<{ events: Array<{ referrer_host: string }> }>();
  expect(events.map(event => event.referrer_host).sort()).toEqual(["[redacted]", "[redacted]", host]);
});

it("exposes only safe funnel dimensions and independent internal and bot flags", async () => {
  const app = "clearpo";
  const event = { app, kind: "funnel", isBot: true, isInternal: true, context: "private", country: "ZZ" };
  await postEvent("/v1/ingest", { ...event, stage: "alice@example.org", route: "/users/alice",
    referrer: "https://alice.example.org/private" });
  await postEvent("/v1/beacon", { ...event, route: "/setup?email=alice@example.org#private",
    referrer: "https://user:pass@google.com/path?q=private" });
  await new Promise(resolve => setTimeout(resolve, 10)); // Distinct millisecond across shards.
  await postEvent("/v1/ingest", { ...event, app: "clearcatalog" });
  const res = await recent("?app=clearpo&days=1");
  expect(res.headers.get("Cache-Control")).toContain("no-store");
  const { events } = await res.json<{ events: Array<{ country: string | null }> }>();
  const fields = { app, ts: expect.stringMatching(/^\d{4}-.*Z$/), is_internal: true, is_bot: true,
    country: events[0].country };
  expect(fields.country).not.toBe("ZZ");
  expect(events).toEqual([
    { ...fields, stage: "pageview", route: "/setup", referrer_host: "google.com" },
    { ...fields, stage: "[redacted]", route: "[redacted]", referrer_host: "[redacted]" },
  ]);
  expect(await (await recent("?limit=1")).json()).toMatchObject({ events: [{ app: "clearcatalog" }] });
});

it("scrubs emails from public funnel stage counts, including previously stored stages", async () => {
  const app = "clearpo";
  await postEvent("/v1/event", { app, kind: "funnel", stage: "new@example.org", isBot: false });
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO funnel_daily (day,stage,is_bot,route,referrer_host) VALUES (?, 'old@example.org', 0, '/', 'direct')",
      new Date().toISOString().slice(0, 10)
    );
  });
  const res = await SELF.fetch(base + "/v1/digest?days=7");
  const { apps } = await res.json<{ apps: AppDigest[] }>();
  const counts = apps.find(row => row.app === app)?.humanFunnel;
  expect(counts).toMatchObject({ "[REDACTED_EMAIL]": 2 });
  expect(JSON.stringify(counts)).not.toContain("@example.org");
});

it("matches digest lastSeen to the newest human event across referrers for each stage", async () => {
  const app = "clearlease";
  for (const stage of ["real_run", "own_data_success"]) {
    for (const extra of [{ referrer: "https://google.com" }, {}, { isBot: true }, { isInternal: true }]) {
      await postEvent("/v1/ingest", { app, kind: "funnel", stage, isBot: false, ...extra });
    }
  }
  const { events } = await (await recent("?app=clearlease")).json<{
    events: Array<{ ts: string; stage: string; is_bot: boolean; is_internal: boolean }>;
  }>();
  expect(events).toHaveLength(8);
  expect(events.map(e => e.ts)).toEqual(events.map(e => e.ts).sort().reverse());
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  for (const [row] of [digest.topConversionRoutes, digest.topRunRoutes]) {
    const latest = events.find(e => e.stage === row.stage && !e.is_bot && !e.is_internal)!;
    expect(row.count).toBe(2);
    expect(row.lastSeen).toBe(new Date(latest.ts).toISOString());
  }
  await postEvent("/v1/resolve", { app, clearFunnelStage: "real_run" }, { Authorization: "Bearer test-only" });
  expect(await (await recent("?app=clearlease")).text()).not.toContain("real_run");
});

it("uses UTC day boundaries and leaves timestamps unknown for legacy counts", async () => {
  const app = "cleardeduct";
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO funnel_daily (day,stage,is_bot,route,referrer_host) VALUES (?, 'real_run', 0, '/', 'direct')",
      yesterday
    );
    state.storage.sql.exec(
      "INSERT INTO funnel_events VALUES (?, 'pageview', '/', 'direct', 'IN', 0, 0)",
      yesterday + "T23:59:59.999Z"
    );
  });
  expect(await (await recent("?app=cleardeduct&days=1")).json()).toMatchObject({ events: [] });
  expect(await (await recent("?app=cleardeduct")).json()).toMatchObject({ events: [{ country: "IN" }] });
  const digest = (await readDigest()).apps.find(a => a.app === app)!;
  expect(digest.topRunRoutes).toContainEqual({ stage: "real_run", route: "/", count: 1, lastSeen: null });
});

it("scrubs encoded addresses even beside malformed percent escapes", () => {
  expect(scrubPii("/%zz/%E0%A4%/alice%2Btag%40example%2Eorg")).toBe("/%zz/%E0%A4%/[REDACTED_EMAIL]");
});

it("stores safe routes and merges historical URL variants before ranking all funnel routes", async () => {
  const app = "route-history";
  const stages = ["pageview", "real_run", "upgrade_click"];
  const route = "/user/[REDACTED_EMAIL]";
  for (const stage of stages) {
    const response = await postEvent("/v1/event", {
      app, kind: "funnel", stage, isBot: false, route: "/user/new%40example.org?code=private#fragment",
    });
    expect(response.status).toBe(202);
  }
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT DISTINCT route FROM funnel_daily").toArray()).toEqual([{ route }]);
    for (const stage of stages) {
      sql.exec("INSERT INTO funnel_daily (day,stage,is_bot,route,referrer_host) VALUES (?,?,0,?,'direct')",
        new Date().toISOString().slice(0, 10), stage, "/user/old%40example.org#private");
    }
  });
  const digest = (await readDigest(app)).apps.find(a => a.app === app)!;
  for (const routes of [digest.topConversionRoutes, digest.topRunRoutes, digest.topPageRoutes]) {
    expect(routes).toMatchObject([{ route, count: 2 }]);
  }
});

it("hides legacy error and friction URLs while preserving friction resolution", async () => {
  const app = "friction-history";
  for (const kind of ["error", "friction"]) {
    await postEvent("/v1/event", { app, kind, route: "/setup", message: "failure" });
  }
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    state.storage.sql.exec("UPDATE error_groups SET route = '/setup?private'");
    state.storage.sql.exec("UPDATE friction_events SET route = '/setup#private', rule_key = '/setup#private::general'");
  });
  const digest = (await readDigest(app)).apps.find(a => a.app === app)!;
  expect(digest.openErrors[0].route).toBe("/setup");
  expect(digest.topFriction[0].route).toBe("/setup");
  expect(JSON.stringify(digest)).not.toContain("private");
  await postEvent("/v1/resolve", { app, ruleKey: digest.topFriction[0].rule_key }, { Authorization: "Bearer test-only" });
  expect((await readDigest(app)).apps.find(a => a.app === app)?.topFriction).toEqual([]);
});

it("resolves one literal stage in both tables when public labels coincide", async () => {
  const app = "literal-stage";
  for (const stage of ["one@example.org", "two@example.org"]) {
    await postEvent("/v1/event", { app, kind: "funnel", stage, isBot: false });
  }
  const clear = await postEvent("/v1/resolve", { app, clearFunnelStage: "one@example.org" },
    { Authorization: "Bearer test-only" });
  expect(await clear.json()).toMatchObject({ deletedRows: 1 });
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    for (const table of ["funnel_daily", "funnel_events"]) {
      expect(state.storage.sql.exec(`SELECT stage FROM ${table}`).toArray()).toEqual([{ stage: "two@example.org" }]);
    }
  });
  expect((await readDigest(app)).apps.find(a => a.app === app)?.humanFunnel).toEqual({ "[REDACTED_EMAIL]": 1 });
});

it("moves only the sweeping session's distinct checkout burst and retries to bots", async () => {
  const app = "checkout-test";
  const click = async (plan: string, sessionId = "one", extra = {}) => {
    const res = await postEvent("/v1/event", {
      app, stage: "upgrade_click", kind: "funnel", route: "/checkout/" + plan,
      isBot: false, sessionId, ...extra,
    });
    expect(res.status).toBe(202);
  };
  const digest = async () => (await readDigest(app)).apps.find(d => d.app === app)!;
  await click("a");
  await click("a/?query");
  await click("b");
  await click("c", "another");
  await click("c", "one", { isInternal: true });
  expect((await digest()).humanFunnel.upgrade_click).toBe(4);
  await click("c");
  expect(await digest()).toMatchObject({
    humanFunnel: { upgrade_click: 1 }, botHits: 4, internalHits: 1,
    topConversionRoutes: [{ route: "/checkout/c", count: 1 }],
  });
  const clear = await postEvent("/v1/resolve", { app, clearFunnelStage: "upgrade_click" }, { Authorization: "Bearer test-only" });
  expect(await clear.json()).toMatchObject({ deletedRows: 6 });
  expect((await digest()).humanFunnel).toEqual({});
});

it("finalizes old checkout clicks and includes the exact five second boundary", async () => {
  const app = "checkout-time";
  const stub = env.OPS_DO.getByName(app);
  await runInDurableObject(stub, async (_, state) => {
    const sql = state.storage.sql;
    for (const [ms, plan] of [[0,"b"],[1,"b"],[4500,"c"],[5001,"d"]] as const) {
      const ts = new Date(Date.UTC(2025, 11, 22, 23, 59, 58, ms)).toISOString();
      sql.exec("INSERT INTO funnel_events VALUES (?, 'upgrade_click', '[redacted]', 'direct', NULL, 0, 0)", ts);
      trackCheckout(sql, "same", ts, "/checkout/" + plan, "direct");
    }
    expect(sql.exec("SELECT sum(is_bot) AS n FROM funnel_events").one().n).toBe(3);
  });
  expect(await stub.getDigest(app, "2025-12-22")).toMatchObject({ humanFunnel: { upgrade_click: 1 }, botHits: 3 });
  await runInDurableObject(stub, async (instance, state) => {
    await instance.alarm();
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM checkout_window").one().n).toBe(0);
  });
  expect(await stub.getDigest(app, "2025-12-23")).toMatchObject({ humanFunnel: {}, botHits: 2 });
});

it("accepts portfolio MCP labels only as complete allowlisted names", () => {
  const event = { app: "clearsheet-mcp", kind: "funnel", stage: "mcp_call" } as const;
  for (const tool of [
    "compile_verified_xlsx", "verify_spreadsheet_formulas", "verify_workbook_spec",
    "render_verified_svg_chart", "check_credit_balance", "lookup_cosing_substance",
    "compile_approval_rule", "verify_business_identifiers", "audit_csv_schema_drift",
    "compile_verified_llms_txt", "map_and_compile_einvoice", "validate_dora_roi",
    "validate_gs1_digital_link", "summarize_discrepancies", "compile_monday_formula",
    "check_ca_cslb_license", "lookup_cbam_cn_code_rules", "list_formula_templates",
    "classify_prop65_warning", "scan_storefront_prop65", "search_oag_prop65_notices",
    "calculate_dscr", "verify_batch", "verify_restaurant_invoices", "reconcile_shipment",
    "level_subcontractor_bids", "reconcile_lease_rent_roll", "inspect_catalog_skus",
    "list_sample_estate", "reconcile_draw", "action", "reconcile_spa", "preflight_check",
    "lookup_recall_feed", "get_contest_clock", "audit_dd_invoice", "list_47_40_expirations",
    "get_practice_brief", "check_resale_reciprocity", "triage_ahr_violation",
  ]) {
    expect(mcpLabels({ ...event, toolName: tool.toUpperCase(), clientInfo: { name: "Claude-Code" } }))
      .toEqual({ client: "claude-code", tool });
  }
  for (const value of [
    "tools/list/private", "tools/call", "initialize extra", "192.0.2.1",
    "alice.smith", "alice@example.org", "https://example.org", "private_document",
    "compile_verified_xlsx extra", "x".repeat(65), " ".repeat(65) + "cursor",
  ]) {
    expect(mcpLabels({ ...event, tool_name: value, client_name: value }))
      .toEqual({ client: "unknown", tool: "other" });
    expect(mcpLabels({ ...event, context: JSON.stringify({ tool: value }) }).tool).toBe("other");
  }
});

it("separates automated pageviews from browsers and programmatic MCP calls", async () => {
  const app = "pageview-test";
  const before = await readDigest(app);
  const event = { app, kind: "funnel", stage: "pageview", isBot: false };
  const agents = [
    "python-requests/2.32", "Go-http-client/2.0", "Playwright/1.50", "axios/1.8",
    "node-fetch/3", "curl/8.0", "Wget/1.2", "Mozilla/5.0 HeadlessChrome/130.0",
    "Scrapy/2", "undici", "python-httpx/0.28", "HTTPie/3", "Python-urllib/3",
    "Puppeteer/21", "Selenium/4", "Python/3 aiohttp/3", "okhttp/4", "PostmanRuntime/7", "Apache-HttpClient/5",
  ];
  for (const ua of agents) {
    await postEvent("/v1/event", event, { "User-Agent": ua });
  }
  await postEvent("/v1/event", { app, kind: "funnel" }, { "User-Agent": "python-requests/2" });
  for (const ua of ["Mozilla/5.0 Chrome/130.0 Safari/537.36", "Mozilla/5.0 (iPhone) Version/18 Mobile Safari/604.1"]) {
    await postEvent("/v1/event", { ...event, isBot: undefined }, { "User-Agent": ua });
  }
  await postEvent("/v1/event", event);
  await postEvent("/v1/event", { ...event, stage: "mcp_call", toolName: "compile_verified_xlsx" },
    { "User-Agent": "python-httpx/0.28" });
  const digest = await readDigest(app);
  const shard = digest.apps.find(d => d.app === app)!;
  expect(shard.directPageviews).toEqual({ bot: agents.length + 1, human: 3 });
  expect(digest.totals.humanPageviews - before.totals.humanPageviews).toBe(3);
  expect(shard.mcpSummary).toEqual([{ client: "unknown", tool: "compile_verified_xlsx", count: 1 }]);
});

it("groups MCP discovery calls without exposing untrusted client or tool data", async () => {
  const app = "mcp-discovery";
  const methods = ["initialize", "tools/list", "resources/list", "prompts/list", "ping"];
  for (const toolName of methods) {
    await postEvent("/v1/event", { app, kind: "funnel", stage: "mcp_call", isBot: false,
      clientInfo: { name: "Codex" }, toolName });
  }
  await postEvent("/v1/event", { app, kind: "funnel", stage: "mcp_call", isBot: false,
    clientInfo: { name: "192.0.2.1" }, toolName: "tools/list?email=user@example.org", context: "private prompt" });
  const digest = (await readDigest(app)).apps.find(d => d.app === app)!;
  expect(digest.mcpSummary).toEqual([
    ...methods.map(tool => ({ client: "codex", tool, count: 1 })),
    { client: "unknown", tool: "other", count: 1 },
  ].sort((a, b) => a.client.localeCompare(b.client) || a.tool.localeCompare(b.tool)));
});

it("summarizes only allowlisted MCP labels and accounts for missing and legacy dimensions", async () => {
  const app = "mcp-test";
  await runInDurableObject(env.OPS_DO.getByName(app), (_, state) => {
    state.storage.sql.exec("INSERT INTO funnel_daily(day,stage,is_bot,route,referrer_host) VALUES (?, 'mcp_call',0,'/mcp','direct')",
      new Date().toISOString().slice(0,10));
  });
  for (const extra of [
    { clientInfo: { name: "Cursor" }, context: "tool:compile_approval_rule" },
    { client_name: "cursor", tool_name: "compile_approval_rule" },
    { clientInfo: { name: "private@example.biz" }, toolName: "Bearer secret", context: "private document" },
    { context: "reconcile_vendor_statement" },
    { context: "  " + JSON.stringify({ scope: "global", tool: "audit_domain_agent_readiness" }) },
    { context: "{broken" },
    { clientInfo: null, context: "tool:compile_approval_rule private prompt" },
    { isBot: true }, { isInternal: true },
  ]) {
    await postEvent("/v1/event", { app, kind: "funnel", stage: "mcp_call", isBot: false, ...extra });
  }
  const digest = (await readDigest(app)).apps.find(d => d.app === app)!;
  expect(digest.mcpSummary).toEqual(expect.arrayContaining([
    { client: "cursor", tool: "compile_approval_rule", count: 2 },
    { client: "unknown", tool: "reconcile_vendor_statement", count: 1 },
    { client: "unknown", tool: "audit_domain_agent_readiness", count: 1 },
    { client: "unknown", tool: "unknown", count: 2 },
    { client: "unknown", tool: "other", count: 2 },
  ]));
  expect(JSON.stringify(digest)).not.toMatch(/private|secret/);
});

it("isolates checkout IPs and never treats a shared Worker placeholder as a visitor", async () => {
  const app = "checkout-ip";
  for (const ip of ["192.0.2.9", "2a06:98c0:3600::103"]) {
    for (const plan of ["a", "b", "c"]) {
      await postEvent("/v1/event", {
        app, kind: "funnel", stage: "upgrade_click", route: "/checkout/" + plan, isBot: false,
      }, { "CF-Connecting-IP": ip });
    }
  }
  const digest = (await readDigest(app)).apps.find(d => d.app === app)!;
  expect(digest).toMatchObject({ humanFunnel: { upgrade_click: 3 }, botHits: 3 });
  expect(JSON.stringify(digest)).not.toContain("192.0.2.9");
});

it("catches distributed Polar sweeps while keeping identified and isolated clicks", async () => {
  const app = "polar-test";
  const click = (plan: string, n: number, extra = {}) => postEvent("/v1/ingest", {
    kind: "funnel", app, stage: "upgrade_click", route: "/checkout/" + plan + "?source=pricing",
    context: "checkout_polar_" + plan, ...extra,
  }, { "CF-Connecting-IP": "192.0.2." + n, "User-Agent": "Mozilla/5.0 " + n });
  await click("single", 1);
  await click("team", 2);
  await click("solo", 3, { visitorHash: "buyer" });
  const digest = () => env.OPS_DO.getByName(app).getDigest(app, "2025-01-01");
  expect((await digest()).humanFunnel.upgrade_click).toBe(3);
  await click("solo", 2);
  await click("pack3", 4);
  expect(await digest()).toMatchObject({ humanFunnel: { upgrade_click: 1 }, botHits: 4 });
});

it.each(["visitorHash", "anonymous"])("groups %s sweeps but isolates other buyers", async field => {
  const app = "sweep-" + field.toLowerCase();
  for (const plan of ["a", "b", "c"]) {
    for (const buyer of [false, true]) {
      await postEvent("/v1/event", {
        app, kind: "funnel", stage: "upgrade_click", route: "/checkout/" + plan,
        ...(field === "visitorHash" ? { visitorHash: buyer ? plan : "same" }
          : buyer ? {} : { context: "checkout_polar_" + plan }),
      }, {
        "CF-Connecting-IP": field === "visitorHash" ? "192.0.2." + plan.charCodeAt(0) : "2a06:98c0:3600::103",
        "User-Agent": "Mozilla/5.0",
      });
    }
  }
  expect(await env.OPS_DO.getByName(app).getDigest(app, "2025-01-01"))
    .toMatchObject({ humanFunnel: { upgrade_click: 3 }, botHits: 3 });
});

it("keeps browser retries on one plan and excludes exact-route probes even with isBot false", async () => {
  const app = "probe-test";
  for (const ua of ["curl/8.2", "python-requests/2.32", "Mozilla/5.0"]) {
    for (let i = 0; i < 3; i++) {
      await postEvent("/v1/event", {
        app, kind: "funnel", stage: "upgrade_click", route: "/checkout/pro", sessionId: "same", isBot: false,
      }, { "User-Agent": ua });
    }
  }
  expect(await env.OPS_DO.getByName(app).getDigest(app, "2025-01-01"))
    .toMatchObject({ humanFunnel: { upgrade_click: 3 }, botHits: 6 });
});

it("repairs only a complete direct sweep once, retaining bot and internal counts", async () => {
  const app = "repair-test";
  const stub = env.OPS_DO.getByName(app);
  const times = [0, 1, 2, 3].map(s => "2025-12-22T00:00:0" + s + ".000Z");
  await runInDurableObject(stub, (_, state) => {
    const sql = state.storage.sql;
    for (const [i, ts] of times.entries()) {
      sql.exec("INSERT INTO funnel_events VALUES (?, 'upgrade_click', '[redacted]', 'direct', NULL, 0, 0)", ts);
      sql.exec("INSERT INTO funnel_daily(day,stage,is_bot,route,referrer_host,count,last_seen) VALUES ('2025-12-22','upgrade_click',0,?,'direct',1,?)", "/checkout/" + i, ts);
    }
    for (const flag of [1, 2]) {
      sql.exec("INSERT INTO funnel_daily(day,stage,is_bot,route,referrer_host,count,last_seen) VALUES ('2025-12-22','upgrade_click',?,'/checkout/0','direct',1,?)", flag, times[0]);
    }
  });
  const repair = (checkoutSweep: string[], auth = true) => postEvent("/v1/resolve", { app, checkoutSweep },
    auth ? { Authorization: "Bearer test-only" } : {});
  expect((await repair(times, false)).status).toBe(401);
  expect((await repair([...times, times[0]])).status).toBe(400);
  expect((await repair(times.slice(1))).status).toBe(409);
  expect((await stub.getDigest(app, "2025-12-22")).humanFunnel.upgrade_click).toBe(4);
  expect(await (await repair(times)).json()).toEqual({ ok: true, moved: 4 });
  expect((await repair(times)).status).toBe(409);
  expect(await stub.getDigest(app, "2025-12-22")).toMatchObject({ humanFunnel: {}, botHits: 5, internalHits: 1 });
  expect((await stub.recentFunnel("2025-12-22", 10)).filter(e => e.is_bot)).toHaveLength(4);
});

it("groups conversion templates before checkout tracking and when reading legacy rows", async () => {
  const app = "checkout-templates";
  const stub = env.OPS_DO.getByName(app);
  const routes = ["/checkout/:slug", "/checkout/%3Aslug", "/checkout/[slug]", "/checkout/${plan}", "/checkout/%7Bslug%7D"];
  for (const route of routes) {
    const response = await postEvent("/v1/event", {
      app, kind: "funnel", stage: "upgrade_click", route, sessionId: "one", isBot: false,
    });
    expect(response.status).toBe(202);
  }
  await runInDurableObject(stub, (_, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT route, count FROM funnel_daily").toArray())
      .toEqual([{ route: "unknown", count: routes.length }]);
    sql.exec("INSERT INTO funnel_daily (day,stage,is_bot,route,referrer_host) VALUES (?,?,0,?,'direct')",
      new Date().toISOString().slice(0, 10), "checkout_paid", "/checkout/:slug?private");
  });
  const digest = (await readDigest(app)).apps.find(d => d.app === app)!;
  expect(digest.botHits).toBe(0);
  expect(digest.topConversionRoutes).toMatchObject([
    { stage: "upgrade_click", route: "unknown", count: routes.length },
  ]);
  expect(digest.unverifiedCheckoutEvents).toBe(1);
});

it("separates internal and automated upgrades from genuine browser clicks on any route", async () => {
  const app = "upgrade-hygiene";
  const browser = "Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
  const click = async (ua: string, headers = {}, route = "/pricing", extra = {}) => {
    const response = await postEvent("/v1/beacon", {
      app, kind: "funnel", stage: "upgrade_click", route, ...extra,
    }, { "User-Agent": ua, ...headers });
    expect(response.status).toBe(202);
  };
  const bots = ["Googlebot/2.1", "Mozilla/5.0 HeadlessChrome/130", "Selenium", "curl/8", "Prefetch", "Prerender"];
  for (const ua of bots) await click(ua, {}, "/pricing", { isBot: false });
  await click(browser, { "Sec-Purpose": "prefetch;prerender" }, "/checkout/pro");
  await click(browser, { Purpose: "prefetch" });
  await click("curl/8", { "X-PiStack-Internal": "1" });
  await click(browser, { "X-PiStack-Internal": "1" }, "/checkout/pro");
  await click(browser, { "Sec-Fetch-Site": "cross-site" }, "/checkout/pro?private");
  await click(browser, { "Sec-Fetch-Site": "same-site" });
  const digest = (await readDigest(app)).apps.find(d => d.app === app)!;
  expect(digest).toMatchObject({ internalHits: 2, botHits: bots.length + 2, humanFunnel: { upgrade_click: 2 } });
  expect(digest.topConversionRoutes.map(r => r.route).sort()).toEqual(["/checkout/pro", "/pricing"]);
});

it("splits legacy, unverified and qualified checkouts without publishing evidence", async () => {
  const app = "payment-test";
  const stub = env.OPS_DO.getByName(app);
  const event = { app, kind: "funnel", stage: "checkout_paid", route: "/api/webhooks/polar", isBot: false };
  const evidence = { orderId: "private-order", amountCents: 1200 };
  const before = (await readDigest(app)).totals;
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("INSERT INTO funnel_daily(day,stage,is_bot,route,referrer_host) VALUES (?, 'checkout_paid',0,?,'direct')",
      new Date().toISOString().slice(0, 10), event.route);
  });
  const invalid = [
    {}, { amountCents: 300 }, { orderId: "only" }, { ...evidence, orderId: " " },
    { ...evidence, sandbox: true }, { ...evidence, payload: { test: true } },
    { ...evidence, metadata: { source: "Polar-QA" } }, { ...evidence, synthetic: true },
    { ...evidence, amount: 0 }, { ...evidence, totalAmountCents: -1 },
    { ...evidence, metadata: { total_amount_cents: 0 } }, { ...evidence, amountCents: "100oops" },
    { route: "/" }, { ...evidence, live: false }, { ...evidence, payload: { metadata: { sandbox: true } } },
  ];
  for (const extra of invalid) await postEvent("/v1/event", { ...event, ...extra });
  await postEvent("/v1/event", { ...event, ...evidence }, { "X-PiStack-Internal": "1" });
  await postEvent("/v1/event", { ...event, ...evidence, isBot: true });
  await postEvent("/v1/event", { ...event, ...evidence });
  await postEvent("/v1/event", { ...event, metadata: { order_id: "private-two", total_amount_cents: 990 } });
  await postEvent("/v1/event", { ...event, payload: { order_id: "private-three", totalAmountCents: 500 } });
  const { totals, apps } = await readDigest(app);
  const digest = apps.find(a => a.app === app)!;
  expect(digest).toMatchObject({ humanFunnel: { checkout_paid: 3 }, internalHits: 1, botHits: 1,
    unverifiedCheckoutEvents: invalid.length + 1, topConversionRoutes: [{ stage: "checkout_paid", count: 3 }] });
  expect(totals.paidCheckouts).toBe(before.paidCheckouts + 3);
  expect(totals.unverifiedCheckoutEvents).toBe(before.unverifiedCheckoutEvents + invalid.length + 1);
  expect(JSON.stringify(digest)).not.toContain("private");
  expect((await stub.recentFunnel("2000-01-01", 50)).filter(r => r.stage === "checkout_test")).toHaveLength(invalid.length + 2);
});

it("partitions MCP totals and app counts using trimmed exact methods", async () => {
  const app = "mcp-split";
  const before = (await readDigest(app)).totals;
  const methods = [" Initialize ", "TOOLS/LIST", "ping", "prompts/list", "resources/list",
    "resources/templates/list", "notifications/initialized", "unknown", undefined];
  for (const toolName of [...methods, "compile_verified_xlsx", "tools/list/private"]) {
    await postEvent("/v1/ingest", { app, kind: "funnel", stage: "mcp_call", isBot: false, toolName });
  }
  const { apps, totals } = await readDigest(app);
  expect(apps.find(a => a.app === app)).toMatchObject({ mcpToolCalls: 2, mcpDiscoveryCalls: methods.length });
  expect(totals.mcpDiscoveryCalls).toBe(before.mcpDiscoveryCalls + methods.length);
  expect(totals.mcpToolCalls).toBe(before.mcpToolCalls + 2);
  expect(totals.mcpToolCalls + totals.mcpDiscoveryCalls).toBe(totals.mcpCalls);
});
