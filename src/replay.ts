import * as fs from 'fs';
import * as path from 'path';
import type { Browser, Locator, Page } from 'playwright';
import { flushPage, openSession, remapState, Session } from './browser';
import { loadState } from './cases';
import { BuildName, CaseFile, Config, ReplayResult, Selector, Step, StepResult } from './types';
import { joinUrl, pathOf, sleep } from './util';

export interface PickResult {
  selectors?: Selector[];
  skip?: boolean;
}

export interface ReplayOptions {
  headless: boolean;
  browser?: Browser;
  /** Folder for one screenshot per step. */
  screenshotsDir?: string;
  initScripts?: string[];
  /** Called once the page exists, before the first step. */
  onSession?: (session: Session) => void | Promise<void>;
  /** Called when a step cannot find its element. Returning selectors retries the step with them. */
  onUnresolved?: (session: Session, step: Step) => Promise<PickResult>;
  onStep?: (session: Session, step: Step) => void | Promise<void>;
}

/** Selector kinds that describe what an element is, so they can carry over to another codebase. */
const PORTABLE = ['testid', 'id', 'attr', 'text', 'href'];

export function candidatesFor(step: Step, build: BuildName): { selectors: Selector[]; own: boolean } {
  const own = step.targets?.[build];
  if (own && own.length) return { selectors: own, own: true };
  const other = step.targets?.[build === 'reference' ? 'candidate' : 'reference'] || [];
  return { selectors: other.filter((s) => PORTABLE.includes(s.kind)), own: false };
}

async function resolve(
  page: Page,
  selectors: Selector[],
  timeoutMs: number,
): Promise<{ locator: Locator; selector: Selector } | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const s of selectors) {
      const locator = page.locator(`${s.value} >> visible=true`);
      const n = await locator.count().catch(() => 0);
      if (n === 1) return { locator, selector: s };
    }
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

/** A scroll step with a selector moves a container; one without moves the page. */
const scrollsContainer = (step: Step) => !!(step.targets?.reference?.length || step.targets?.candidate?.length);

/**
 * Runs in the page. Scrolls the page or a container to a position in short
 * moves, the way a finger does, so that content passed on the way becomes
 * visible and fires its "seen" events, and lazily loaded content has time to
 * make the page long enough.
 */
const SCROLL = async (el: Element, to: { x: number; y: number; page: boolean }): Promise<void> => {
  const box = to.page ? null : el;
  const target: Element | Window = box || window;
  let x = Math.round(box ? box.scrollLeft : window.scrollX);
  let y = Math.round(box ? box.scrollTop : window.scrollY);
  const toward = (from: number, goal: number) => from + Math.max(-400, Math.min(400, goal - from));
  for (let i = 0; i < 250 && (x !== to.x || y !== to.y); i++) {
    x = toward(x, to.x);
    y = toward(y, to.y);
    target.scrollTo({ left: x, top: y, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 80));
  }
  target.scrollTo({ left: to.x, top: to.y, behavior: 'instant' });
};

async function perform(page: Page, step: Step, locator: Locator | null, timeout: number): Promise<void> {
  switch (step.action) {
    case 'tap':
      await locator!.click({ timeout });
      break;
    case 'fill': {
      const value = step.secret ? process.env.PARITY_PASSWORD : step.value;
      if (value === undefined) throw new Error('This step types a password. Set PARITY_PASSWORD before running.');
      await locator!.fill(value, { timeout });
      break;
    }
    case 'press':
      await locator!.press(step.value || 'Enter', { timeout });
      break;
    case 'select':
      await locator!.selectOption(step.value || '', { timeout });
      break;
    case 'scroll': {
      const at = String(step.value || '0').split(',').map((n) => Math.round(Number(n)) || 0);
      if (locator) await locator.evaluate(SCROLL, { x: at[0], y: at[1] || 0, page: false }, { timeout });
      else await page.locator(':root').evaluate(SCROLL, { x: 0, y: at[0], page: true }, { timeout });
      break;
    }
    case 'back':
      await page.goBack({ waitUntil: 'load', timeout }).catch(() => {});
      break;
    default:
      break;
  }
}

