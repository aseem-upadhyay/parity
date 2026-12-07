import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { Browser, Page } from 'playwright';
import { launch, openSession, Session } from './browser';
import { bundleRun } from './bundle';
import { BUILTIN_MASKS } from './diff';
import { FindingsFile, SCHEMA_VERSION } from './findings';
import { compareLive, LiveEvent, LiveResult, pageKey } from './livecompare';
import { renderReport } from './report';
import { saveFindings, toolVersion } from './run';
import { EVENT_TYPES } from './tap';
import { BUILDS, BuildName, Config, MaskRule } from './types';
import { displayUrl, joinUrl, pathOf, runId, sleep, writeJson } from './util';
import { buildRegistry, notCompared } from './vendors';

const DASHBOARD = path.join(__dirname, '..', 'ui', 'dashboard.html');

export interface LiveOptions {
  headless?: boolean;
  /** Port the dashboard listens on, on this machine only. */
  port?: number;
  startPath?: string;
  /** The config file to remember ignored fields in. Left out, they last for the session only. */
  configFile?: string;
  /** Open the dashboard in a third window beside the two builds. */
  dashboardWindow?: boolean;
  /** Lets a script act as the tester. The session ends when it resolves. */
  driver?: (ctl: LiveControl) => Promise<void>;
  log?: (line: string) => void;
}

export interface LiveControl {
  pages: Record<BuildName, Page>;
  /** Address of the dashboard. */
  url: string;
  /** Call the dashboard's own API, the way the page does. */
  api<T = any>(route: string, body?: unknown): Promise<T>;
  /** Wait until the events of the last action have been collected. */
  settle(): Promise<void>;
}

export interface LiveOutput {
  /** Folder with the session's event logs. */
  dir: string;
  /** Run folders written by "Export". */
  exports: string[];
}

interface Side {
  session: Session;
  events: LiveEvent[];
  nextId: number;
  log: number;
}

