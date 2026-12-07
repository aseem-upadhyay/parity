import { CapturedEvent, MaskRule } from './types';
import { isPlainObject, pointerCovers, pointerSegment } from './util';

export type DiffKind = 'attribute_missing' | 'attribute_extra' | 'value_mismatch' | 'type_mismatch';

export interface DiffEntry {
  path: string;
  kind: DiffKind;
  expected?: unknown;
  actual?: unknown;
}

export const eventKey = (e: CapturedEvent) => `${e.vendor}|${e.transport}|${e.name}`;

/** Fields that are different on every hit by design. Calibration finds the rest. */
export const BUILTIN_MASKS: MaskRule[] = [
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/_p', reason: 'page-load id' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/cid', reason: 'client id' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/sid', reason: 'session id' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/z', reason: 'cache buster' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/tfd', reason: 'time since page load' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/_et', reason: 'engagement time' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/body/_et', reason: 'engagement time' },
  { vendor: 'ga', transport: 'datalayer', name: '*', path: '/gtm.uniqueEventId', reason: 'GTM event counter' },
  { vendor: 'ga', transport: 'datalayer', name: '*', path: '/gtm.start', reason: 'GTM load time' },
  // A function the page hands over to be called back. It is page code, not data, and is never sent to the vendor.
  { vendor: 'ga', transport: 'datalayer', name: '*', path: '/2/event_callback', reason: 'callback function for gtag; not sent to the vendor' },
  { vendor: 'ga', transport: 'datalayer', name: '*', path: '/eventCallback', reason: 'callback function for GTM; not sent to the vendor' },
  { vendor: 'floodlight', transport: 'network', name: '*', path: '/query/ord', reason: 'cache buster' },
  { vendor: 'floodlight', transport: 'network', name: '*', path: '/query/num', reason: 'cache buster' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/_s', reason: 'hit sequence number within the session' },
  { vendor: 'ga', transport: 'network', name: '*', path: '/query/tag_exp', reason: "the Google tag library's own experiment ids" },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/query/expv2[*]', reason: "the pixel library's own experiment ids" },
  { vendor: 'taboola', transport: 'network', name: '*', path: '/query/msa', reason: 'milliseconds since arrival' },
  { vendor: 'google-ads', transport: 'network', name: '*', path: '/query/ec_m', reason: 'auto-detected page selector; describes markup' },
  { vendor: 'google-ads', transport: 'network', name: '*', path: '/query/ec_sel', reason: 'auto-detected page selector; describes markup' },
  { vendor: 'google-ads', transport: 'network', name: '*', path: '/query/emd', reason: 'auto-detected page selector; describes markup' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/query/ts', reason: 'timestamp' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/query/it', reason: 'init timestamp' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/query/rqm', reason: 'request method' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/query/fbp', reason: 'browser id' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/body/ts', reason: 'timestamp' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/body/it', reason: 'init timestamp' },
  { vendor: 'facebook', transport: 'network', name: '*', path: '/body/fbp', reason: 'browser id' },
];

const LEARNED = 'differs between two runs of the reference build';

/**
 * Widen a learned mask so it covers every item of a list, not only the item
 * that happened to differ: /body/events/0/id becomes /body/events/*\/id.
 *
 * Two kinds of index are kept as they are. The top-level list of a data-layer
 * call holds positional arguments (fbq('track', name, {…})), which are not
 * alike. And an index that ends the path means the item itself differed, where
 * widening would hide the whole list.
 */
export function widenPath(data: unknown, path: string): string {
  const segments = path.split('/').slice(1);
  let cur: unknown = data;
  const out = segments.map((raw, i) => {
    const inList = Array.isArray(cur);
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = cur === null || cur === undefined ? undefined : (cur as Record<string, unknown>)[key];
    return inList && i > 0 && i < segments.length - 1 && /^\d+$/.test(raw) ? '*' : raw;
  });
  return '/' + out.join('/');
}

const SHAPES: Array<[string, (v: unknown) => boolean]> = [
  // Seconds or milliseconds since 1970, for dates between 2015 and 2040.
  ['a timestamp', (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d{10}(\d{3})?$/.test(v))) && inEpochRange(Number(v))],
  ['a date and time', (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(v)],
  ['a UUID', (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)],
  ['a random hex id', (v) => typeof v === 'string' && /^[0-9a-f]{16,}$/i.test(v) && /[a-f]/i.test(v) && /\d/.test(v)],
  // What Google's tags give a new browser: a random number and the second it was made, as in GA1.1.1788426964.1795462934.
  ['a browser id', (v) => typeof v === 'string' && /^(GA\d\.\d\.)?\d{6,10}\.\d{10}$/.test(v) && inEpochRange(Number(v.slice(-10)))],
];

function inEpochRange(n: number): boolean {
  const seconds = n > 1e11 ? n / 1000 : n;
  return Number.isInteger(n) && seconds >= 1420070400 && seconds <= 2208988800;
}

/**
 * What kind of generated value both sides hold, when they hold the same kind:
 * two timestamps, two UUIDs. Such a pair differs on every visit and says nothing
 * about the builds. Used only where no second reference run can find these fields.
 */
export function sharedShape(expected: unknown, actual: unknown): string | undefined {
  for (const [kind, test] of SHAPES) if (test(expected) && test(actual)) return kind;
  return undefined;
}

export class Masks {
  /** Learned by running the reference build against itself: key -> volatile paths. */
  learned = new Map<string, Set<string>>();
  /**
   * "caseId|eventKey" for events whose count differs between two reference runs,
   * with the smaller of the two counts: at least 1 means the reference always sends it.
   */
  unstable = new Map<string, number>();
  /**
   * Treat two different values of the same generated kind (two timestamps, two
   * UUIDs) as equal. Off by default; on where nothing calibrates the comparison.
   */
  byShape = false;
  /**
   * Leave out what only the second of the two events has: an attribute or a list
   * item the first does not. On when the comparison only asks whether everything
   * the reference sends is also sent by the candidate.
   */
  ignoreExtras = false;
  /** "eventKey path" -> kind, for every pair of values that byShape let through. */
  shaped = new Map<string, string>();

  constructor(public rules: MaskRule[]) {}

  shapedRules(): MaskRule[] {
    return [...this.shaped].sort().map(([k, kind]) => {
      const cut = k.lastIndexOf(' ');
      const [vendor, transport, ...rest] = k.slice(0, cut).split('|');
      return { vendor, transport: transport as MaskRule['transport'], name: rest.join('|'), path: k.slice(cut + 1), reason: `both builds send ${kind} here; compared by kind, not by value` };
    });
  }

  isMasked(e: CapturedEvent, path: string): boolean {
    for (const r of this.rules) {
      if (r.vendor !== '*' && r.vendor !== e.vendor) continue;
      if (r.transport !== '*' && r.transport !== e.transport) continue;
      if (r.name !== '*' && r.name !== e.name) continue;
      if (pointerCovers(r.path, path)) return true;
    }
    const learned = this.learned.get(eventKey(e));
    if (learned) for (const p of learned) if (pointerCovers(p, path)) return true;
    return false;
  }

  learn(e: CapturedEvent, path: string): void {
    const k = eventKey(e);
    if (!this.learned.has(k)) this.learned.set(k, new Set());
    this.learned.get(k)!.add(path);
  }

  learnedRules(): MaskRule[] {
    const out: MaskRule[] = [];
    for (const [k, paths] of this.learned) {
      const [vendor, transport, ...rest] = k.split('|');
      for (const path of [...paths].sort()) {
        const widened = path.split('/').includes('*');
        out.push({
          vendor,
          transport: transport as MaskRule['transport'],
          name: rest.join('|'),
          path,
          reason: widened ? `${LEARNED}; applied to every item of the list` : LEARNED,
        });
      }
    }
    return out;
  }
}

function typeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** Compare two values attribute by attribute. Types count: "1" and 1 are different. */
export function diffValues(
  expected: unknown,
  actual: unknown,
  path: string,
  masked: (p: string) => boolean,
  out: DiffEntry[],
  /** Says whether two different leaf values should still count as equal. */
  alike?: (expected: unknown, actual: unknown, path: string) => boolean,
): void {
  if (path && masked(path)) return;
  const te = typeOf(expected);
  const ta = typeOf(actual);
  if (te !== ta) {
    // 1700000000 and "1700000000" are still two timestamps; the type difference is reported, the value is not.
    if (te !== 'object' && te !== 'array' && ta !== 'object' && ta !== 'array' && te !== 'null' && ta !== 'null' && alike?.(expected, actual, path || '/')) {
      out.push({ path: path || '/', kind: 'type_mismatch', expected: `(${te})`, actual: `(${ta})` });
      return;
    }
    out.push({ path: path || '/', kind: 'type_mismatch', expected, actual });
    return;
  }
  if (te === 'object') {
    const e = expected as Record<string, unknown>;
    const a = actual as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      const p = `${path}/${pointerSegment(k)}`;
      if (!(k in a)) {
        if (!masked(p)) out.push({ path: p, kind: 'attribute_missing', expected: e[k] });
      } else {
        diffValues(e[k], a[k], p, masked, out, alike);
      }
    }
    for (const k of Object.keys(a)) {
      const p = `${path}/${pointerSegment(k)}`;
      if (!(k in e) && !masked(p)) out.push({ path: p, kind: 'attribute_extra', actual: a[k] });
    }
    return;
  }
  if (te === 'array') {
    const e = expected as unknown[];
    const a = actual as unknown[];
    const n = Math.max(e.length, a.length);
    for (let i = 0; i < n; i++) {
      const p = `${path}/${i}`;
      if (i >= a.length) {
        if (!masked(p)) out.push({ path: p, kind: 'attribute_missing', expected: e[i] });
      } else if (i >= e.length) {
        if (!masked(p)) out.push({ path: p, kind: 'attribute_extra', actual: a[i] });
      } else {
        diffValues(e[i], a[i], p, masked, out, alike);
      }
    }
    return;
  }
  if (expected !== actual && !alike?.(expected, actual, path || '/')) out.push({ path: path || '/', kind: 'value_mismatch', expected, actual });
}

