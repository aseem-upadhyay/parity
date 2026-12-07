import { DiffEntry, DiffKind, eventKey, MatchResult } from './diff';
import { BuildName, CapturedEvent, CaseFile, MaskRule, ReplayResult } from './types';
import { hash } from './util';

export const SCHEMA_VERSION = '1.0';

export type FindingType = 'missing_event' | 'extra_event' | 'count_mismatch' | 'attribute_mismatch' | 'step_mismatch';
export type Severity = 'high' | 'medium' | 'low';

export interface EventOut {
  step: number;
  name: string;
  endpoint: string;
  method?: string;
  data: unknown;
}

export interface FindingDiff extends DiffEntry {
  signature: string;
}

export interface Finding {
  id: string;
  type: FindingType;
  severity: Severity;
  /** One sentence a person or an agent can act on. */
  summary: string;
  vendor: string;
  transport: 'network' | 'datalayer';
  event: string;
  endpoint: string;
  case: { id: string; name: string; step: number; action: string };
  /** Page path on each build when the step finished. */
  url: Partial<Record<BuildName, string>>;
  count?: { expected: number; actual: number };
  steps?: { expected: number; actual: number };
  diffs: FindingDiff[];
  /** The `signature` of every group this finding belongs to. Findings that share one are fixed by the same change. */
  signatures: string[];
  /** The event as the reference build sent it. */
  expected: EventOut | null;
  /** The event as the candidate build sent it. */
  actual: EventOut | null;
  /** Where the reference build fired the event, when the browser exposed the call site. */
  origin?: string;
  evidence: string[];
  /** Command that re-runs only this case, to confirm a fix. */
  verify: string;
}

export interface Group {
  signature: string;
  summary: string;
  vendor: string;
  transport: string;
  /** The first affected event; `events` lists all of them. */
  event: string;
  events: string[];
  type: FindingType;
  kind?: DiffKind;
  path?: string;
  occurrences: number;
  cases: string[];
  findingIds: string[];
  example: { expected?: unknown; actual?: unknown };
}

export interface CaseReport {
  id: string;
  name: string;
  status: 'compared' | 'replay_failed_reference' | 'replay_failed_candidate';
  stateChanging: boolean;
  calibrated: boolean;
  steps: number;
  error?: string;
  failedStep?: number;
  events: Record<BuildName, number>;
  /** Did the automated run on the reference build follow the manual recording? */
  fidelity: { checked: boolean; ok: boolean; urlMismatches: Array<{ step: number; recorded: string; replayed: string }>; eventMismatches: Array<{ event: string; recorded: number; replayed: number }> };
  /** Steps whose candidate selector was carried over automatically rather than confirmed by a tester. */
  autoBoundSteps: number[];
  findings: number;
}

export interface FindingsFile {
  schemaVersion: string;
  tool: { name: string; version: string };
  run: { id: string; startedAt: string; finishedAt: string; tester: string; platform: string };
  builds: Record<BuildName, { baseUrl: string; commit: string }>;
  device: string;
  comparison: {
    sourceOfTruth: 'reference';
    orderWithinStep: 'ignored';
    masks: { builtin: MaskRule[]; configured: MaskRule[]; calibrated: MaskRule[] };
    ignoredEvents: string[];
    notCompared: Array<{ vendor: string; reason: string }>;
    unstable: Array<{ case: string; event: string }>;
    /** Vendor channels that one build never used in this run. */
    absent: Absent[];
    /** "ignored": what only the candidate sends was left out, so no finding says the candidate sends too much. */
    candidateExtras?: 'ignored' | 'reported';
    /** "live": a tester used both builds by hand and nothing was replayed. Left out for a replayed run. */
    mode?: 'replay' | 'live';
    /** Live mode: pages or marked sections only one build was taken to, which were therefore not compared. */
    oneSided?: Array<{ section: string; onlyOn: BuildName; events: number }>;
  };
  cases: CaseReport[];
  summary: {
    cases: { total: number; compared: number; replayFailed: number };
    findings: { total: number; byType: Record<string, number>; bySeverity: Record<string, number>; byVendor: Record<string, number> };
    groups: number;
  };
  groups: Group[];
  findings: Finding[];
}

const SEVERITY: Record<FindingType, Severity> = {
  missing_event: 'high',
  attribute_mismatch: 'high',
  count_mismatch: 'medium',
  extra_event: 'medium',
  step_mismatch: 'low',
};