const short = (v: unknown, max = 160): unknown => {
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max - 1)}…` : v;
  if (v && typeof v === 'object') {
    const s = JSON.stringify(v);
    return s.length > max ? `${s.slice(0, max - 1)}…` : v;
  }
  return v;
};

/**
 * Open both builds side by side for a tester to use by hand, log every event
 * each one sends, and serve a dashboard that compares the two as they go.
 * Nothing is recorded as steps and nothing is replayed.
 */
export async function liveSession(cfg: Config, opts: LiveOptions = {}): Promise<LiveOutput> {
  const log = opts.log || (() => {});
  const id = runId();
  const dir = path.join(path.dirname(cfg.runsDir), 'live', id);
  fs.mkdirSync(dir, { recursive: true });
  const startedAt = new Date().toISOString();
  const token = crypto.randomBytes(18).toString('hex');
  const reg = buildRegistry(cfg);
  const masks: MaskRule[] = [...(cfg.masks || [])];
  // Kept apart from the masks, which the dashboard edits and writes back to the config.
  const ignoreKeys: MaskRule[] = cfg.ignoreKeys || [];
  const exportsDone: Array<{ runDir: string; zip?: string; findings: number; at: string }> = [];
  let mark: string | null = null;
  let version = 1;
  let ended: () => void = () => {};
  const end = new Promise<void>((resolve) => (ended = resolve));

  const browser: Browser = await launch(!!opts.headless);
  const sides = {} as Record<BuildName, Side>;
  for (const b of BUILDS) {
    const session = await openSession(cfg, b, { headless: !!opts.headless, browser });
    sides[b] = { session, events: [], nextId: 1, log: fs.openSync(path.join(dir, `${b}.events.jsonl`), 'a') };
  }
  const note = (line: Record<string, unknown>) => fs.appendFileSync(path.join(dir, 'session.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...line }) + '\n');
  note({ what: 'started', reference: displayUrl(cfg.builds.reference), candidate: displayUrl(cfg.builds.candidate) });

  /** Move what the taps have captured into the session, stamped with the mark that is open. */
  const drain = () => {
    for (const b of BUILDS) {
      const side = sides[b];
      const fresh = side.session.tap.take();
      if (!fresh.length) continue;
      const lines: string[] = [];
      for (const e of fresh) {
        const live: LiveEvent = { ...e, id: side.nextId++, ...(mark ? { mark } : {}) };
        side.events.push(live);
        lines.push(JSON.stringify(live));
      }
      fs.writeSync(side.log, lines.join('\n') + '\n');
      version++;
    }
  };
  const timer = setInterval(drain, 400);

  let cached: { version: number; result: LiveResult } | undefined;
  const result = (): LiveResult => {
    if (!cached || cached.version !== version) {
      cached = {
        version,
        result: compareLive(
          { reference: sides.reference.events, candidate: sides.candidate.events },
          { masks: [...masks, ...ignoreKeys], internalApis: reg.internal.map((a) => a.name), extras: !!cfg.reportCandidateExtras },
        ),
      };
    }
    return cached.result;
  };

  const currentPage = (b: BuildName): string => {
    const pages = sides[b].session.context.pages();
    const page = pages[pages.length - 1];
    try {
      return page ? pathOf(page.url(), cfg.builds[b]) : '';
    } catch {
      return '';
    }
  };

  const state = () => {
    const r = result();
    const now = Date.now();
    const severityOf = new Map(r.findings.map((f) => [f.id, f.severity]));
    const rank = { high: 0, medium: 1, low: 2 } as Record<string, number>;
    const info = (b: BuildName) => {
      const side = sides[b];
      const vendors = new Map<string, { vendor: string; network: number; datalayer: number }>();
      for (const e of side.events) {
        const v = vendors.get(e.vendor) || { vendor: e.vendor, network: 0, datalayer: 0 };
        v[e.transport]++;
        vendors.set(e.vendor, v);
      }
      return {
        url: displayUrl(cfg.builds[b]),
        page: currentPage(b),
        events: side.events.length,
        kinds: new Set(side.events.map((e) => `${e.vendor}|${e.transport}|${e.name}`)).size,
        vendors: [...vendors.values()].sort((x, y) => y.network + y.datalayer - (x.network + x.datalayer)),
        recent: side.events.slice(-400).reverse().map((e) => ({ id: e.id, ts: e.ts, vendor: e.vendor, transport: e.transport, name: e.name, page: pageKey(e.page), mark: e.mark, compared: e.compared })),
        // Hosts the build posts data to that no pattern matches: an event API may be going uncaptured.
        unmatched: [...side.session.tap.hosts.values()]
          .filter((h) => !h.vendor && h.samples.some((s) => EVENT_TYPES.includes(s.type) && s.method !== 'GET'))
          .map((h) => ({ host: h.host, requests: h.requests, samples: h.samples.filter((s) => EVENT_TYPES.includes(s.type)).map((s) => `${s.method} ${s.path}`) })),
      };
    };
    return {
      version,
      session: { id, startedAt, mark, dir, exports: exportsDone },
      builds: { reference: info('reference'), candidate: info('candidate') },
      diff: {
        summary: {
          findings: r.findings.length,
          groups: r.groups.length,
          bySeverity: r.summary.findings.bySeverity,
          compared: r.sections.filter((s) => s.status === 'compared').length,
          waiting: r.sections.filter((s) => s.status === 'waiting').length,
        },
        sections: r.sections.map((s) => ({ ...s, settling: now - s.lastTs < 4000 })),
        groups: r.groups.map((g) => ({
          signature: g.signature,
          summary: g.summary,
          type: g.type,
          kind: g.kind,
          path: g.path,
          vendor: g.vendor,
          transport: g.transport,
          events: g.events,
          occurrences: g.occurrences,
          findingIds: g.findingIds,
          severity: g.findingIds.map((f) => severityOf.get(f) || 'low').sort((x, y) => rank[x] - rank[y])[0] || 'low',
          example: { expected: short(g.example?.expected), actual: short(g.example?.actual) },
        })),
        findings: r.findings.map((f) => ({
          id: f.id,
          type: f.type,
          severity: f.severity,
          summary: f.summary,
          vendor: f.vendor,
          transport: f.transport,
          event: f.event,
          section: f.case.action,
          count: f.count,
          diffs: f.diffs.map((d) => ({ path: d.path, kind: d.kind, expected: short(d.expected), actual: short(d.actual) })),
        })),
        absent: r.absent,
        ignored: masks,
        shaped: r.shaped,
        extras: !!cfg.reportCandidateExtras,
      },
    };
  };

  const persistMasks = () => {
    if (!opts.configFile) return;
    // With the builds named in the environment there may be no config file yet; the ignored fields start one.
    const raw = fs.existsSync(opts.configFile) ? JSON.parse(fs.readFileSync(opts.configFile, 'utf8')) : {};
    raw.masks = masks;
    fs.writeFileSync(opts.configFile, JSON.stringify(raw, null, 2) + '\n');
  };

  /** Write what has been compared so far as an ordinary run: findings.json, report, evidence, zip. */
  const exportRun = () => {
    drain();
    const r = result();
    let exportId = runId();
    while (fs.existsSync(path.join(cfg.runsDir, exportId))) exportId += 'x';
    const runDir = path.join(cfg.runsDir, exportId);
    for (const s of r.sections.filter((x) => x.status === 'compared')) {
      for (const b of BUILDS) writeJson(path.join(runDir, 'evidence', s.caseId, `${b}.events.json`), { build: b, section: s.title, events: r.eventsOf(s, b) });
    }
    const file: FindingsFile = {
      schemaVersion: SCHEMA_VERSION,
      tool: { name: 'parity', version: toolVersion() },
      run: { id: exportId, startedAt, finishedAt: new Date().toISOString(), tester: cfg.tester || '', platform: `${os.platform()} ${os.arch()}, node ${process.versions.node}` },
      builds: {
        reference: { baseUrl: displayUrl(cfg.builds.reference), commit: cfg.builds.reference.commit || '' },
        candidate: { baseUrl: displayUrl(cfg.builds.candidate), commit: cfg.builds.candidate.commit || '' },
      },
      device: cfg.device,
      comparison: {
        sourceOfTruth: 'reference',
        orderWithinStep: 'ignored',
        mode: 'live',
        candidateExtras: cfg.reportCandidateExtras ? 'reported' : 'ignored',
        masks: { builtin: BUILTIN_MASKS, configured: [...masks, ...ignoreKeys], calibrated: r.shaped },
        ignoredEvents: cfg.ignoreEvents || [],
        notCompared: notCompared(cfg, reg),
        unstable: [],
        absent: r.absent,
        oneSided: r.sections.filter((s) => s.status === 'waiting').map((s) => ({ section: s.title, onlyOn: s.waitingFor === 'candidate' ? 'reference' : 'candidate', events: s.events.reference + s.events.candidate })),
      },
      cases: r.cases,
      summary: r.summary,
      groups: r.groups,
      findings: r.findings,
    };
    saveFindings(runDir, file);
    fs.writeFileSync(path.join(runDir, 'report.html'), renderReport(file));
    const zip = bundleRun(runDir);
    const done = { runDir, zip, findings: file.findings.length, at: new Date().toISOString() };
    exportsDone.push(done);
    note({ what: 'exported', runDir, findings: file.findings.length });
    return done;
  };

  const actions: Record<string, (body: any) => unknown> = {
    mark: (body) => {
      const name = String(body?.name || '').trim().slice(0, 60);
      if (!name) throw new Error('Give the mark a name.');
      drain();
      mark = name;
      note({ what: 'mark', name });
      return { mark };
    },
    unmark: () => {
      drain();
      mark = null;
      note({ what: 'unmark' });
      return { mark };
    },
    clear: () => {
      drain();
      for (const b of BUILDS) sides[b].events = [];
      mark = null;
      version++;
      note({ what: 'cleared' });
      return {};
    },
    ignore: (body) => {
      const rule: MaskRule = { vendor: String(body?.vendor || ''), transport: body?.transport, name: String(body?.name || '*'), path: String(body?.path || ''), reason: 'ignored from the live dashboard' };
      if (!rule.vendor || !['network', 'datalayer', '*'].includes(rule.transport) || !rule.path.startsWith('/')) throw new Error('That is not a field that can be ignored.');
      if (!masks.some((m) => m.vendor === rule.vendor && m.transport === rule.transport && m.name === rule.name && m.path === rule.path)) masks.push(rule);
      persistMasks();
      version++;
      note({ what: 'ignored', rule });
      return { ignored: masks.length };
    },
    unignore: (body) => {
      const i = Number(body?.index);
      if (!Number.isInteger(i) || i < 0 || i >= masks.length) throw new Error('No such ignored field.');
      const [rule] = masks.splice(i, 1);
      persistMasks();
      version++;
      note({ what: 'unignored', rule });
      return { ignored: masks.length };
    },
    export: () => exportRun(),
    end: () => {
      setTimeout(ended, 50);
      return {};
    },
  };

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown, type = 'application/json') => {
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(type === 'application/json' ? JSON.stringify(body) : String(body));
    };
    // Payloads hold what the test account exposes. Only this machine, and only the page this server handed out, may read them.
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(403, { error: 'This dashboard answers on localhost only.' });
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/') return send(200, fs.readFileSync(DASHBOARD, 'utf8').replace('__PARITY_TOKEN__', token), 'text/html');
    if (!url.pathname.startsWith('/api/')) return send(404, { error: 'Not found.' });
    if (req.headers['x-parity-token'] !== token) return send(403, { error: 'Open the dashboard from the address the harness printed.' });
    const route = url.pathname.slice(5);
    try {
      if (req.method === 'GET' && route === 'state') return send(200, state());
      if (req.method === 'GET' && route === 'event') {
        const b = url.searchParams.get('build') as BuildName;
        const e = sides[b]?.events.find((x) => x.id === Number(url.searchParams.get('id')));
        return e ? send(200, e) : send(404, { error: 'That event is no longer in the session.' });
      }
      if (req.method === 'GET' && route === 'finding') {
        const f = result().findings.find((x) => x.id === url.searchParams.get('id'));
        return f ? send(200, f) : send(404, { error: 'That finding is gone: the difference no longer exists.' });
      }
      if (req.method !== 'POST' || !actions[route]) return send(404, { error: 'Not found.' });
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          send(200, actions[route](text ? JSON.parse(text) : {}) || {});
        } catch (err) {
          send(400, { error: err instanceof Error ? err.message.split('\n')[0] : String(err) });
        }
      });
    } catch (err) {
      send(500, { error: err instanceof Error ? err.message.split('\n')[0] : String(err) });
    }
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) =>
      reject(err.code === 'EADDRINUSE' ? new Error(`Port ${opts.port} is in use. Close the other live session, or pass --port with another number.`) : err),
    );
    server.listen(opts.port ?? 4700, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  const url = `http://localhost:${port}/`;
  log(`Dashboard: ${url}`);
  log(`Event logs: ${dir}`);

  try {
    const start = opts.startPath || '/';
    if (!opts.headless) await arrange(browser, sides, opts.dashboardWindow === false ? undefined : url).catch(() => {});
    await Promise.all(
      BUILDS.map((b) =>
        sides[b].session.page.goto(joinUrl(cfg.builds[b], start), { waitUntil: 'domcontentloaded' }).catch((err) => log(`Could not open the ${b} build: ${String(err).split('\n')[0]}`)),
      ),
    );
    const api = async (route: string, body?: unknown) => {
      const res = await fetch(`${url}api/${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-parity-token': token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      return json;
    };
    if (opts.driver) {
      await opts.driver({
        pages: { reference: sides.reference.session.page, candidate: sides.candidate.session.page },
        url,
        api,
        settle: async () => {
          await Promise.all(BUILDS.map((b) => sides[b].session.tap.settle(Math.min(cfg.settleMs, 1500))));
          drain();
        },
      });
    } else {
      // The session lasts until the tester presses End, closes both builds, or closes the browser.
      browser.on('disconnected', () => ended());
      for (const b of BUILDS) {
        sides[b].session.context.on('page', (p) => p.on('close', closed));
        sides[b].session.page.on('close', closed);
      }
      await end;
    }
  } finally {
    clearInterval(timer);
    await sleep(200);
    drain();
    note({ what: 'ended', events: { reference: sides.reference.events.length, candidate: sides.candidate.events.length } });
    for (const b of BUILDS) fs.closeSync(sides[b].log);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await browser.close().catch(() => {});
  }
  return { dir, exports: exportsDone.map((e) => e.runDir) };

  function closed(): void {
    if (BUILDS.every((b) => sides[b].session.context.pages().length === 0)) ended();
  }
}

/**
 * Put the two builds next to each other at the left of the screen and the
 * dashboard in the space that is left. Each build keeps its own window and its
 * own cookies: a page inside a frame does not behave like the page users get.
 */
async function arrange(browser: Browser, sides: Record<BuildName, Side>, dashboard?: string): Promise<void> {
  const bounds = async (page: Page, set?: { left: number; top: number; width?: number; height?: number }) => {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    if (set) await cdp.send('Browser.setWindowBounds', { windowId, bounds: set });
    const now = (await cdp.send('Browser.getWindowBounds', { windowId })).bounds;
    await cdp.detach().catch(() => {});
    return now;
  };
  // A phone-sized page reports the phone's screen, not this one. Only an ordinary window can say how
  // much room there is, and how tall the browser's own tab and address bars are.
  const plain = await (await browser.newContext({ viewport: null })).newPage();
  const screen = await plain.evaluate(() => ({ w: window.screen.availWidth, h: window.screen.availHeight, top: (window.screen as any).availTop || 0, bars: window.outerHeight - window.innerHeight }));
  const bars = screen.bars > 0 && screen.bars < 200 ? screen.bars : 90;
  const view = sides.reference.session.page.viewportSize() || { width: 412, height: 839 };
  // A phone taller than the screen would have its lower part, and any button fixed to it, cut off out of reach.
  const height = Math.max(480, Math.min(view.height, screen.h - bars - 4));
  let left = 0;
  for (const b of BUILDS) {
    const page = sides[b].session.page;
    if (height !== view.height) await page.setViewportSize({ width: view.width, height });
    // The browser will not make a window as narrow as a phone, so the next one starts where this one really ends.
    const placed = await bounds(page, { left, top: screen.top });
    left += Math.max(view.width, placed.width || 0) + 4;
  }
  if (!dashboard) return void (await plain.context().close());
  await bounds(plain, { left: Math.min(left, Math.max(0, screen.w - 500)), top: screen.top, width: Math.max(500, screen.w - left), height: screen.h });
  await plain.goto(dashboard).catch(() => {});
}
