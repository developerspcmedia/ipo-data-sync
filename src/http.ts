export interface HttpFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  retryBackoffMs?: number;
  /** Skip retry on HTTP 401/403 (recommended for NSE). */
  skipRetryOnAuthError?: boolean;
}

export interface HttpResponseResult {
  ok: boolean;
  status: number;
  body: string;
  contentType: string;
  error?: string;
  /** True when NSE returned 403/429 and was marked blocked for the remainder of the run. */
  blocked?: boolean;
}

export interface PoliteHttpClientOptions {
  minHostDelayMs?: number;
  nseBaseUrl?: string;
  log?: (line: string) => void;
}

export interface NseBlockedInfo {
  host: string;
  status: number;
}

export const DEFAULT_NSE_BASE_URL = "https://www.nseindia.in";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MIN_HOST_DELAY_MS = 1_000;
const MAX_SAME_HOST_REDIRECTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 307 || status === 308;
}

function isNseBlockedStatus(status: number): boolean {
  return status === 403 || status === 429;
}

/**
 * Resolves the configured NSE base URL (origin only, no trailing slash),
 * defaulting to `https://www.nseindia.in`.
 */
export function resolveNseBaseUrl(raw: string | undefined = process.env.NSE_BASE_URL): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_NSE_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall back to default NSE base URL
  }
  return DEFAULT_NSE_BASE_URL;
}

function extractSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (list.length > 0) return list;
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

type NseSingleRequestOutcome =
  | {
      kind: "response";
      ok: boolean;
      status: number;
      body: string;
      contentType: string;
      host: string;
    }
  | {
      kind: "cross_host_redirect";
      fromOrigin: string;
      toOrigin: string;
      targetUrl: string;
      status: number;
    }
  | {
      kind: "error";
      error: string;
    };

/**
 * Polite per-host HTTP client:
 * - Enforces >= 1000 ms delay between requests to the same host
 * - Realistic browser User-Agent
 * - 10s request timeout via AbortSignal.timeout
 * - 1 retry with backoff (skipping 401/403 when configured)
 * - Per-host cookie jars (never leaking cookies across hosts such as .com -> .in)
 * - Explicit cross-host redirect detection for NSE with one-time warm-up on the new host
 * - Single-run NSE block guard (403/429 emits one `nse_blocked` event and skips all further NSE calls)
 */
export class PoliteHttpClient {
  private readonly minHostDelayMs: number;
  private readonly hostQueue = new Map<string, Promise<void>>();
  private readonly hostLastRequestAt = new Map<string, number>();
  private readonly hostCookieJars = new Map<string, Map<string, string>>();
  private log: (line: string) => void;

  private nseBaseUrl: string;
  private readonly nseWarmedHosts = new Set<string>();
  private nseRedirectWarmupDone = false;
  private nseBlocked = false;
  private nseBlockedLogged = false;
  private nseBlockedInfo: NseBlockedInfo | null = null;
  private nseChain: Promise<void> = Promise.resolve();

  constructor(minHostDelayMsOrOptions: number | PoliteHttpClientOptions = DEFAULT_MIN_HOST_DELAY_MS) {
    if (typeof minHostDelayMsOrOptions === "number") {
      this.minHostDelayMs = minHostDelayMsOrOptions;
      this.nseBaseUrl = resolveNseBaseUrl(process.env.NSE_BASE_URL);
      this.log = console.log;
    } else {
      this.minHostDelayMs = minHostDelayMsOrOptions.minHostDelayMs ?? DEFAULT_MIN_HOST_DELAY_MS;
      this.nseBaseUrl = resolveNseBaseUrl(
        minHostDelayMsOrOptions.nseBaseUrl ?? process.env.NSE_BASE_URL
      );
      this.log = minHostDelayMsOrOptions.log ?? console.log;
    }
  }

  getNseBaseUrl(): string {
    return this.nseBaseUrl;
  }

  isNseBlocked(): boolean {
    return this.nseBlocked;
  }

  getNseBlockedInfo(): NseBlockedInfo | null {
    return this.nseBlockedInfo ? { ...this.nseBlockedInfo } : null;
  }