export function diffEvents(ref: CapturedEvent, cand: CapturedEvent, masks: Masks): DiffEntry[] {
  const out: DiffEntry[] = [];
  // Both fired, and that is all that is asked of them.
  if (ref.presence) return out;
  const alike = masks.byShape
    ? (e: unknown, a: unknown, p: string) => {
        const kind = sharedShape(e, a);
        if (kind) masks.shaped.set(`${eventKey(ref)} ${p}`, kind);
        return !!kind;
      }
    : undefined;
  diffValues(ref.data, cand.data, '', (p) => masks.isMasked(ref, p), out, alike);
  if (masks.ignoreExtras) for (let i = out.length - 1; i >= 0; i--) if (out[i].kind === 'attribute_extra') out.splice(i, 1);
  if (ref.transport === 'network' && (ref.method || '') !== (cand.method || '')) {
    out.push({ path: '/@method', kind: 'value_mismatch', expected: ref.method, actual: cand.method });
  }
  if (ref.transport === 'network' && ref.endpoint !== cand.endpoint) {
    out.push({ path: '/@endpoint', kind: 'value_mismatch', expected: ref.endpoint, actual: cand.endpoint });
  }
  return out;
}

export interface Pair {
  ref: CapturedEvent;
  cand: CapturedEvent;
  diffs: DiffEntry[];
  stepMismatch: boolean;
}

