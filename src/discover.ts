import * as path from 'path';
import type { Page } from 'playwright';
import { openSession } from './browser';
import { HostStat } from './tap';
import { BuildName, CapturedEvent, Config } from './types';
import { displayUrl, joinUrl, writeJson } from './util';

export interface Discovery {
  build: BuildName;
  baseUrl: string;
  /** Events the tap captured, counted by vendor, transport and name. */
  captured: Array<{ vendor: string; transport: string; name: string; count: number; compared: boolean }>;
  /** Hosts other than the build itself that no vendor pattern matched. Check these for missed vendors. */
  unmatchedHosts: HostStat[];
  matchedHosts: HostStat[];
  /** The build's own host. Events sent to a path on it show up in its samples. */
  ownHost?: HostStat;
  globalsSeen: string[];
}

/**
 * Browse a build by hand and list what it really sends: which vendors were
 * captured, and which third-party hosts were contacted that no pattern matched.
 */
export async function discover(
  cfg: Config,
  opts: { build: BuildName; headless?: boolean; startPath?: string; driver?: (page: Page) => Promise<void>; outDir: string },
): Promise<Discovery> {
  const baseUrl = cfg.builds[opts.build].baseUrl;
  const session = await openSession(cfg, opts.build, { headless: !!opts.headless });
  const { page, tap } = session;
  const all: CapturedEvent[] = [];
  const drain = setInterval(() => all.push(...tap.take()), 1000);
  try {
    await page.goto(joinUrl(cfg.builds[opts.build], opts.startPath || '/'), { waitUntil: 'domcontentloaded' });
    if (opts.driver) await opts.driver(page);
    else {
      await new Promise<void>((resolve) => {
        page.on('close', () => resolve());
        session.browser.on('disconnected', () => resolve());
      });
    }
    await tap.settle(Math.min(cfg.settleMs, 1500)).catch(() => {});
  } finally {
    clearInterval(drain);
    all.push(...tap.take());
    await session.close();
  }

  const counts = new Map<string, Discovery['captured'][number]>();
  for (const e of all) {
    const k = `${e.vendor}|${e.transport}|${e.name}`;
    const row = counts.get(k) || { vendor: e.vendor, transport: e.transport, name: e.name, count: 0, compared: e.compared };
    row.count++;
    counts.set(k, row);
  }
  const ownHost = new URL(baseUrl).host;
  const hosts = [...tap.hosts.values()].sort((a, b) => b.requests - a.requests);
  const result: Discovery = {
    build: opts.build,
    baseUrl: displayUrl(cfg.builds[opts.build]),
    captured: [...counts.values()].sort((a, b) => a.vendor.localeCompare(b.vendor) || a.name.localeCompare(b.name)),
    matchedHosts: hosts.filter((h) => h.vendor),
    unmatchedHosts: hosts.filter((h) => !h.vendor && h.host !== ownHost),
    ownHost: hosts.find((h) => h.host === ownHost),
    globalsSeen: [...tap.globalsSeen].sort(),
  };
  writeJson(path.join(opts.outDir, `${opts.build}.json`), result);
  return result;
}
