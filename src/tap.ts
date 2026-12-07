import * as fs from 'fs';
import * as path from 'path';
import type { BrowserContext, Page, Request, Route } from 'playwright';
import { decodeDataLayerCall, decodeInternalHit, decodeVendorHit, Decoded, RawHit } from './decode';
import { BuildName, CapturedEvent, Config, GlobalHook } from './types';
import { escapeRegex, globMatch, mapStrings, pathOf, sleep } from './util';
import { buildRegistry, hitMode, matchUrl, Registry } from './vendors';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const INJECT_DIR = path.join(__dirname, '..', 'inject');

export interface HostStat {
  host: string;
  requests: number;
  types: string[];
  vendor?: string;
  hits: number;
  answeredLocally: number;
  /** A few distinct requests made to the host, so an event endpoint no pattern matches can be recognised. */
  samples: Array<{ method: string; type: string; path: string }>;
}

/** Resource types an event is usually sent with: XHR, fetch and sendBeacon. */
export const EVENT_TYPES = ['xhr', 'fetch', 'ping'];

export type PageMessage = { kind: string; [k: string]: any };

/** Captures every event a page sends: vendor network hits, internal API calls and data-layer calls. */
export class Tap {
  events: CapturedEvent[] = [];
  step = 0;
  hosts = new Map<string, HostStat>();
  globalsSeen = new Set<string>();
  /** Messages from the page that are not events (recorder toolbar, picked elements). */
  messageHandler?: (msg: PageMessage) => unknown;

  private seq = 0;
  private lastEventAt = 0;
  private reg: Registry;
  private replacements: Array<[RegExp, string]> = [];
  /** Query parameters that only select the build, e.g. build=stable. */
  private selector = new Map<string, string>();

  constructor(
    private cfg: Config,
    private build: BuildName,
  ) {
    this.reg = buildRegistry(cfg);
    const base = new URL(cfg.builds[build].baseUrl);
    // The two builds live at different URLs; without this every page URL in a payload would differ.
    this.replacements.push([new RegExp(escapeRegex(base.origin), 'g'), '{{BASE}}']);
    this.replacements.push([new RegExp(escapeRegex(encodeURIComponent(base.origin)), 'gi'), '{{BASE}}']);
    // Only the bare host: "events.example.com" must not become "events.{{HOST}}".
    this.replacements.push([new RegExp(`(?<![\\w.-])${escapeRegex(base.host)}(?![\\w-])`, 'g'), '{{HOST}}']);
    // A build on a custom port also shows up without it (document.domain, cookie domains).
    if (base.hostname !== base.host) {
      this.replacements.push([new RegExp(`(?<![\\w.-])${escapeRegex(base.hostname)}(?![\\w.:-])`, 'g'), '{{HOST}}']);
    }
    for (const [k, v] of Object.entries(cfg.builds[build].params || {})) {
      this.selector.set(k, v);
      // The parameter that selects the build is how the test reaches it, not something the
      // build sends. It is taken out of every URL, so a build that needs one and a build
      // that does not (production against a staging build) still report the same page URL.
      const pair = `${escapeRegex(k)}=${escapeRegex(v)}`;
      this.replacements.push([new RegExp(`([?&])${pair}&`, 'g'), '$1']);
      this.replacements.push([new RegExp(`[?&]${pair}(?![\\w-])`, 'g'), '']);
      const enc = `${escapeRegex(encodeURIComponent(k))}%3D${escapeRegex(encodeURIComponent(v))}`;
      this.replacements.push([new RegExp(`(%3F|%26)${enc}%26`, 'gi'), '$1']);
      this.replacements.push([new RegExp(`(%3F|%26)${enc}(?![\\w-])`, 'gi'), '']);
      // Anywhere else (a cookie string, a fragment) the value is replaced, so it still compares equal.
      this.replacements.push([new RegExp(`(?<![\\w-])${pair}(?![\\w-])`, 'g'), `${k}={{BUILD}}`]);
      this.replacements.push([new RegExp(`${enc}(?![\\w-])`, 'gi'), `${k}%3D{{BUILD}}`]);
    }
    for (const r of cfg.rewrites || []) {
      if (r.build === 'both' || r.build === build) this.replacements.push([new RegExp(r.pattern, 'g'), r.with]);
    }
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.exposeBinding('__parityEmit', (source, msg: PageMessage) => this.onPageMessage(msg, topUrl(() => source.page)));

    const hooks: Array<GlobalHook & { vendor: string }> = [];
    for (const v of this.reg.vendors) for (const g of v.globals || []) hooks.push({ ...g, vendor: v.name });
    const script = fs.readFileSync(path.join(INJECT_DIR, 'datalayer.js'), 'utf8');
    await context.addInitScript({ content: `var __PARITY_HOOKS__ = ${JSON.stringify(hooks)};\n${script}` });

    context.on('request', (req) => this.noteRequest(req));
    await context.route(
      (url) => matchUrl(this.reg, url.href) !== null,
      (route) => this.onHit(route).catch(() => route.continue().catch(() => {})),
    );

    if (this.selector.size) {
      // Registered last, so it runs first and then hands the request on to the route above.
      const origin = new URL(this.cfg.builds[this.build].baseUrl).origin;
      await context.route(
        (url) => url.origin === origin,
        (route) => this.selectBuild(route).catch(() => route.fallback().catch(() => {})),
      );
    }

    const ws = this.reg.vendors.flatMap((v) => v.wsRes);
    if (ws.length && typeof (context as any).routeWebSocket === 'function') {
      // Session-recording vendors stream over websockets. Accept the socket and drop the data.
      await (context as any).routeWebSocket(
        (url: URL) => ws.some((re) => re.test(url.href)),
        (socket: any) => socket.onMessage(() => {}),
      );
    }
  }

