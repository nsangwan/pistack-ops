const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/-]+=*/gi;
const SECRET_RE = /\b(sk|pk|polar(?!_webhook_)|whsec|ghp|apify_api)_[A-Za-z0-9_-]{8,}\b/gi;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const LONG_DIGITS_RE = /\b\d{7,}\b/g;

export function scrubPii(input: string | undefined | null, maxLen = 600): string {
  if (!input) return "";
  // Decode only email candidates for detection. Malformed escapes stay literal.
  if (input.includes("%") && (input.includes("%40") || input.includes("@"))) {
    input = input.replace(/[A-Z0-9._%+@-]+/gi, token => {
      const decoded = token.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      return decoded.match(EMAIL_RE) ? "[REDACTED_EMAIL]" : token;
    });
  }
  return input
    .replace(BEARER_RE, "$1 [REDACTED_TOKEN]")
    .replace(SECRET_RE, "[REDACTED_KEY]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(IBAN_RE, "[REDACTED_IBAN]")
    .replace(LONG_DIGITS_RE, "[REDACTED_NUM]")
    .slice(0, maxLen);
}

export function scrubRoute(route: string | undefined, maxLen = 120): string {
  return scrubPii(route?.split(/[?#]/, 1)[0].trim(), maxLen) || "/";
}

export function scrubConversionRoute(route: string | undefined): string {
  const path = route?.split(/[?#]/, 1)[0].trim() || "/";
  // Decode for detection only. Keep the original path for normal PII scrubbing.
  const probe = path.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  if (/\/:|[{}]|\[(?!REDACTED_(?:EMAIL|KEY|TOKEN|IBAN|NUM)\])[^/\[\]]+\]|<[^/<>]+>|\/\$[\w-]+|\/\*(?:\/|$)/.test(probe)) return "unknown";
  return scrubRoute(path);
}

const BOT_UA_RE =
  /bot|crawl|spider|slurp|bingpreview|headless|curl|wget|python-urllib|pistackverifier|uptimerobot|lighthouse|gtmetrix|facebookexternalhit|twitterbot|linkedinbot|claudebot|gptbot|oai-searchbot|perplexitybot/i;

// HTTP libraries are normal MCP clients, but do not represent browser pageviews.
const PAGEVIEW_AUTOMATION_RE =
  /\b(?:python-requests|python-urllib|go-http-client|playwright|puppeteer|selenium|axios|node-fetch|curl|wget|headlesschrome|scrapy|undici|httpx|httpie|aiohttp|okhttp|postmanruntime|apache-httpclient)\b/i;

export function isAutomatedPageview(userAgent: string | null): boolean {
  return PAGEVIEW_AUTOMATION_RE.test(userAgent ?? "");
}

export function isAutomatedUpgrade(headers: Headers): boolean {
  const ua = headers.get("User-Agent") ?? "";
  return BOT_UA_RE.test(ua) || isAutomatedPageview(ua) || /prefetch|prerender/i.test(ua)
    || ["Sec-Purpose", "Purpose", "X-Moz"].some(name =>
      /\b(?:prefetch|prerender)\b/i.test(headers.get(name) ?? ""));
}

export function classifyBot(userAgent: string | null): boolean {
  if (!userAgent || userAgent.trim().length < 8) return true;
  return BOT_UA_RE.test(userAgent);
}

export function normalizeAppSlug(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,36}$/.test(cleaned)) return null;
  return cleaned;
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

export async function timingSafeMatch(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const a = await crypto.subtle.digest("SHA-256", enc.encode(provided));
  const b = await crypto.subtle.digest("SHA-256", enc.encode(expected));
  return crypto.subtle.timingSafeEqual(a, b);
}
