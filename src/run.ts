import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launch } from './browser';
import { bundleRun } from './bundle';
import { loadRecording, selectCases } from './cases';
import { BUILTIN_MASKS, calibrate, eventKey, Masks, matchEvents } from './diff';
import { buildFindings, buildGroups, CaseReport, Finding, findAbsent, FindingsFile, noteSilentApis, SCHEMA_VERSION, summarize } from './findings';
import { renderReport } from './report';
import { replayCase } from './replay';
import { validateFindings } from './schema';
import { BuildName, CaseFile, Config, Recording, ReplayResult } from './types';
import { displayUrl, runId, writeJson } from './util';
import { buildRegistry, notCompared } from './vendors';

export interface RunOptions {
  only?: string;
  calibrate: boolean;
  headless: boolean;
  bundle?: boolean;
  log?: (line: string) => void;
}

export interface RunOutput {
  runDir: string;
  zip?: string;
  file: FindingsFile;
}

export function toolVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

/** Does the automated run on the reference build follow what the tester recorded by hand? */
export function fidelityOf(recording: Recording | undefined, replay: ReplayResult): CaseReport['fidelity'] {
  if (!recording) return { checked: false, ok: true, urlMismatches: [], eventMismatches: [] };
  const urlMismatches: CaseReport['fidelity']['urlMismatches'] = [];
  for (const s of replay.steps) {
    const recorded = recording.urlTrail[s.n];
    if (recorded && recorded !== s.url) urlMismatches.push({ step: s.n, recorded, replayed: s.url });
  }
  const count = (events: ReplayResult['events']) => {
    const m = new Map<string, number>();
    for (const e of events) if (e.compared) m.set(eventKey(e), (m.get(eventKey(e)) || 0) + 1);
    return m;
  };
  const a = count(recording.events);
  const b = count(replay.events);
  const eventMismatches: CaseReport['fidelity']['eventMismatches'] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if ((a.get(k) || 0) !== (b.get(k) || 0)) eventMismatches.push({ event: k, recorded: a.get(k) || 0, replayed: b.get(k) || 0 });
  }
  return { checked: true, ok: !urlMismatches.length && !eventMismatches.length, urlMismatches, eventMismatches };
}

export const FAIL_ON = ['high', 'medium', 'low', 'any'];

/** Why a run should exit non-zero under --fail-on, or undefined when it should not. */
export function failureOf(file: FindingsFile, failOn: string): string | undefined {
  const s = file.summary;
  // A case that was not replayed was not checked, so it cannot count as passing.
  if (s.cases.replayFailed) return `${s.cases.replayFailed} case(s) could not be replayed`;
  const levels = failOn === 'high' ? ['high'] : failOn === 'medium' ? ['high', 'medium'] : ['high', 'medium', 'low'];
  const n = levels.reduce((sum, l) => sum + (s.findings.bySeverity[l] || 0), 0);
  if (!n) return undefined;
  return levels.length === 3 ? `${n} finding(s)` : `${n} finding(s) of ${failOn} severity${failOn === 'high' ? '' : ' or higher'}`;
}

/**
 * Validate the findings and write findings.json. A file that fails validation
 * is a bug in this tool, not in the run, so the data is kept beside it rather
 * than thrown away with the minutes of replay that produced it.
 */
export function saveFindings(runDir: string, file: FindingsFile): void {
  const problems = validateFindings(file);
  if (problems.length) {
    const kept = path.join(runDir, 'findings.invalid.json');
    writeJson(kept, file);
    throw new Error(`The findings do not match schema/findings.schema.json, so no report or bundle was made. They are saved in ${kept}.\n  ${problems.join('\n  ')}`);
  }
  writeJson(path.join(runDir, 'findings.json'), file);
}

interface CaseRun {
  c: CaseFile;
  report: CaseReport;
  runs?: Record<BuildName, ReplayResult>;
  evidence: string[];
}