  getCookieHeaderForHost(host: string): string | null {
    const jar = this.hostCookieJars.get(host.toLowerCase());
    if (!jar || jar.size === 0) return null;
    return Array.from(jar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  private storeCookiesForHost(host: string, headers: Headers): void {
    const setCookies = extractSetCookieHeaders(headers);
    if (setCookies.length === 0) return;
    const normalizedHost = host.toLowerCase();
    let jar = this.hostCookieJars.get(normalizedHost);
    if (!jar) {
      jar = new Map<string, string>();
      this.hostCookieJars.set(normalizedHost, jar);
    }
    for (const rawCookie of setCookies) {
      const pair = rawCookie.split(";")[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) {
        jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  private async waitForHostSlot(url: string): Promise<void> {
    const host = new URL(url).hostname.toLowerCase();
    const prev = this.hostQueue.get(host) ?? Promise.resolve();

    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.hostQueue.set(host, prev.then(() => next));

    await prev;
    try {
      const last = this.hostLastRequestAt.get(host) ?? 0;
      const elapsed = Date.now() - last;
      if (last > 0 && elapsed < this.minHostDelayMs) {
        await sleep(this.minHostDelayMs - elapsed);
      }
      this.hostLastRequestAt.set(host, Date.now());
    } finally {
      release();
    }
  }

  private async withNseLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.nseChain;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.nseChain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private markNseBlocked(host: string, status: number, log: (line: string) => void): void {
    this.nseBlocked = true;
    if (!this.nseBlockedInfo) {
      this.nseBlockedInfo = { host, status };
    }
    if (!this.nseBlockedLogged) {
      this.nseBlockedLogged = true;
      log(
        JSON.stringify({
          event: "nse_blocked",
          host,
          status
        })
      );
    }
  }

  private blockedResponseResult(): HttpResponseResult {
    const status = this.nseBlockedInfo?.status ?? 403;
    return {
      ok: false,
      status,
      body: "",
      contentType: "",
      error: `NSE blocked (HTTP ${status})`,
      blocked: true
    };
  }

  private rewriteUrlToActiveNseBase(urlStr: string): string {
    try {
      const parsed = new URL(urlStr);
      if (parsed.origin === this.nseBaseUrl) {
        return parsed.toString();
      }
      return new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, this.nseBaseUrl).toString();
    } catch {
      return urlStr;
    }
  }

  /**
   * Executes a single NSE GET with `redirect: "manual"`, following only same-host redirects
   * and returning `cross_host_redirect` whenever a 301/302/307/308 targets another host.
   * Always reads and writes ONLY the cookie jar of the exact request hostname.
   */
  private async performNseRequest(
    initialUrl: string,
    extraHeaders: Record<string, string>,
    timeoutMs: number = DEFAULT_TIMEOUT_MS
  ): Promise<NseSingleRequestOutcome> {
    let currentUrl = initialUrl;

    for (let hop = 0; hop <= MAX_SAME_HOST_REDIRECTS; hop++) {
      const parsedCurrent = new URL(currentUrl);
      const currentHost = parsedCurrent.hostname.toLowerCase();
      const cookieHeader = this.getCookieHeaderForHost(currentHost);

      await this.waitForHostSlot(currentUrl);

      try {
        const res = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
            ...extraHeaders,
            ...(cookieHeader ? { Cookie: cookieHeader } : {})
          }
        });

        this.storeCookiesForHost(currentHost, res.headers);

        if (isRedirectStatus(res.status)) {
          const location = res.headers.get("location");
          if (location) {
            const target = new URL(location, parsedCurrent);
            const targetHost = target.hostname.toLowerCase();
            if (targetHost !== currentHost) {
              return {
                kind: "cross_host_redirect",
                fromOrigin: parsedCurrent.origin,
                toOrigin: target.origin,
                targetUrl: target.toString(),
                status: res.status
              };
            }
            if (hop < MAX_SAME_HOST_REDIRECTS) {
              currentUrl = target.toString();
              continue;
            }
          }
        }

        const body = await res.text();
        const contentType = res.headers.get("content-type") ?? "";
        return {
          kind: "response",
          ok: res.ok,
          status: res.status,
          body,
          contentType,
          host: currentHost
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          kind: "error",
          error: message
        };
      }
    }

    return {
      kind: "error",
      error: "Too many same-host NSE redirects"
    };
  }

  private async runNseWarmupLocked(log: (line: string) => void): Promise<boolean> {
    if (this.nseBlocked) return false;

    const activeOrigin = this.nseBaseUrl;
    const activeHost = new URL(activeOrigin).hostname.toLowerCase();
    if (this.nseWarmedHosts.has(activeHost)) {
      return true;
    }

    const warmupUrls = [
      `${activeOrigin}/`,
      `${activeOrigin}/market-data/all-upcoming-issues-ipo`
    ];

    for (const url of warmupUrls) {
      const outcome = await this.performNseRequest(
        url,
        {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        },
        DEFAULT_TIMEOUT_MS
      );

      if (outcome.kind === "cross_host_redirect") {
        log(
          JSON.stringify({
            event: "nse_host_redirect",
            from: outcome.fromOrigin,
            to: outcome.toOrigin
          })
        );
        this.nseBaseUrl = outcome.toOrigin;
        if (!this.nseRedirectWarmupDone) {
          this.nseRedirectWarmupDone = true;
          return this.runNseWarmupLocked(log);
        }
        return false;
      }

      if (outcome.kind === "response" && isNseBlockedStatus(outcome.status)) {
        this.markNseBlocked(outcome.host, outcome.status, log);
        return false;
      }
    }

    this.nseWarmedHosts.add(activeHost);
    return true;
  }

  async fetchText(url: string, options: HttpFetchOptions = {}): Promise<HttpResponseResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = options.maxRetries ?? 1;
    const retryBackoffMs = options.retryBackoffMs ?? 1200;
    const skipRetryOnAuthError = options.skipRetryOnAuthError ?? true;

    let lastResult: HttpResponseResult = {
      ok: false,
      status: 0,
      body: "",
      contentType: "",
      error: "Request did not execute"
    };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        await sleep(retryBackoffMs * attempt);
      }