export interface MatchResult {
  pairs: Pair[];
  /** In the reference run with no counterpart in the candidate run. */
  missing: CapturedEvent[];
  /** In the candidate run with no counterpart in the reference run. */
  extra: CapturedEvent[];
  refCounts: Map<string, number>;
  candCounts: Map<string, number>;
}

function pairUp(refs: CapturedEvent[], cands: CapturedEvent[], masks: Masks, stepMismatch: boolean, pairs: Pair[]): void {
  if (!refs.length || !cands.length) return;
  const options: Array<{ r: number; c: number; diffs: DiffEntry[] }> = [];
  for (let r = 0; r < refs.length; r++) {
    for (let c = 0; c < cands.length; c++) options.push({ r, c, diffs: diffEvents(refs[r], cands[c], masks) });
  }
  // Closest payloads pair first; ties fall back to the order the events fired in.
  options.sort((x, y) => x.diffs.length - y.diffs.length || x.r - y.r || x.c - y.c);
  const usedR = new Set<number>();
  const usedC = new Set<number>();
  for (const o of options) {
    if (usedR.has(o.r) || usedC.has(o.c)) continue;
    usedR.add(o.r);
    usedC.add(o.c);
    pairs.push({ ref: refs[o.r], cand: cands[o.c], diffs: o.diffs, stepMismatch });
  }
  const restR = refs.filter((_, i) => !usedR.has(i));
  const restC = cands.filter((_, i) => !usedC.has(i));
  refs.length = 0;
  cands.length = 0;
  refs.push(...restR);
  cands.push(...restC);
}