/** Run one recorded case on one build and return every event it fired, tagged by step. */
export async function replayCase(cfg: Config, c: CaseFile, build: BuildName, opts: ReplayOptions): Promise<ReplayResult> {
  const baseUrl = cfg.builds[build].baseUrl;
  let state = loadState(cfg, c.id);
  if (state && build === 'candidate') state = remapState(state, cfg.builds.reference.baseUrl, baseUrl);
  const session = await openSession(cfg, build, {
    headless: opts.headless,
    browser: opts.browser,
    storageState: state,
    initScripts: opts.initScripts,
  });
  const { page, tap } = session;
  const steps: StepResult[] = [];
  const result: ReplayResult = { build, ok: true, steps, events: [] };
  if (opts.screenshotsDir) fs.mkdirSync(opts.screenshotsDir, { recursive: true });

  try {
    if (opts.onSession) await opts.onSession(session);
    for (const step of c.steps) {
      tap.step = step.n;
      const res: StepResult = { n: step.n, ok: true, url: '' };
      if (opts.onStep) await opts.onStep(session, step);
      try {
        if (step.action === 'goto') {
          const start = c.startPath[build] ?? c.startPath.reference ?? c.startPath.candidate ?? '/';
          // Wait for the document, not for every resource: one hanging third-party
          // script would otherwise fail the step. The settle below waits for events.
          const open = async (): Promise<number> => {
            const response = await page.goto(joinUrl(cfg.builds[build], start), { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
            return response ? response.status() : 0;
          };
          let status: number;
          try {
            status = await open();
            if (status >= 500) throw new Error(`HTTP ${status}`);
          } catch {
            // A test server times out or answers 5xx now and then. Try once more, without the events of the failed load.
            res.retried = true;
            tap.take();
            status = await open();
          }
          if (status >= 400) throw new Error(`${start} answered HTTP ${status} on the ${build} build.`);
        } else if (step.action === 'back' || (step.action === 'scroll' && !scrollsContainer(step))) {
          await perform(page, step, null, cfg.stepTimeoutMs);
        } else {
          let { selectors, own } = candidatesFor(step, build);
          // Carried-over selectors get a short wait when a tester is on hand to point at the element instead.
          const wait = !own && opts.onUnresolved ? Math.min(5000, cfg.stepTimeoutMs) : cfg.stepTimeoutMs;
          let found = selectors.length ? await resolve(page, selectors, wait) : null;
          if (!found && opts.onUnresolved) {
            const pick = await opts.onUnresolved(session, step);
            if (pick.selectors && pick.selectors.length) {
              selectors = pick.selectors;
              own = true;
              step.targets = { ...(step.targets || {}), [build]: selectors };
              found = await resolve(page, selectors, cfg.stepTimeoutMs);
            }
          }
          if (!found) {
            throw new Error(
              selectors.length
                ? `Could not find the element for "${step.label}" on the ${build} build.`
                : `"${step.label}" has no selector for the ${build} build. Run "npx parity bind ${c.id}".`,
            );
          }
          res.usedSelector = found.selector;
          res.autoBound = !own;
          await perform(page, step, found.locator, cfg.stepTimeoutMs);
        }
        await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
        await tap.settle(cfg.settleMs);
      } catch (err) {
        res.ok = false;
        res.error = err instanceof Error ? err.message.split('\n')[0] : String(err);
      }
      res.url = pathOf(page.url(), cfg.builds[build]);
      if (opts.screenshotsDir) {
        const file = path.join(opts.screenshotsDir, `${build}.step${step.n}.jpg`);
        await page
          .screenshot({ path: file, type: 'jpeg', quality: 50 })
          .then(() => (res.screenshot = file))
          .catch(() => {});
      }
      steps.push(res);
      if (!res.ok) {
        result.ok = false;
        result.failedStep = step.n;
        result.error = res.error;
        break;
      }
    }
    await flushPage(page);
    await tap.settle(cfg.settleMs);
    result.events = tap.take();
  } finally {
    await session.close();
  }
  return result;
}