      await this.waitForHostSlot(url);

      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "User-Agent": DEFAULT_USER_AGENT,
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
            ...(options.headers ?? {})
          }
        });

        const body = await res.text();
        const contentType = res.headers.get("content-type") ?? "";

        if (res.ok) {
          return {
            ok: true,
            status: res.status,
            body,
            contentType
          };
        }

        lastResult = {
          ok: false,
          status: res.status,
          body,
          contentType,
          error: `HTTP ${res.status}`
        };

        if (skipRetryOnAuthError && (res.status === 401 || res.status === 403)) {
          return lastResult;
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          return lastResult;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastResult = {
          ok: false,
          status: 0,
          body: "",
          contentType: "",
          error: message
        };
      }
    }

    return lastResult;
  }

  /**
   * NSE session warm-up on the active `nseBaseUrl` (default `https://www.nseindia.in`).
   * - Maintains separate cookie jars per host.
   * - Detects cross-host 301/302/307/308 redirects, logs `nse_host_redirect`, switches host, and repeats warm-up once.
   * - Marks NSE blocked on 403/429 (logging one `nse_blocked` event) and aborts further NSE calls.
   */
  async warmUpNseSession(log?: (line: string) => void): Promise<string | null> {
    return this.withNseLock(async () => {
      const activeLog = log ?? this.log;
      const ok = await this.runNseWarmupLocked(activeLog);
      if (!ok || this.nseBlocked) return null;
      const host = new URL(this.nseBaseUrl).hostname.toLowerCase();
      return this.getCookieHeaderForHost(host);
    });
  }

  /**
   * Fetches an NSE JSON endpoint using the active host's cookie jar and Referer.
   * Handles cross-host redirects once (repeating warm-up on the new host with a fresh jar)
   * and immediately marks NSE blocked on 403/429 without retries.
   */
  async fetchNseJson(
    url: string,
    referer?: string,
    log?: (line: string) => void
  ): Promise<HttpResponseResult> {
    return this.withNseLock(async () => {
      const activeLog = log ?? this.log;
      if (this.nseBlocked) {
        return this.blockedResponseResult();
      }

      const warmed = await this.runNseWarmupLocked(activeLog);
      if (this.nseBlocked) {
        return this.blockedResponseResult();
      }
      if (!warmed) {
        return {
          ok: false,
          status: 0,
          body: "",
          contentType: "",
          error: "NSE warm-up failed"
        };
      }

      const buildApiHeaders = (ref?: string): Record<string, string> => ({
        Accept: "application/json,text/plain,*/*",
        Referer: ref
          ? this.rewriteUrlToActiveNseBase(ref)
          : `${this.nseBaseUrl}/market-data/all-upcoming-issues-ipo`,
        "X-Requested-With": "XMLHttpRequest"
      });

      const firstUrl = this.rewriteUrlToActiveNseBase(url);
      let outcome = await this.performNseRequest(firstUrl, buildApiHeaders(referer), DEFAULT_TIMEOUT_MS);

      if (outcome.kind === "cross_host_redirect") {
        activeLog(
          JSON.stringify({
            event: "nse_host_redirect",
            from: outcome.fromOrigin,
            to: outcome.toOrigin
          })
        );
        this.nseBaseUrl = outcome.toOrigin;

        if (!this.nseRedirectWarmupDone) {
          this.nseRedirectWarmupDone = true;
          const rewarmed = await this.runNseWarmupLocked(activeLog);
          if (this.nseBlocked) {
            return this.blockedResponseResult();
          }
          if (!rewarmed) {
            return {
              ok: false,
              status: 0,
              body: "",
              contentType: "",
              error: "NSE warm-up failed after host redirect"
            };
          }

          const redirectedUrl = this.rewriteUrlToActiveNseBase(url);
          outcome = await this.performNseRequest(
            redirectedUrl,
            buildApiHeaders(referer),
            DEFAULT_TIMEOUT_MS
          );
        } else {
          return {
            ok: false,
            status: outcome.status,
            body: "",
            contentType: "",
            error: `HTTP ${outcome.status}`
          };
        }
      }

      if (outcome.kind === "error") {
        return {
          ok: false,
          status: 0,
          body: "",
          contentType: "",
          error: outcome.error
        };
      }

      if (outcome.kind === "cross_host_redirect") {
        return {
          ok: false,
          status: outcome.status,
          body: "",
          contentType: "",
          error: `HTTP ${outcome.status}`
        };
      }

      if (isNseBlockedStatus(outcome.status)) {
        this.markNseBlocked(outcome.host, outcome.status, activeLog);
        return {
          ok: false,
          status: outcome.status,
          body: outcome.body,
          contentType: outcome.contentType,
          error: `NSE blocked (HTTP ${outcome.status})`,
          blocked: true
        };
      }

      return {
        ok: outcome.ok,
        status: outcome.status,
        body: outcome.body,
        contentType: outcome.contentType,
        ...(outcome.ok ? {} : { error: `HTTP ${outcome.status}` })
      };
    });
  }
}
