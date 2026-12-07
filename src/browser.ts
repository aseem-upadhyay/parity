import { Browser, BrowserContext, chromium, devices, Page } from 'playwright';
import { Tap } from './tap';
import { BuildName, Config } from './types';

export interface Session {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  tap: Tap;
  close(): Promise<void>;
}

export interface StorageState {
  cookies: Array<Record<string, any>>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

export async function launch(headless: boolean): Promise<Browser> {
  return chromium.launch({ headless });
}

/** Open one build in a mobile-web context with the event tap attached. */
export async function openSession(
  cfg: Config,
  build: BuildName,
  opts: { headless: boolean; browser?: Browser; storageState?: StorageState; initScripts?: string[] },
): Promise<Session> {
  const device = devices[cfg.device];
  if (!device) {
    throw new Error(`Unknown device "${cfg.device}". Use a Playwright device name such as "Pixel 7" or "iPhone 14".`);
  }
  const { defaultBrowserType: _ignored, ...deviceOptions } = device;
  const ownBrowser = !opts.browser;
  const browser = opts.browser || (await launch(opts.headless));
  const context = await browser.newContext({
    ...deviceOptions,
    storageState: opts.storageState as any,
    serviceWorkers: cfg.blockServiceWorkers ? 'block' : 'allow',
    ignoreHTTPSErrors: true,
  });
  const tap = new Tap(cfg, build);
  await tap.attach(context);
  for (const content of opts.initScripts || []) await context.addInitScript({ content });
  const page = await context.newPage();
  return {
    browser,
    context,
    page,
    tap,
    async close() {
      await context.close().catch(() => {});
      if (ownBrowser) await browser.close().catch(() => {});
    },
  };
}

/** A session snapshot taken on one build, rewritten so it applies to the other build's URL. */
export function remapState(state: StorageState, fromBase: string, toBase: string): StorageState {
  const from = new URL(fromBase);
  const to = new URL(toBase);
  return {
    // Cookies on the shared parent domain (".example.com") already apply to both builds and are left alone.
    cookies: state.cookies.map((c) => {
      if (c.domain === from.hostname) return { ...c, domain: to.hostname };
      if (c.domain === `.${from.hostname}`) return { ...c, domain: `.${to.hostname}` };
      return c;
    }),
    origins: state.origins.map((o) => (o.origin === from.origin ? { ...o, origin: to.origin } : o)),
  };
}

/** Ask SDKs that send on page-hide to send now, so the last step's events are not lost. */
export async function flushPage(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      } catch {
        /* ignore */
      }
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
    })
    .catch(() => {});
}