const out = (e: CapturedEvent): EventOut => ({ step: e.step, name: e.name, endpoint: e.endpoint, method: e.method, data: e.data });

const whereOf = (vendor: string, transport: string, endpoint: string) =>
  transport === 'datalayer' ? `${vendor} data layer (${endpoint})` : `${vendor} network hit`;
const where = (e: CapturedEvent) => whereOf(e.vendor, e.transport, e.endpoint);

/** The same attribute differing the same way is one root cause, whichever event carries it. */
const diffSignature = (vendor: string, transport: string, d: DiffEntry) =>
  `${vendor}:${transport}:${d.kind}:${d.path}#${hash(d.expected, d.actual)}`;

function show(v: unknown): string {
  const s = JSON.stringify(v);
  if (s === undefined) return 'nothing';
  return s.length > 80 ? s.slice(0, 77) + '…' : s;
}

export function describeDiff(event: string, d: DiffEntry): string {
  switch (d.kind) {
    case 'attribute_missing':
      return `"${event}" is missing attribute ${d.path} (reference sends ${show(d.expected)}).`;
    case 'attribute_extra':
      return `"${event}" has extra attribute ${d.path} = ${show(d.actual)} that the reference does not send.`;
    case 'type_mismatch':
      return `"${event}" attribute ${d.path} has a different type: reference ${show(d.expected)}, candidate ${show(d.actual)}.`;
    default:
      return `"${event}" attribute ${d.path} differs: reference ${show(d.expected)}, candidate ${show(d.actual)}.`;
  }
}

/** Turn the matched events of one case into findings. */
export function buildFindings(
  c: CaseFile,
  match: MatchResult,
  runs: Record<BuildName, ReplayResult>,
  evidence: string[],
  /** extras false: an event only the candidate sends, or sends more often, is not a finding. */
  opts: { extras?: boolean } = {},
): Finding[] {
  const findings: Finding[] = [];
  const seen = new Map<string, number>();
  const urlAt = (build: BuildName, step: number) => runs[build].steps.find((s) => s.n === step)?.url;
  const actionAt = (step: number) => c.steps.find((s) => s.n === step)?.label || `step ${step}`;
  const at = (step: number) => `at step ${step} (${actionAt(step)})`;
  const shots = (step: number) =>
    (['reference', 'candidate'] as BuildName[])
      .map((b) => runs[b].steps.find((s) => s.n === step)?.screenshot)
      .filter((s): s is string => !!s);

  const make = (
    type: FindingType,
    e: CapturedEvent,
    step: number,
    summary: string,
    parts: Partial<Finding>,
    diffs: FindingDiff[] = [],
  ): Finding => {
    // The id is built from the event's own keys, not the differing values, so it is the same on every run.
    const keys = diffs.length
      ? diffs.map((d) => `${e.vendor}:${e.transport}:${e.name}:${d.kind}:${d.path}`)
      : [`${e.vendor}:${e.transport}:${e.name}:${type}`];
    const signatures = diffs.length ? [...new Set(diffs.map((d) => d.signature))] : keys;
    const base = hash(c.id, step, eventKey(e), type, keys);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return {
      id: `f_${hash(base, n)}`,
      type,
      severity: SEVERITY[type],
      summary,
      vendor: e.vendor,
      transport: e.transport,
      event: e.name,
      endpoint: e.endpoint,
      case: { id: c.id, name: c.name, step, action: actionAt(step) },
      url: { reference: urlAt('reference', step), candidate: urlAt('candidate', step) },
      diffs,
      signatures,
      expected: null,
      actual: null,
      evidence: [...evidence, ...shots(step)],
      verify: `npx parity run --case ${c.id}`,
      ...parts,
    };
  };

  for (const p of match.pairs) {
    if (p.diffs.length) {
      const diffs: FindingDiff[] = p.diffs.map((d) => ({ ...d, signature: diffSignature(p.ref.vendor, p.ref.transport, d) }));
      const head = describeDiff(p.ref.name, p.diffs[0]);
      const summary = p.diffs.length > 1 ? `${head} ${p.diffs.length - 1} more attribute difference(s) on the same event.` : head;
      findings.push(
        make('attribute_mismatch', p.ref, p.ref.step, `${where(p.ref)}: ${summary}`, { expected: out(p.ref), actual: out(p.cand), origin: p.ref.origin }, diffs),
      );
    }
    if (p.stepMismatch && !p.ref.presence) {
      findings.push(
        make(
          'step_mismatch',
          p.ref,
          p.ref.step,
          `${where(p.ref)}: "${p.ref.name}" fired at step ${p.ref.step} on the reference build and at step ${p.cand.step} on the candidate build.`,
          { expected: out(p.ref), actual: out(p.cand), origin: p.ref.origin, steps: { expected: p.ref.step, actual: p.cand.step } },
        ),
      );
    }
  }

  const leftover = (list: CapturedEvent[], side: 'missing' | 'extra') => {
    const byKey = new Map<string, CapturedEvent[]>();
    for (const e of list) byKey.set(eventKey(e), [...(byKey.get(eventKey(e)) || []), e]);
    for (const [key, events] of byKey) {
      const expected = match.refCounts.get(key) || 0;
      const actual = match.candCounts.get(key) || 0;
      const first = events[0];
      if (side === 'missing' && actual === 0) {
        for (const e of events) {
          findings.push(
            make('missing_event', e, e.step, `${where(e)}: "${e.name}" is not sent by the candidate build ${at(e.step)}.`, {
              expected: out(e),
              origin: e.origin,
              count: { expected, actual },
            }),
          );
        }
      } else if (side === 'extra' && expected === 0) {
        for (const e of events) {
          findings.push(
            make('extra_event', e, e.step, `${where(e)}: "${e.name}" is sent by the candidate build ${at(e.step)} but never by the reference build.`, {
              actual: out(e),
              count: { expected, actual },
            }),
          );
        }
      } else if (!first.presence) {
        // For an event compared only on whether it fires, how often it fired is not a finding.
        findings.push(
          make(
            'count_mismatch',
            first,
            first.step,
            `${where(first)}: "${first.name}" is sent ${expected} time(s) by the reference build and ${actual} time(s) by the candidate build in this case.`,
            {
              expected: side === 'missing' ? out(first) : null,
              actual: side === 'extra' ? out(first) : null,
              origin: side === 'missing' ? first.origin : undefined,
              count: { expected, actual },
            },
          ),
        );
      }
    }
  };
  leftover(match.missing, 'missing');
  if (opts.extras !== false) leftover(match.extra, 'extra');
  return findings;
}

