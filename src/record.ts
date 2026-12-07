import * as fs from 'fs';
import * as path from 'path';
import type { Page } from 'playwright';
import { flushPage, openSession, StorageState } from './browser';
import { newCaseId, saveCase, saveRecording, saveState } from './cases';
import { PageMessage } from './tap';
import { BuildName, CaseFile, Config, Selector, Step } from './types';
import { displayUrl, joinUrl, pathOf } from './util';

export const RECORDER_SCRIPT = () => fs.readFileSync(path.join(__dirname, '..', 'inject', 'recorder.js'), 'utf8');

export interface RecordOptions {
  build: BuildName;
  headless?: boolean;
  startPath?: string;
  /** Lets a script act as the tester. Resolves when the session should end. */
  driver?: (page: Page) => Promise<void>;
  log?: (line: string) => void;
}

interface Active {
  file: CaseFile;
  urlTrail: string[];
}

/**
 * Open a build with the recorder toolbar. The tester starts a case, performs the
 * flow, and stops; every case is saved with its steps, the events it fired and a
 * snapshot of the session it started from. Returns the ids of the saved cases.
 */
export async function recordSession(cfg: Config, opts: RecordOptions): Promise<string[]> {
  const log = opts.log || (() => {});
  const build = opts.build;
  const baseUrl = displayUrl(cfg.builds[build]);
  const session = await openSession(cfg, build, { headless: !!opts.headless, initScripts: [RECORDER_SCRIPT()] });
  const { page, tap, context } = session;
  const saved: string[] = [];
  let active: Active | null = null;
  let message = '';
  let busy: Promise<void> = Promise.resolve();

  const uiState = () =>
    active
      ? { mode: 'recording', caseName: active.file.name, steps: active.file.steps.length - 1, events: tap.events.length }
      : { mode: 'idle', message };
  const push = () => page.evaluate((s) => (window as any).__parityRender?.(s), uiState()).catch(() => {});

  const lastStep = () => (active ? active.file.steps[active.file.steps.length - 1] : undefined);

  async function start(name: string, stateChanging: boolean): Promise<void> {
    const url = page.url();
    const id = newCaseId(cfg, name);
    const snapshot = (await context.storageState()) as StorageState;
    saveState(cfg, id, snapshot);
    const startPath = pathOf(url, cfg.builds[build]);
    const file: CaseFile = {
      schemaVersion: 1,
      id,
      name,
      notes: [],
      createdAt: new Date().toISOString(),
      device: cfg.device,
      stateChanging,
      startPath: { [build]: startPath },
      steps: [{ n: 0, action: 'goto', label: `open ${startPath}` }],
      bound: false,
    };
    tap.take();
    tap.step = 0;
    active = { file, urlTrail: [] };
    log(`● recording "${name}" (${id}) from ${startPath}`);
    // Reload so the events fired while the start page loads belong to the case.
    await page.goto(url, { waitUntil: 'load' }).catch(() => {});
    await push();
  }

  async function stop(): Promise<void> {
    if (!active) return;
    const done = active;
    await flushPage(page);
    await tap.settle(cfg.settleMs);
    const last = done.file.steps[done.file.steps.length - 1];
    last.urlAfter = { ...(last.urlAfter || {}), [build]: pathOf(page.url(), cfg.builds[build]) };
    done.urlTrail = done.file.steps.map((s) => s.urlAfter?.[build] || '');
    const events = tap.take();
    active = null;
    saveCase(cfg, done.file);
    saveRecording(cfg, { caseId: done.file.id, build, recordedAt: new Date().toISOString(), urlTrail: done.urlTrail, events });
    saved.push(done.file.id);
    message = `Saved "${done.file.name}": ${done.file.steps.length - 1} steps, ${events.length} events.`;
    log(`■ saved ${done.file.id}: ${done.file.steps.length - 1} steps, ${events.length} events`);
    await push();
  }

  function onAction(msg: PageMessage): void {
    if (!active) return;
    const prev = lastStep()!;
    // The page URL at the moment of an action is where the previous step ended up.
    prev.urlAfter = { ...(prev.urlAfter || {}), [build]: pathOf(String(msg.url || page.url()), cfg.builds[build]) };
    // Two scrolls of the same thing in a row are one step that ends at the later position.
    const sameTarget = JSON.stringify(prev.targets?.[build] || []) === JSON.stringify(Array.isArray(msg.selectors) ? msg.selectors : []);
    if (msg.action === 'scroll' && prev.action === 'scroll' && sameTarget) {
      prev.value = String(msg.value);
      prev.label = String(msg.label);
      return;
    }
    const step: Step = { n: active.file.steps.length, action: msg.action, label: String(msg.label || msg.action) };
    if (msg.value !== undefined) step.value = String(msg.value);
    if (msg.secret) step.secret = true;
    if (Array.isArray(msg.selectors)) step.targets = { [build]: msg.selectors as Selector[] };
    active.file.steps.push(step);
    tap.step = step.n;
    log(`  ${step.n}. ${step.label}`);
  }

  tap.messageHandler = (msg) => {
    if (msg.kind === 'state') return uiState();
    if (msg.kind === 'action') {
      onAction(msg);
      void push();
    } else if (msg.kind === 'action-update') {
      const s = lastStep();
      if (active && s && s.action === 'fill') s.value = String(msg.value ?? '');
    } else if (msg.kind === 'toolbar') {
      if (msg.cmd === 'start' && !active) busy = busy.then(() => start(String(msg.name), !!msg.stateChanging));
      else if (msg.cmd === 'stop') busy = busy.then(() => stop());
      else if (msg.cmd === 'note' && active) active.file.notes.push(String(msg.text));
    }
    return undefined;
  };

  const ticker = setInterval(() => {
    if (active) void push();
  }, 1500);

  try {
    await page.goto(joinUrl(cfg.builds[build], opts.startPath || '/'), { waitUntil: 'domcontentloaded' });
    if (opts.driver) {
      await opts.driver(page);
      await busy;
    } else {
      log(`Recording on the ${build} build (${baseUrl}). Close the browser window when you are done.`);
      await new Promise<void>((resolve) => {
        page.on('close', () => resolve());
        context.on('close', () => resolve());
        session.browser.on('disconnected', () => resolve());
      });
      await busy.catch(() => {});
      if (active) {
        // The window was closed mid-case: keep what was captured rather than lose it.
        const a = active as Active;
        active = null;
        saveCase(cfg, a.file);
        saveRecording(cfg, {
          caseId: a.file.id,
          build,
          recordedAt: new Date().toISOString(),
          urlTrail: a.file.steps.map((s) => s.urlAfter?.[build] || ''),
          events: tap.take(),
        });
        saved.push(a.file.id);
        log(`■ saved ${a.file.id} (window closed before Stop; the last step's events may be incomplete)`);
      }
    }
  } finally {
    clearInterval(ticker);
    await session.close();
  }
  return saved;
}
