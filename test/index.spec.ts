import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { scrubPii } from "../src/scrub";

describe("pistack-ops Telemetry, Friction & Self-Healing Spine", () => {
  it("serves /beacon.js with PiStackOps client hooks", async () => {
    const res = await SELF.fetch("https://ops.preps.in/beacon.js", {
      headers: { Origin: "https://clearinvoice.preps.in" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://clearinvoice.preps.in");
    expect(await res.text()).toContain("window.PiStackOps");
  });

  it("scrubs PII, deduplicates runtime error groups, and resolves fixed fingerprints", async () => {
    const ingest1 = await SELF.fetch("https://ops.preps.in/v1/ingest", {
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
    await SELF.fetch("https://ops.preps.in/v1/ingest", {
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

    const digestRes = await SELF.fetch("https://ops.preps.in/v1/digest");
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
    const resolveRes = await SELF.fetch("https://ops.preps.in/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "clearinvoice-eu", fingerprint }),
    });
    expect(resolveRes.status).toBe(200);

    const afterDigest = (await (await SELF.fetch("https://ops.preps.in/v1/digest")).json()) as typeof digest;
    expect(afterDigest.apps.find((a) => a.app === "clearinvoice-eu")!.openErrors).toHaveLength(0);
  });

  it("preserves Polar webhook rule names in the digest", async () => {
    const ingest = await SELF.fetch("https://ops.preps.in/v1/ingest", {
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

    const response = await SELF.fetch("https://ops.preps.in/v1/digest?days=1");
    expect(response.status).toBe(200);
    const digest = (await response.json()) as {
      apps: Array<{ app: string; topFriction: Array<{ rule_key: string }> }>;
    };
    const app = digest.apps.find((a) => a.app === "agentready");
    const ruleKey = "/api/webhooks/polar::polar_webhook_invalid_signature";
    expect(app?.topFriction.map((f) => f.rule_key)).toContain(ruleKey);

    // The worker shares agentready friction groups across tests.
    const cleanup = await SELF.fetch("https://ops.preps.in/v1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "agentready", ruleKey }),
    });
    expect(cleanup.status).toBe(200);
  });

  it.each(["polar_oat_1234567890", "polar_cl_abcdef12345", "sk_live_abcdef12345"])("redacts %s", (token) => {
    expect(scrubPii(token)).toBe("[REDACTED_KEY]");
  });

  it("resolves only the matching friction group and requires a ruleKey or fingerprint", async () => {
    const app = "agentready";
    const post = (path: string, fields: Record<string, string>) =>
      SELF.fetch(`https://ops.preps.in/v1/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app, ...fields }),
      });
    const frictionKeys = async () => {
      const response = await SELF.fetch("https://ops.preps.in/v1/digest");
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
    await SELF.fetch("https://ops.preps.in/v1/beacon", {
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
    await SELF.fetch("https://ops.preps.in/v1/beacon", {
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
    await SELF.fetch("https://ops.preps.in/v1/ingest", {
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

    const digest = (await (await SELF.fetch("https://ops.preps.in/v1/digest")).json()) as {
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

    const dash = await SELF.fetch("https://ops.preps.in/dashboard");
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("TALLY_DATE_PARSE");
  });
});