function groupSummary(f: Finding): string {
  switch (f.type) {
    case 'missing_event':
      return `"${f.event}" is not sent by the candidate build.`;
    case 'extra_event':
      return `"${f.event}" is sent by the candidate build but never by the reference build.`;
    case 'count_mismatch':
      return `"${f.event}" is sent a different number of times (for example reference ${f.count?.expected}, candidate ${f.count?.actual}).`;
    case 'step_mismatch':
      return `"${f.event}" fires on a different step.`;
    default:
      return f.summary;
  }
}

/** A vendor channel that one build never used in the whole run. */
export interface Absent {
  vendor: string;
  transport: 'network' | 'datalayer';
  build: BuildName;
  /** Set when the absence may be a gap in what was captured and not a difference between the builds. */
  note?: string;
}

/** Which vendor channels sent nothing at all on one build, across the compared cases. */
export function findAbsent(totals: Record<BuildName, Map<string, number>>): Absent[] {
  const out: Absent[] = [];
  const keys = new Set([...totals.reference.keys(), ...totals.candidate.keys()]);
  for (const k of [...keys].sort()) {
    const [vendor, transport] = k.split('|') as [string, Absent['transport']];
    if (!totals.reference.get(k)) out.push({ vendor, transport, build: 'reference' });
    else if (!totals.candidate.get(k)) out.push({ vendor, transport, build: 'candidate' });
  }
  return out;
}

const channel = (a: Absent) => `${a.vendor} ${a.transport === 'datalayer' ? 'data layer' : 'network hits'}`;
const absentSummary = (a: Absent, events: string[]) =>
  (a.build === 'reference'
    ? `${channel(a)}: the reference build sends no ${a.vendor} ${a.transport} events at all; the candidate sends ${events.length} kind(s), e.g. ${events.slice(0, 3).map((e) => `"${e}"`).join(', ')}.`
    : `${channel(a)}: the candidate build sends no ${a.vendor} ${a.transport} events at all; the reference sends ${events.length} kind(s), e.g. ${events.slice(0, 3).map((e) => `"${e}"`).join(', ')}.`) +
  (a.note ? ' This may be a gap in what was captured and not a difference: read the note under comparison.absent first.' : '');

/**
 * An internal API is listed in the config because the builds send events to it.
 * When the reference build sent it nothing at all, the likelier explanation is
 * that it sends them to an address the pattern does not match.
 */
