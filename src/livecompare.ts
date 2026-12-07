import { BUILTIN_MASKS, eventKey, Masks, matchEvents, MatchResult } from './diff';
import { Absent, buildFindings, buildGroups, CaseReport, findAbsent, Finding, FindingsFile, Group, noteSilentApis, summarize } from './findings';
import { BUILDS, BuildName, CapturedEvent, CaseFile, MaskRule, ReplayResult } from './types';
import { hash, slugify } from './util';

/** An event from a live session: numbered per build, and stamped with the mark that was active. */
export interface LiveEvent extends CapturedEvent {
  id: number;
  /** Name of the manual section the tester had open, if any. */
  mark?: string;
}

/**
 * The unit two live sessions are compared in: one page, or one stretch the
 * tester marked by hand. Nobody replays anything here, so there are no steps;
 * a section is compared once both builds have been in it.
 */
export interface Section {
  key: string;
  /** Order of first visit, from 1. Used as the step number in findings. */
  index: number;
  kind: 'page' | 'mark';
  /** The page path, or the name of the mark. */
  title: string;
  /** How findings refer to it: on /path, or in "name". */
  label: string;
  caseId: string;
  status: 'waiting' | 'compared';
  /** The build that has not been here yet, while status is "waiting". */
  waitingFor?: BuildName;
  events: Record<BuildName, number>;
  /** When the last event arrived on either build. */
  lastTs: number;
  findings: number;
}

export interface LiveResult {
  sections: Section[];
  findings: Finding[];
  groups: Group[];
  absent: Absent[];
  cases: CaseReport[];
  summary: FindingsFile['summary'];
  /** Fields compared by kind rather than by value (two timestamps, two UUIDs). */
  shaped: MaskRule[];
  /** Events of each compared section, for evidence files. */
  eventsOf(section: Section, build: BuildName): LiveEvent[];
}