function group(events: CapturedEvent[], keyOf: (e: CapturedEvent) => string): Map<string, CapturedEvent[]> {
  const m = new Map<string, CapturedEvent[]>();
  for (const e of events) {
    const k = keyOf(e);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(e);
  }
  return m;
}

/**
 * Pair the events of two runs of the same case. Events are matched within a
 * step first (order inside a step is ignored), then across steps, so an event
 * that merely fired one step late is not reported as missing plus extra.
 *
 * `unstableFloor` returns, for an event whose count varies between reference
 * runs, the fewest times the reference sent it. Such an event is left out,
 * with one exception: when the reference always sends it and the candidate
 * never does, it is still reported as missing.
 */
export function matchEvents(
  refAll: CapturedEvent[],
  candAll: CapturedEvent[],
  masks: Masks,
  unstableFloor?: (key: string) => number | undefined,
): MatchResult {
  const candKeys = new Set(candAll.filter((e) => e.compared).map(eventKey));
  const keep = (e: CapturedEvent) => {
    if (!e.compared) return false;
    const floor = unstableFloor ? unstableFloor(eventKey(e)) : undefined;
    return floor === undefined || (floor >= 1 && !candKeys.has(eventKey(e)));
  };
  const refs = refAll.filter(keep);
  const cands = candAll.filter(keep);
  const count = (list: CapturedEvent[]) => {
    const m = new Map<string, number>();
    for (const e of list) m.set(eventKey(e), (m.get(eventKey(e)) || 0) + 1);
    return m;
  };
  const result: MatchResult = { pairs: [], missing: [], extra: [], refCounts: count(refs), candCounts: count(cands) };

  const stepKey = (e: CapturedEvent) => `${e.step}#${eventKey(e)}`;
  const refByStep = group(refs, stepKey);
  const candByStep = group(cands, stepKey);
  const leftRef: CapturedEvent[] = [];
  const leftCand: CapturedEvent[] = [];
  for (const [k, r] of refByStep) {
    const c = candByStep.get(k) || [];
    pairUp(r, c, masks, false, result.pairs);
    leftRef.push(...r);
    leftCand.push(...c);
    candByStep.delete(k);
  }
  for (const c of candByStep.values()) leftCand.push(...c);

  const refByKey = group(leftRef, eventKey);
  const candByKey = group(leftCand, eventKey);
  for (const [k, r] of refByKey) {
    const c = candByKey.get(k) || [];
    pairUp(r, c, masks, true, result.pairs);
    result.missing.push(...r);
    result.extra.push(...c);
    candByKey.delete(k);
  }
  for (const c of candByKey.values()) result.extra.push(...c);
  return result;
}

/**
 * Calibrate from two runs of the reference build: any attribute that differs
 * between them changes on every run and is masked (in every item of a list,
 * when it sits inside one; see widenPath); any event whose count
 * differs is unstable for this case and is left out of the comparison (see
 * matchEvents for the one exception).
 */
export function calibrate(caseId: string, runA: CapturedEvent[], runB: CapturedEvent[], masks: Masks): void {
  const m = matchEvents(runA, runB, masks);
  for (const p of m.pairs) for (const d of p.diffs) if (!d.path.startsWith('/@')) masks.learn(p.ref, widenPath(p.ref.data, d.path));
  for (const e of [...m.missing, ...m.extra]) {
    const k = eventKey(e);
    masks.unstable.set(`${caseId}|${k}`, Math.min(m.refCounts.get(k) || 0, m.candCounts.get(k) || 0));
  }
}