/** Replay every case on both builds, compare the events, and write the findings bundle. */
export async function runSuite(cfg: Config, opts: RunOptions): Promise<RunOutput> {
  const log = opts.log || (() => {});
  const cases = selectCases(cfg, opts.only);
  const id = runId();
  const runDir = path.join(cfg.runsDir, id);
  fs.mkdirSync(runDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const configured = [...(cfg.masks || []), ...(cfg.ignoreKeys || [])];
  const masks = new Masks([...BUILTIN_MASKS, ...configured]);
  const extras = !!cfg.reportCandidateExtras;
  masks.ignoreExtras = !extras;
  let browser = await launch(opts.headless);
  const done: CaseRun[] = [];
  // A case that breaks the browser is reported as that case failing; it must not cost the results of the others.
  const replay = async (c: CaseFile, build: BuildName, screenshotsDir?: string): Promise<ReplayResult> => {
    try {
      if (!browser.isConnected()) browser = await launch(opts.headless);
      return await replayCase(cfg, c, build, { headless: opts.headless, browser, screenshotsDir });
    } catch (err) {
      const error = err instanceof Error ? err.message.split('\n')[0] : String(err);
      return { build, ok: false, failedStep: 0, error, steps: [], events: [] };
    }
  };

  try {
    for (const c of cases) {
      log(`▶ ${c.id}`);
      const evDir = path.join(runDir, 'evidence', c.id);
      const rel = (r: ReplayResult) => {
        for (const s of r.steps) if (s.screenshot) s.screenshot = path.relative(runDir, s.screenshot).split(path.sep).join('/');
        return r;
      };
      const report: CaseReport = {
        id: c.id,
        name: c.name,
        status: 'compared',
        stateChanging: c.stateChanging,
        calibrated: false,
        steps: c.steps.length - 1,
        events: { reference: 0, candidate: 0 },
        fidelity: { checked: false, ok: true, urlMismatches: [], eventMismatches: [] },
        autoBoundSteps: [],
        findings: 0,
      };
      const entry: CaseRun = { c, report, evidence: [] };
      done.push(entry);
      const save = (build: BuildName, r: ReplayResult) => {
        const file = path.join(evDir, `${build}.events.json`);
        writeJson(file, { build, ok: r.ok, steps: r.steps, events: r.events });
        entry.evidence.push(path.relative(runDir, file).split(path.sep).join('/'));
      };

      const ref = rel(await replay(c, 'reference', evDir));
      save('reference', ref);
      report.events.reference = ref.events.length;
      if (!ref.ok) {
        report.status = 'replay_failed_reference';
        report.error = ref.error;
        report.failedStep = ref.failedStep;
        log(`  ✗ could not replay on the reference build at step ${ref.failedStep}: ${ref.error}`);
        continue;
      }
      report.fidelity = fidelityOf(loadRecording(cfg, c.id), ref);

      const cand = rel(await replay(c, 'candidate', evDir));
      save('candidate', cand);
      report.events.candidate = cand.events.length;
      report.autoBoundSteps = cand.steps.filter((s) => s.autoBound).map((s) => s.n);
      if (!cand.ok) {
        report.status = 'replay_failed_candidate';
        report.error = cand.error;
        report.failedStep = cand.failedStep;
        log(`  ✗ could not replay on the candidate build at step ${cand.failedStep}: ${cand.error}`);
        continue;
      }
      entry.runs = { reference: ref, candidate: cand };

      // A second reference run shows which fields change on every run. Skipped for
      // cases that change backend data, so they are not submitted a third time.
      if (opts.calibrate && !c.stateChanging) {
        const again = await replay(c, 'reference');
        if (again.ok) {
          calibrate(c.id, ref.events, again.events, masks);
          report.calibrated = true;
        }
      }
      log(`  reference ${ref.events.length} events, candidate ${cand.events.length} events`);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  // Compare only after every case has run, so a mask learned in one case applies to all.
  const findings: Finding[] = [];
  const totals: Record<BuildName, Map<string, number>> = { reference: new Map(), candidate: new Map() };
  for (const entry of done) {
    if (!entry.runs) continue;
    const { c, runs } = entry;
    const match = matchEvents(runs.reference.events, runs.candidate.events, masks, (k) => masks.unstable.get(`${c.id}|${k}`));
    for (const b of ['reference', 'candidate'] as BuildName[]) {
      for (const e of runs[b].events) {
        if (!e.compared) continue;
        const k = `${e.vendor}|${e.transport}`;
        totals[b].set(k, (totals[b].get(k) || 0) + 1);
      }
    }
    const list = buildFindings(c, match, runs, entry.evidence, { extras });
    entry.report.findings = list.length;
    findings.push(...list);
  }

  const reg = buildRegistry(cfg);
  // A channel only the candidate uses is extra data too.
  const absent = findAbsent(totals).filter((a) => extras || a.build === 'candidate');
  noteSilentApis(
    absent,
    reg.internal.map((a) => a.name),
  );
  const groups = buildGroups(findings, absent);
  const caseReports = done.map((d) => d.report);
  const file: FindingsFile = {
    schemaVersion: SCHEMA_VERSION,
    tool: { name: 'parity', version: toolVersion() },
    run: { id, startedAt, finishedAt: new Date().toISOString(), tester: cfg.tester || '', platform: `${os.platform()} ${os.arch()}, node ${process.versions.node}` },
    builds: {
      reference: { baseUrl: displayUrl(cfg.builds.reference), commit: cfg.builds.reference.commit || '' },
      candidate: { baseUrl: displayUrl(cfg.builds.candidate), commit: cfg.builds.candidate.commit || '' },
    },
    device: cfg.device,
    comparison: {
      sourceOfTruth: 'reference',
      orderWithinStep: 'ignored',
      candidateExtras: extras ? 'reported' : 'ignored',
      masks: { builtin: BUILTIN_MASKS, configured, calibrated: masks.learnedRules() },
      ignoredEvents: cfg.ignoreEvents || [],
      notCompared: notCompared(cfg, reg),
      absent,
      unstable: [...masks.unstable.keys()].sort().map((k) => {
        const i = k.indexOf('|');
        return { case: k.slice(0, i), event: k.slice(i + 1) };
      }),
    },
    cases: caseReports,
    summary: summarize(caseReports, findings, groups),
    groups,
    findings,
  };

  saveFindings(runDir, file);
  fs.writeFileSync(path.join(runDir, 'report.html'), renderReport(file));
  const zip = opts.bundle === false ? undefined : bundleRun(runDir);
  return { runDir, zip, file };
}
