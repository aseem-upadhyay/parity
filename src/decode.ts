import * as crypto from 'crypto';
import { CompiledInternal } from './vendors';
import { isPlainObject, pointerGet } from './util';

export interface RawHit {
  url: string;
  method: string;
  contentType: string;
  body: Buffer | null;
}

export interface Decoded {
  name: string;
  endpoint: string;
  data: unknown;
}

const NAME_KEYS = ['event', 'event_name', 'eventName', 'event_type', 'eventType', 'name', 'action', 'type'];
const VERBS = ['event', 'track', 'trackCustom', 'send', 'set', 'trigger'];
/** Keys under which internal event APIs put a batch of events. */
const BATCH_KEYS = ['events', 'batch', 'message', 'messages', 'records'];

/** Parse a query string into an object. Repeated keys become arrays. */
export function parseQuery(qs: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const s = qs.replace(/^\?/, '');
  if (!s) return out;
  for (const part of s.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = safeDecode(i < 0 ? part : part.slice(0, i));
    const v = i < 0 ? '' : safeDecode(part.slice(i + 1));
    if (k in out) {
      const prev = out[k];
      out[k] = Array.isArray(prev) ? [...prev, v] : [prev, v];
    } else {
      out[k] = v;
    }
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** Strings that hold JSON are expanded so the differ can report the exact nested attribute. */
export function deepParse(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (typeof value === 'string') {
    const t = value.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        return deepParse(JSON.parse(t), depth + 1);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => deepParse(v, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) out[k] = deepParse(value[k], depth + 1);
    return out;
  }
  return value;
}

type Body =
  | { kind: 'none' }
  | { kind: 'json'; value: unknown }
  | { kind: 'form'; value: Record<string, unknown> }
  | { kind: 'text'; value: string }
  | { kind: 'binary'; value: { binary: true; bytes: number; sha1: string } };

export function parseBody(body: Buffer | null, contentType: string): Body {
  if (!body || body.length === 0) return { kind: 'none' };
  const ct = (contentType || '').toLowerCase();
  const text = body.toString('utf8');
  if (text.includes('�') && !ct.includes('json') && !ct.includes('text') && !ct.includes('form')) {
    return {
      kind: 'binary',
      value: { binary: true, bytes: body.length, sha1: crypto.createHash('sha1').update(body).digest('hex') },
    };
  }
  const trimmed = text.trim();
  if (ct.includes('json') || /^[\[{]/.test(trimmed)) {
    try {
      return { kind: 'json', value: JSON.parse(trimmed) };
    } catch {
      /* fall through */
    }
  }
  if (ct.includes('multipart/form-data')) {
    const fields: Record<string, unknown> = {};
    const re = /name="([^"]+)"\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)\r?\n--/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) fields[m[1]] = m[2];
    if (Object.keys(fields).length) return { kind: 'form', value: fields };
  }
  if (ct.includes('x-www-form-urlencoded') || /^[^\s=&]+=[^\n]*$/.test(trimmed)) {
    return { kind: 'form', value: parseQuery(trimmed) };
  }
  return { kind: 'text', value: text };
}

function pickName(obj: unknown): string | undefined {
  if (!isPlainObject(obj)) return undefined;
  // category + action is a common pair, and neither is a usable name on its own.
  if (typeof obj.category === 'string' && obj.category && typeof obj.action === 'string' && obj.action) {
    return `${obj.category}:${obj.action}`;
  }
  for (const k of NAME_KEYS) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

function shape(query: Record<string, unknown>, body: unknown): unknown {
  const out: Record<string, unknown> = {};
  if (Object.keys(query).length) out.query = deepParse(query);
  if (body !== undefined) out.body = deepParse(body);
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** Turn one captured vendor request into one or more events. */
export function decodeVendorHit(vendor: string, hit: RawHit): Decoded[] {
  const u = new URL(hit.url);
  const endpoint = u.host + u.pathname;
  const query = parseQuery(u.search);
  const body = parseBody(hit.body, hit.contentType);
  const lastSeg = u.pathname.split('/').filter(Boolean).pop() || u.pathname;

  if (vendor === 'ga') {
    // GA4 batches several events in one POST: shared fields in the query, one event per body line.
    if (body.kind === 'text' || body.kind === 'form') {
      const raw = (hit.body as Buffer).toString('utf8');
      const lines = raw.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length) {
        return lines.map((line) => {
          const params = parseQuery(line);
          const name = str(params.en) || str(query.en) || gaLegacyName(params) || gaLegacyName(query) || lastSeg;
          return { name, endpoint, data: shape(query, params) };
        });
      }
    }
    return [{ name: str(query.en) || gaLegacyName(query) || lastSeg, endpoint, data: shape(query, undefined) }];
  }

  if (vendor === 'floodlight') {
    // Floodlight carries its fields in the path: /activityi;src=1;type=a;cat=b;ord=123
    const [base, ...params] = u.pathname.split(';');
    const fields: Record<string, unknown> = { ...query };
    for (const p of params) {
      const i = p.indexOf('=');
      if (i > 0) fields[p.slice(0, i)] = safeDecode(p.slice(i + 1));
    }
    const name = [str(fields.type), str(fields.cat)].filter(Boolean).join(':') || lastSeg.split(';')[0];
    return [{ name, endpoint: u.host + base, data: shape(fields, undefined) }];
  }

  const bodyValue = body.kind === 'none' ? undefined : body.value;
  const merged: Record<string, unknown> = { ...query, ...(body.kind === 'form' ? body.value : {}) };
  let name: string | undefined;
  if (vendor === 'facebook') name = str(merged.ev);
  else if (vendor === 'bing') name = [str(merged.evt), str(merged.ea)].filter(Boolean).join(':') || undefined;
  else if (vendor === 'taboola') {
    const data = deepParse(merged.data) as any;
    name = str(merged.en) || str(merged.name) || str(data?.mpvd?.en);
  } else if (vendor === 'outbrain') name = str(merged.name);
  else if (vendor === 'rtb') {
    const tags = (deepParse(bodyValue) as any)?.tags;
    if (Array.isArray(tags)) name = tags.map((t) => str(t?.eventType)).filter(Boolean).join('+') || undefined;
  } else if (vendor === 'google-ads') {
    const m = /\/(viewthroughconversion|conversion|rmkt\/collect|1p-user-list|1p-conversion)\/(\d+)/.exec(u.pathname);
    if (m) name = `${m[1]}:${m[2]}`;
  }
  if (!name) name = pickName(bodyValue) || pickName(query) || lastSeg;
  return [{ name, endpoint, data: shape(query, bodyValue) }];
}

function gaLegacyName(p: Record<string, unknown>): string | undefined {
  const t = str(p.t);
  if (!t) return undefined;
  return t === 'event' && str(p.ea) ? `event:${p.ea}` : t;
}

/** Internal event APIs: the whole payload is compared. Batched bodies become one event per item. */
export function decodeInternalHit(api: CompiledInternal, hit: RawHit): Decoded[] {
  const u = new URL(hit.url);
  const endpoint = u.host + u.pathname;
  const query = parseQuery(u.search);
  const body = parseBody(hit.body, hit.contentType);
  const bodyValue = body.kind === 'none' ? undefined : deepParse(body.value);
  const nameOf = (item: unknown, fallback: string): string => {
    if (api.namePath) {
      const v = pointerGet(item, api.namePath);
      if (typeof v === 'string' && v) return v;
    }
    return pickName(item) || fallback;
  };
  const fallback = u.pathname;

  let items: unknown[] | undefined;
  let envelope: Record<string, unknown> | undefined;
  if (api.eventsPath) {
    const v = pointerGet(bodyValue, api.eventsPath);
    if (Array.isArray(v)) items = v;
  } else if (Array.isArray(bodyValue) && bodyValue.every(isPlainObject)) {
    items = bodyValue;
  } else if (isPlainObject(bodyValue)) {
    for (const k of BATCH_KEYS) {
      const v = bodyValue[k];
      if (Array.isArray(v) && v.length && v.every(isPlainObject)) {
        items = v;
        envelope = { ...bodyValue };
        delete envelope[k];
        break;
      }
    }
  }
  if (items) {
    return items.map((item) => {
      const data: Record<string, unknown> = {};
      if (Object.keys(query).length) data.query = deepParse(query);
      if (envelope && Object.keys(envelope).length) data.envelope = envelope;
      data.body = item;
      return { name: nameOf(item, pickName(envelope) || fallback), endpoint, data };
    });
  }
  return [{ name: nameOf(bodyValue, pickName(query) || fallback), endpoint, data: shape(query, bodyValue) }];
}

/**
 * Name and split a data-layer call (dataLayer.push, fbq(...), Moengage.track_event(...)).
 * Strings that hold JSON are expanded, as they are in network hits, so a difference
 * (or a field that changes on every run) is pinned to the nested attribute and not
 * to the whole string.
 */
export function decodeDataLayerCall(
  kind: 'array' | 'function' | 'object',
  method: string,
  args: unknown[],
): Array<{ name: string; data: unknown }> {
  return splitDataLayerCall(kind, method, args).map((d) => ({ name: d.name, data: deepParse(d.data) }));
}

function splitDataLayerCall(
  kind: 'array' | 'function' | 'object',
  method: string,
  args: unknown[],
): Array<{ name: string; data: unknown }> {
  if (kind === 'object') {
    const first = typeof args[0] === 'string' ? `:${args[0]}` : '';
    const named = ['track_event', 'logEvent', 'track'].includes(method);
    return [{ name: named ? method + first : method, data: args }];
  }
  if (kind === 'array') {
    // push({..}, {..}) is several events; push('event', 'x', {..}) is one.
    if (args.length && args.every((a) => isPlainObject(a) || Array.isArray(a))) {
      return args.map((a) => ({ name: Array.isArray(a) ? arrayName(a) : objectName(a), data: a }));
    }
    return [{ name: arrayName(args), data: args }];
  }
  return [{ name: arrayName(args), data: args }];
}

function objectName(o: unknown): string {
  if (isPlainObject(o)) {
    if (typeof o.event === 'string' && o.event) return o.event;
    if (typeof o.name === 'string' && o.name) return o.name;
    // RTB House: rtbhEvents.push({ eventType: 'home' }).
    if (typeof o.eventType === 'string' && o.eventType) return o.eventType;
  }
  return 'push';
}

function arrayName(a: unknown[]): string {
  const first = typeof a[0] === 'string' ? (a[0] as string) : undefined;
  if (!first) return 'call';
  if (VERBS.includes(first) && typeof a[1] === 'string') return `${first}:${a[1]}`;
  if ((first === 'trackSingle' || first === 'trackSingleCustom') && typeof a[2] === 'string') return `${first}:${a[2]}`;
  return first;
}