export function noteSilentApis(absent: Absent[], internalApis: string[]): void {
  for (const a of absent) {
    if (a.build !== 'reference' || a.transport !== 'network' || !internalApis.includes(a.vendor)) continue;
    a.note =
      `The reference build sent nothing to "${a.vendor}" in this run. Before acting on the extra-event findings, check whether it sends ` +
      `these events to an address that the "${a.vendor}" pattern under internalApis does not match: run "npx parity discover" on the ` +
      `reference build and read the request paths it lists.`;
  }
}

/**
 * Collapse findings that share a root cause, most frequent first.
 *  - The same attribute differing the same way on several events is one cause
 *    (typically a parameter set once and attached to every event).
 *  - A vendor channel that one build never uses is one cause, not one per event.
 * Each finding's `signatures` (and each diff's `signature`) is set to the groups it
 * landed in, so the two lists join on signature.
 */
export function buildGroups(findings: Finding[], absent: Absent[] = []): Group[] {
  const groups = new Map<string, Group & { events: string[] }>();
  const absentKey = (f: Finding) => {
    const side = f.type === 'extra_event' ? 'reference' : f.type === 'missing_event' ? 'candidate' : null;
    if (!side) return null;
    const a = absent.find((x) => x.vendor === f.vendor && x.transport === f.transport && x.build === side);
    return a ? { a, signature: `${a.vendor}:${a.transport}:absent_on_${a.build}` } : null;
  };

  for (const f of findings) {
    const abs = absentKey(f);
    const entries: Array<{ signature: string; diff?: FindingDiff }> = abs
      ? [{ signature: abs.signature }]
      : f.diffs.length
        ? f.diffs.map((d) => ({ signature: diffSignature(f.vendor, f.transport, d), diff: d }))
        : [{ signature: `${f.vendor}:${f.transport}:${f.event}:${f.type}` }];
    for (const e of entries) if (e.diff) e.diff.signature = e.signature;
    f.signatures = [...new Set(entries.map((e) => e.signature))];
    for (const { signature, diff } of entries) {
      let g = groups.get(signature);
      if (!g) {
        g = {
          signature,
          summary: '',
          vendor: f.vendor,
          transport: f.transport,
          event: f.event,
          events: [],
          type: f.type,
          kind: diff?.kind,
          path: diff?.path,
          occurrences: 0,
          cases: [],
          findingIds: [],
          example: diff ? { expected: diff.expected, actual: diff.actual } : { expected: f.expected?.data, actual: f.actual?.data },
        };
        groups.set(signature, g);
      }
      g.occurrences++;
      if (!g.events.includes(f.event)) g.events.push(f.event);
      if (!g.cases.includes(f.case.id)) g.cases.push(f.case.id);
      if (!g.findingIds.includes(f.id)) g.findingIds.push(f.id);
      if (!g.summary) {
        g.summary = abs
          ? ''
          : `${whereOf(f.vendor, f.transport, f.endpoint)}: ${diff ? describeDiff(f.event, diff) : groupSummary(f)}`;
      }
    }
  }

  for (const g of groups.values()) {
    const a = absent.find((x) => g.signature === `${x.vendor}:${x.transport}:absent_on_${x.build}`);
    if (a) g.summary = absentSummary(a, g.events);
    else if (g.kind && g.events.length > 1) {
      // Name every affected event so the fix can be checked against all of them.
      g.summary = g.summary
        .replace(`"${g.event}"`, `"${g.event}" and ${g.events.length - 1} other event(s)`)
        .replace(' other event(s) is missing ', ' other event(s) are missing ')
        .replace(' other event(s) has ', ' other event(s) have ');
    }
  }
  return [...groups.values()].sort((a, b) => b.occurrences - a.occurrences || a.signature.localeCompare(b.signature));
}

export function summarize(cases: CaseReport[], findings: Finding[], groups: Group[]): FindingsFile['summary'] {
  const tally = (key: (f: Finding) => string) => {
    const m: Record<string, number> = {};
    for (const f of findings) m[key(f)] = (m[key(f)] || 0) + 1;
    return m;
  };
  return {
    cases: {
      total: cases.length,
      compared: cases.filter((c) => c.status === 'compared').length,
      replayFailed: cases.filter((c) => c.status !== 'compared').length,
    },
    findings: { total: findings.length, byType: tally((f) => f.type), bySeverity: tally((f) => f.severity), byVendor: tally((f) => f.vendor) },
    groups: groups.length,
  };
}
