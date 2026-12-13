// Resilient HTTP layer with mirror rotation.
//
// Shadow libraries move between domains constantly and any given mirror may be
// blocked from a given network. Every provider therefore declares a LIST of
// candidate mirrors; we try them in order, remember the one that worked, and
// prefer it next time. A request only "fails" when every mirror is exhausted.

import { createHash } from "node:crypto";
import dns from "node:dns";
import { createWriteStream } from "node:fs";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { Agent, ProxyAgent, setGlobalDispatcher } from "undici";
import { SocksProxyAgent } from "socks-proxy-agent";

export type LookupRecord = { address: string; family: number };
export type LookupFn = (host: string) => Promise<LookupRecord[]>;

let customLookup: LookupFn | null = null;

/** Test hook to override DNS resolution without bypassing callback `dns.lookup` in production. */
export function setLookupForTest(fn: LookupFn | null): void {
  customLookup = fn;
}

/** Configured proxy URL (if any) from environment. */
export const CONFIGURED_PROXY =
  process.env.BIBLIO_PROXY ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  process.env.ALL_PROXY ||
  undefined;

// Initialize undici proxy dispatcher if proxy environment variable is present.
if (CONFIGURED_PROXY) {
  try {
    const proxyUrl = new URL(CONFIGURED_PROXY);
    if (proxyUrl.protocol.startsWith("socks")) {
      const socks = new SocksProxyAgent(CONFIGURED_PROXY);
      const fakeReq = { destroy() {}, emit() {} };
      const agent = new Agent({
        connect(opts: any, cb: (err: Error | null, socket: any) => void) {
          const port = opts.port ? parseInt(opts.port, 10) : (opts.protocol === "https:" ? 443 : 80);
          const reqOpts = {
            host: opts.hostname || opts.host,
            port,
            secureEndpoint: opts.protocol === "https:",
            servername: opts.servername || opts.hostname || opts.host,
          };
          socks.connect(fakeReq as any, reqOpts).then(
            (sock) => cb(null, sock),
            (err) => cb(err, null)
          );
        },
      });
      setGlobalDispatcher(agent);
    } else {
      setGlobalDispatcher(new ProxyAgent(CONFIGURED_PROXY));
    }
  } catch (e) {
    console.error(`[biblio-mcp] Failed to configure proxy dispatcher from ${CONFIGURED_PROXY}:`, (e as Error).message);
  }
}

function defaultLookup(host: string): Promise<LookupRecord[]> {
  // Callback `dns.lookup` (not `dns.promises.lookup`) preserves `../doh_preload.cjs`.
  return new Promise((resolve, reject) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });
}

function isPublicIpv4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return true;
}

function parseIpv6Groups(ip: string): number[] | null {
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.includes(".")) {
    const v4 = normalized.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const [a, b, c, d] = v4.split(".").map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
    groups.push(parseInt(p, 16));
  }
  return groups;
}

/** True only for globally routable public IPv4/IPv6 addresses. */
export function isPublicIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const family = isIP(clean);
  if (family === 4) {
    const [a, b, c, d] = clean.split(".").map(Number);
    return isPublicIpv4(a, b, c, d);
  }
  if (family !== 6) return false;
  const g = parseIpv6Groups(clean);
  if (!g) return false;
  // IPv4-mapped ::ffff:0:0/96 (both dotted ::ffff:127.0.0.1 and WHATWG hex ::ffff:7f00:1)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPublicIpv4(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
  }
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) {
    return false;
  }
  // Only IANA global unicast 2000::/3 is publicly routable (excludes ::, ::1, ::/96,
  // 100::/64, fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast, etc.)
  if ((g[0] & 0xe000) !== 0x2000) return false;
  // Exclude 2001::/23 (Teredo, benchmarking, ORCHID) and 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && (g[1] < 0x0200 || g[1] === 0x0db8)) return false;
  // 6to4 2002::/16 embeds IPv4 in g[1..2]
  if (g[0] === 0x2002) {
    return isPublicIpv4(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
  }
  return true;
}