/** The page an event belongs to: its path, without query, fragment or a trailing slash. */
export function pageKey(page: string | undefined): string {
  if (!page) return '(no page)';
  const path = page.replace(/[?#].*$/, '');
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}

const sectionKey = (e: LiveEvent) => (e.mark ? `mark:${e.mark}` : `page:${pageKey(e.page)}`);

/**
 * Compare what two builds have sent so far in a live session.
 *
 * Events are matched inside a section first and then across sections, so an
 * event that fired one page early or late is reported once, as fired on a
 * different page, and not as missing here and extra there. A section only one
 * build has visited is left waiting: the tester has simply not got there yet.
 */
export function compareLive(
  events: Record<BuildName, LiveEvent[]>,
  opts: { masks: MaskRule[]; internalApis: string[]; extras?: boolean },
): LiveResult {
  const byKey = new Map<string, Section>();
  const members = new Map<string, Record<BuildName, LiveEvent[]>>();
  const all = BUILDS.flatMap((b) => events[b].map((e) => ({ b, e }))).sort((x, y) => x.e.ts - y.e.ts || x.e.id - y.e.id);
  for (const { b, e } of all) {
    const key = sectionKey(e);
    let s = byKey.get(key);
    if (!s) {
      const kind = e.mark ? 'mark' : 'page';
      const title = e.mark || pageKey(e.page);
      s = {
        key,
        index: byKey.size + 1,
        kind,
        title,
        label: kind === 'mark' ? `in "${title}"` : `on ${title}`,
        caseId: `${kind}-${slugify(title).slice(0, 40)}-${hash(key).slice(0, 6)}`,
        status: 'waiting',
        events: { reference: 0, candidate: 0 },
        lastTs: 0,
        findings: 0,
      };
      byKey.set(key, s);
      members.set(key, { reference: [], candidate: [] });
    }
    s.events[b]++;
    s.lastTs = Math.max(s.lastTs, e.ts);
    members.get(key)![b].push(e);
  }
  const sections = [...byKey.values()];
  for (const s of sections) {
    if (s.events.reference && s.events.candidate) s.status = 'compared';
    else s.waitingFor = s.events.reference ? 'candidate' : 'reference';
  }
  const compared = sections.filter((s) => s.status === 'compared');

  // The section is the step: matchEvents then pairs within a section before it looks across them.
  const staged = (b: BuildName) => compared.flatMap((s) => members.get(s.key)![b].map((e) => ({ ...e, step: s.index })));
  const ref = staged('reference');
  const cand = staged('candidate');
  const masks = new Masks([...BUILTIN_MASKS, ...opts.masks]);
  masks.byShape = true;
  const extras = !!opts.extras;
  masks.ignoreExtras = !extras;
  const match = matchEvents(ref, cand, masks);

  // One page list for every case, so a finding can name the other page an event fired on.
  const steps: CaseFile['steps'] = sections.map((s) => ({ n: s.index, action: 'goto', label: s.label }));
  const runs = Object.fromEntries(
    BUILDS.map((b) => [b, { build: b, ok: true, steps: sections.map((s) => ({ n: s.index, ok: true, url: s.kind === 'page' ? s.title : '' })), events: [] }]),
  ) as unknown as Record<BuildName, ReplayResult>;
  const count = (list: CapturedEvent[], step: number) => {
    const m = new Map<string, number>();
    for (const e of list) if (e.compared && e.step === step) m.set(eventKey(e), (m.get(eventKey(e)) || 0) + 1);
    return m;
  };

  const findings: Finding[] = [];
  const cases: CaseReport[] = [];
  for (const s of compared) {
    const part: MatchResult = {
      pairs: match.pairs.filter((p) => p.ref.step === s.index),
      missing: match.missing.filter((e) => e.step === s.index),
      extra: match.extra.filter((e) => e.step === s.index),
      refCounts: count(ref, s.index),
      candCounts: count(cand, s.index),
    };
    const c: CaseFile = {
      schemaVersion: 1,
      id: s.caseId,
      name: s.kind === 'mark' ? s.title : `Page ${s.title}`,
      notes: [],
      createdAt: new Date(s.lastTs).toISOString(),
      device: '',
      stateChanging: false,
      startPath: {},
      steps,
      bound: true,
    };
    const list = buildFindings(c, part, runs, BUILDS.map((b) => `evidence/${s.caseId}/${b}.events.json`), { extras });
    for (const f of list) restate(f, sections);
    s.findings = list.length;
    findings.push(...list);
    cases.push({
      id: s.caseId,
      name: c.name,
      status: 'compared',
      stateChanging: false,
      calibrated: false,
      steps: 0,
      events: { ...s.events },
      fidelity: { checked: false, ok: true, urlMismatches: [], eventMismatches: [] },
      autoBoundSteps: [],
      findings: list.length,
    });
  }

  const totals: Record<BuildName, Map<string, number>> = { reference: new Map(), candidate: new Map() };
  for (const [b, list] of [['reference', ref], ['candidate', cand]] as Array<[BuildName, LiveEvent[]]>) {
    for (const e of list) if (e.compared) totals[b].set(`${e.vendor}|${e.transport}`, (totals[b].get(`${e.vendor}|${e.transport}`) || 0) + 1);
  }
  const absent = (compared.length ? findAbsent(totals) : []).filter((a) => extras || a.build === 'candidate');
  noteSilentApis(absent, opts.internalApis);
  const groups = buildGroups(findings, absent);
  return {
    sections,
    findings,
    groups,
    absent,
    cases,
    summary: summarize(cases, findings, groups),
    shaped: masks.shapedRules(),
    eventsOf: (s, b) => members.get(s.key)?.[b] || [],
  };
}

/**
 * Findings are worded for a replayed case, with numbered steps. Say the same
 * thing in terms of pages, and rate a count difference as low: a person does
 * not scroll or tap exactly the same way twice.
 */
function restate(f: Finding, sections: Section[]): void {
  const at = (n: number) => sections.find((s) => s.index === n);
  for (const s of sections) f.summary = f.summary.split(`at step ${s.index} (${s.label})`).join(s.label);
  if (f.type === 'step_mismatch' && f.steps) {
    const from = at(f.steps.expected);
    const to = at(f.steps.actual);
    if (from && to) {
      f.summary = f.summary.replace(
        `fired at step ${f.steps.expected} on the reference build and at step ${f.steps.actual} on the candidate build.`,
        `fired ${from.label} on the reference build and ${to.label} on the candidate build.`,
      );
    }
  }
  if (f.type === 'count_mismatch') {
    f.severity = 'low';
    f.summary = f.summary.replace(' in this case.', ` ${at(f.case.step)?.label || 'in this section'}.`);
  }
  f.verify = 'npx parity live';
}