  /**
   * Send the parameters that select the build with every page the build serves,
   * not only the first: a link the tester taps does not carry them, and without
   * them the server decides for itself which build answers. Only the request is
   * changed; the address the page sees stays as the app wrote it.
   */
  private async selectBuild(route: Route): Promise<void> {
    const req = route.request();
    const page = req.isNavigationRequest() && !req.redirectedFrom() && req.frame().parentFrame() === null;
    if (!page) return route.fallback();
    const u = new URL(req.url());
    let changed = false;
    for (const [k, v] of this.selector) {
      if (u.searchParams.get(k) === v) continue;
      // Appended by hand where possible, so the rest of the query keeps its exact encoding.
      if (u.searchParams.has(k)) u.searchParams.set(k, v);
      else u.search += `${u.search ? '&' : '?'}${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
      changed = true;
    }
    return changed ? route.fallback({ url: u.toString() }) : route.fallback();
  }

  /** Remove and return everything captured so far. */
  take(): CapturedEvent[] {
    const out = this.events;
    this.events = [];
    this.seq = 0;
    return out;
  }

  /** Wait for events caused by the last action to be sent. */
  async settle(ms: number): Promise<void> {
    const start = Date.now();
    const quiet = Math.min(800, ms);
    const cap = start + ms * 3;
    for (;;) {
      const now = Date.now();
      if (now - start >= ms && now - this.lastEventAt >= quiet) return;
      if (now >= cap) return;
      await sleep(100);
    }
  }

  private normalize<T>(value: T): T {
    const strings = mapStrings(value, (s) => {
      let out = s;
      for (const [re, to] of this.replacements) out = out.replace(re, to);
      return out;
    });
    return (this.selector.size ? this.maskSelector(strings) : strings) as T;
  }

  /** A payload that carries the page's query as an object: {"build": "stable"}. The selector is left out of it. */
  private maskSelector(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => this.maskSelector(v));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (this.selector.get(k) !== v) out[k] = this.maskSelector(v);
      }
      return out;
    }
    return value;
  }

  private add(e: Omit<CapturedEvent, 'seq' | 'step' | 'ts' | 'compared' | 'page'>, compared: boolean, pageUrl?: string): void {
    const ignored = (this.cfg.ignoreEvents || []).some((g) => globMatch(g, `${e.vendor}|${e.transport}|${e.name}`));
    this.events.push({
      seq: this.seq++,
      step: this.step,
      ts: Date.now(),
      ...e,
      name: this.normalize(e.name),
      endpoint: this.normalize(e.endpoint),
      data: this.normalize(e.data),
      origin: e.origin ? this.normalize(e.origin) : undefined,
      page: pageUrl ? pathOf(pageUrl, this.cfg.builds[this.build]) : undefined,
      compared: compared && !ignored,
    });
    this.lastEventAt = Date.now();
  }

  private onPageMessage(msg: PageMessage, pageUrl?: string): unknown {
    if (!msg || typeof msg !== 'object') return undefined;
    if (msg.kind !== 'datalayer') return this.messageHandler ? this.messageHandler(msg) : undefined;
    this.globalsSeen.add(msg.global);
    const args = Array.isArray(msg.args) ? msg.args : [];
    for (const d of decodeDataLayerCall(msg.hookKind, msg.method, args)) {
      this.add(
        { vendor: msg.vendor, transport: 'datalayer', name: d.name, endpoint: msg.global, data: d.data, origin: msg.origin },
        true,
        pageUrl,
      );
    }
    return undefined;
  }

  private noteRequest(req: Request): void {
    let u: URL;
    try {
      u = new URL(req.url());
    } catch {
      return;
    }
    const s = this.hosts.get(u.host) || { host: u.host, requests: 0, types: [], hits: 0, answeredLocally: 0, samples: [] };
    s.requests++;
    const t = req.resourceType();
    if (!s.types.includes(t)) s.types.push(t);
    // Keep more of the requests that could be events than of scripts, images and styles.
    const eventLike = EVENT_TYPES.includes(t);
    const kept = s.samples.filter((x) => EVENT_TYPES.includes(x.type) === eventLike).length;
    const method = req.method();
    if (kept < (eventLike ? 8 : 2) && !s.samples.some((x) => x.method === method && x.path === u.pathname)) {
      s.samples.push({ method, type: t, path: u.pathname });
    }
    this.hosts.set(u.host, s);
  }

  private async onHit(route: Route): Promise<void> {
    const req = route.request();
    const url = req.url();
    const m = matchUrl(this.reg, url);
    if (!m) return route.continue();
    const respond = m.kind === 'vendor' ? m.vendor.respond || 'stub' : m.api.respond;
    if (req.method() === 'OPTIONS') {
      return respond === 'stub' ? route.fulfill({ status: 204, headers: corsHeaders(req) }) : route.continue();
    }
    const hit: RawHit = {
      url,
      method: req.method(),
      contentType: req.headers()['content-type'] || '',
      body: req.postDataBuffer(),
    };
    const vendor = m.kind === 'vendor' ? m.vendor.name : m.api.name;
    let decoded: Decoded[];
    try {
      decoded = m.kind === 'vendor' ? decodeVendorHit(vendor, hit) : decodeInternalHit(m.api, hit);
    } catch (err) {
      const u = new URL(url);
      decoded = [{ name: 'undecodable', endpoint: u.host + u.pathname, data: { url, error: String(err) } }];
    }
    const mode = m.kind === 'internal' ? 'all' : hitMode(this.cfg, m.vendor);
    const compared = mode !== 'none';
    const pageUrl = topUrl(() => req.frame().page());
    for (const d of decoded) {
      this.add({ vendor, transport: 'network', name: d.name, endpoint: d.endpoint, method: hit.method, data: d.data, ...(mode === 'presence' ? { presence: true } : {}) }, compared, pageUrl);
    }
    const stat = this.hosts.get(new URL(url).host);
    if (stat) {
      stat.vendor = vendor;
      stat.hits++;
      if (respond === 'stub') stat.answeredLocally++;
    }
    if (respond !== 'stub') return route.continue();
    const type = req.resourceType();
    const headers = corsHeaders(req);
    if (type === 'image') return route.fulfill({ status: 200, headers, contentType: 'image/gif', body: GIF });
    if (type === 'script') return route.fulfill({ status: 200, headers, contentType: 'application/javascript', body: '' });
    if (type === 'document') return route.fulfill({ status: 200, headers, contentType: 'text/html', body: '' });
    if (type === 'xhr' || type === 'fetch') {
      return route.fulfill({ status: 200, headers, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ status: 204, headers });
  }
}

/** The address of the page a request or call came from. A service worker's request has no page. */
function topUrl(page: () => Page | undefined): string | undefined {
  try {
    const url = page()?.mainFrame().url();
    return url && /^https?:/.test(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

function corsHeaders(req: Request): Record<string, string> {
  const h = req.headers();
  return {
    'access-control-allow-origin': h['origin'] || '*',
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': h['access-control-request-headers'] || '*',
    'cache-control': 'no-store',
  };
}