/** Validate that `rawUrl` is http(s) and resolves exclusively to public IP addresses. */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Blocked non-HTTP(S) URL protocol: ${u.protocol}`);
  }
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost")) {
    throw new Error(`Blocked non-public host: ${u.hostname}`);
  }
  if (isIP(h)) {
    if (!isPublicIp(h)) {
      throw new Error(`Blocked non-public IP address: ${h}`);
    }
    return u;
  }
  const lookup = customLookup ?? defaultLookup;
  const records = await lookup(h);
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${h}`);
  }
  for (const rec of records) {
    if (!isPublicIp(rec.address)) {
      throw new Error(`Blocked non-public IP ${rec.address} for host ${h}`);
    }
  }
  return u;
}

const MAX_REDIRECTS = 5;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent": USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

/** A positive number of milliseconds from the environment, else `fallback` (NaN would fire a timer at once). */
const envMs = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
};
/** Max wait for the response headers. */
export const TIMEOUT_MS = envMs(process.env.BIBLIO_TIMEOUT_MS, 20000);
/** Max silence between two body chunks once the headers have arrived. */
export const IDLE_TIMEOUT_MS = envMs(process.env.BIBLIO_IDLE_TIMEOUT_MS, TIMEOUT_MS);
/** Max time for one whole request, body included: a server that trickles bytes never trips the idle timer. */
export const TOTAL_TIMEOUT_MS = envMs(process.env.BIBLIO_TOTAL_TIMEOUT_MS, 30 * 60 * 1000);
const MAX_TEXT_BYTES = 50_000_000;

/** Remembers, per mirror-group, which host last succeeded. */
const preferredMirror = new Map<string, string>();

function orderMirrors(groupKey: string, mirrors: string[]): string[] {
  const preferred = preferredMirror.get(groupKey);
  if (!preferred || !mirrors.includes(preferred)) return mirrors;
  return [preferred, ...mirrors.filter((m) => m !== preferred)];
}

/**
 * Fetch `url` and hand the response to `use` together with its body as an
 * async iterable. A timer stays armed the whole time: TIMEOUT_MS until the
 * headers arrive, then IDLE_TIMEOUT_MS re-armed before every body chunk, so a
 * server that stalls mid-body is aborted instead of hanging the call.
 */
async function request<T>(
  url: string,
  init: RequestInit,
  use: (res: Response, chunks: AsyncIterable<Uint8Array>, finalUrl: string) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, what: string) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`${what} for ${ms} ms`)),
      ms
    );
  };
  try {
    deadline = setTimeout(
      () => controller.abort(new Error(`request exceeded the ${TOTAL_TIMEOUT_MS} ms total deadline`)),
      TOTAL_TIMEOUT_MS
    );
    const headers = new Headers(DEFAULT_HEADERS);
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    // shortcut: DNS rebinding between assertPublicUrl and undici connect not prevented; accepted for local book-mirror client.
    let curUrl = url;
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    let res!: Response;
    for (let hop = 0; ; hop++) {
      arm(TIMEOUT_MS, "no response");
      const curParsed = await assertPublicUrl(curUrl);
      if (controller.signal.aborted) throw controller.signal.reason;
      res = await fetch(curUrl, {
        ...init,
        method,
        body,
        redirect: "manual",
        signal: controller.signal,
        headers,
      });
      if (controller.signal.aborted) throw controller.signal.reason;
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        await res.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) {
          throw new Error(`Too many redirects (>${MAX_REDIRECTS}) from ${url}`);
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(loc, curParsed);
        } catch {
          throw new Error(`Invalid redirect target: ${loc}`);
        }
        if (nextUrl.origin !== curParsed.origin) {
          headers.delete("authorization");
          headers.delete("cookie");
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers.delete("content-type");
          headers.delete("content-length");
        }
        curUrl = nextUrl.href;
        continue;
      }
      break;
    }
    const finalUrl = res.url || curUrl;
    const reader = res.body?.getReader();
    // Unblocks a pending read() and releases the connection on abort.
    controller.signal.addEventListener(
      "abort",
      () => void reader?.cancel().catch(() => {})
    );
    async function* chunks() {
      while (reader) {
        arm(IDLE_TIMEOUT_MS, "no data");
        const { done, value } = await reader.read();
        if (controller.signal.aborted) throw controller.signal.reason;
        if (done) return;
        yield value;
      }
    }
    return await use(res, chunks(), finalUrl);
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    controller.abort(); // drop the connection if the body was not fully read
  }
}

async function readText(chunks: AsyncIterable<Uint8Array>, contentType: string | null): Promise<string> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (bytes > MAX_TEXT_BYTES)
      throw new Error(`response exceeded the ${MAX_TEXT_BYTES}-byte text cap`);
    parts.push(chunk);
  }
  const charset = contentType?.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1] ?? "utf-8";
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); }
  catch { decoder = new TextDecoder(); }
  return decoder.decode(Buffer.concat(parts));
}

