import type { Page } from 'playwright';
import { Session } from './browser';
import { saveCase } from './cases';
import { RECORDER_SCRIPT } from './record';
import { PickResult, replayCase } from './replay';
import { CaseFile, Config, ReplayResult, Step } from './types';

export interface BindOptions {
  headless?: boolean;
  /** Start path on the candidate build, when the route differs from the reference build. */
  startPath?: string;
  /** Lets a script act as the tester when a step needs pointing at. */
  driver?: (page: Page, step: Step) => Promise<void>;
  log?: (line: string) => void;
}

/**
 * Replay a case on the candidate build. Steps whose element is found by a
 * carried-over selector are bound automatically; for the rest the tester taps
 * the matching element once and that becomes the candidate selector.
 */
export async function bindCase(cfg: Config, c: CaseFile, opts: BindOptions = {}): Promise<ReplayResult> {
  const log = opts.log || (() => {});
  if (opts.startPath) c.startPath.candidate = opts.startPath;
  let ui: Record<string, unknown> = { mode: 'bind', message: `Replaying "${c.name}" on the new build…` };
  let waiting: ((p: PickResult) => void) | null = null;

  const render = (session: Session) =>
    session.page.evaluate((s) => (window as any).__parityRender?.(s), ui).catch(() => {});

  const result = await replayCase(cfg, c, 'candidate', {
    headless: !!opts.headless,
    initScripts: [RECORDER_SCRIPT()],
    onSession(session) {
      session.tap.messageHandler = (msg) => {
        if (msg.kind === 'state') return ui;
        if (msg.kind === 'pick' && waiting) {
          const done = waiting;
          waiting = null;
          done(msg.skip ? { skip: true } : { selectors: msg.selectors });
        }
        return undefined;
      };
    },
    async onStep(session, step) {
      ui = { mode: 'bind', message: `Step ${step.n} of ${c.steps.length - 1}: ${step.label}` };
      await render(session);
    },
    async onUnresolved(session, step) {
      log(`  step ${step.n} needs pointing at: ${step.label}`);
      ui = {
        mode: 'bind',
        picking: true,
        pickScroll: step.action === 'scroll',
        message:
          step.action === 'scroll'
            ? `Step ${step.n}: ${step.label}. Tap anywhere inside the matching scrolling area on this build.`
            : `Step ${step.n}: ${step.label}. Tap the matching element on this build.`,
      };
      await render(session);
      const picked = new Promise<PickResult>((resolve) => (waiting = resolve));
      const closed = new Promise<PickResult>((resolve) => session.page.on('close', () => resolve({ skip: true })));
      if (opts.driver) void opts.driver(session.page, step);
      const pick = await Promise.race([picked, closed]);
      ui = { mode: 'bind', message: `Step ${step.n}: ${step.label}` };
      await render(session);
      return pick;
    },
  });

  if (result.ok) {
    // Keep the selector that worked on the candidate build so later runs do not have to search.
    for (const s of result.steps) {
      const step = c.steps.find((x) => x.n === s.n);
      if (!step || !s.usedSelector) continue;
      const existing = step.targets?.candidate || [];
      if (!existing.length) step.targets = { ...(step.targets || {}), candidate: [s.usedSelector] };
    }
    for (const s of result.steps) {
      const step = c.steps.find((x) => x.n === s.n);
      if (step) step.urlAfter = { ...(step.urlAfter || {}), candidate: s.url };
    }
    c.bound = true;
    log(`✓ ${c.id} is bound on the candidate build`);
  } else {
    c.bound = false;
    log(`✗ ${c.id} stopped at step ${result.failedStep}: ${result.error}`);
  }
  saveCase(cfg, c);
  return result;
}