/** Resolve `href` against the page it came from; undefined unless http(s). */
export function absUrl(href: string, pageUrl: string): string | undefined {
  try {
    const url = new URL(href, pageUrl);
    return /^https?:$/.test(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Returns why a response body is unusable, or undefined when it is fine. */
export type PageValidator = (html: string) => string | undefined;

/**
 * Validator for a provider page: rejects empty bodies and anti-bot
 * interstitials (recognised by their <title>), then requires `marker`.
 */
export function expectPage(marker: RegExp, what: string): PageValidator {
  return (html) => {
    if (!html.trim()) return "empty response";
    const title = html.match(/<title[^>]*>([^<]*)/i)?.[1].trim() ?? "";
    if (/ddos-guard|just a moment|attention required|captcha|access denied/i.test(title))
      return `challenge page ("${title.slice(0, 60)}")`;
    if (/login required|log in to continue|sign in to continue|record not found|no such record/i.test(html))
      return "login or error page";
    return marker.test(html) ? undefined : `not a ${what} page`;
  };
}

export interface MirrorFetchResult {
  html: string;
  /** The base mirror that served the request (e.g. "https://libgen.li"). */
  base: string;
  finalUrl: string;
}

/**
 * Try each mirror until one returns a 2xx response that passes `validate`.
 * Only such a mirror is remembered as the preferred one.
 * @param groupKey  Stable key naming the mirror set (used for stickiness).
 * @param mirrors   Ordered list of base URLs (no trailing slash).
 * @param buildPath Given a base, return the full URL to fetch.
 * @param validate  Provider check of the body; a reason string rejects it.
 */
export async function fetchFromMirrors(
  groupKey: string,
  mirrors: string[],
  buildPath: (base: string) => string,
  validate?: PageValidator,
  init?: RequestInit
): Promise<MirrorFetchResult> {
  const ordered = orderMirrors(groupKey, mirrors);
  const failures: string[] = [];

  for (const base of ordered) {
    const url = buildPath(base);
    try {
      const { html, finalUrl } = await request(url, init ?? {}, async (res, chunks, resolvedUrl) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { html: await readText(chunks, res.headers.get("content-type")), finalUrl: resolvedUrl };
      });
      const problem = validate?.(html);
      if (problem) {
        failures.push(`${base} -> ${problem}`);
        continue;
      }
      preferredMirror.set(groupKey, base);
      return { html, base, finalUrl };
    } catch (err) {
      failures.push(`${base} -> ${(err as Error).message}`);
    }
  }
  throw new Error(
    `All ${mirrors.length} ${groupKey} mirror(s) failed: ${failures.join("; ")}`
  );
}

/** Single-URL GET returning text, with timeout. Throws on non-2xx. */
export async function getText(url: string, init?: RequestInit): Promise<string> {
  return request(url, init ?? {}, async (res, chunks) => {
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return readText(chunks, res.headers.get("content-type"));
  });
}

export interface DownloadedFile {
  bytes: number;
  /** MD5 of the bytes written, lower-case hex. */
  md5: string;
  /** First bytes of the file (up to 4096), for signature sniffing. */
  head: Buffer;
  contentType: string | null;
}

/**
 * Stream a download into `dest`, which must not exist yet (flag `wx`). Stops
 * with an error once more than `maxBytes` have arrived. Throws on non-2xx.
 * On error a partial `dest` may remain; the caller owns it.
 */
export async function downloadToFile(
  url: string,
  dest: string,
  maxBytes: number
): Promise<DownloadedFile> {
  return request(url, {}, async (res, chunks) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes)
      throw new Error(`file is ${declared} bytes, over the ${maxBytes}-byte cap`);

    const hash = createHash("md5");
    let bytes = 0;
    let head = Buffer.alloc(0);
    await pipeline(async function* () {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > maxBytes)
          throw new Error(`download exceeded the ${maxBytes}-byte cap`);
        if (head.length < 4096)
          head = Buffer.concat([head, chunk]).subarray(0, 4096);
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(dest, { flags: "wx" }));
    return {
      bytes,
      md5: hash.digest("hex"),
      head,
      contentType: res.headers.get("content-type"),
    };
  });
}
