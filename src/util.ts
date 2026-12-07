import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { BuildConfig } from './types';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function hash(...parts: unknown[]): string {
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 10);
}

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

export function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'case';
}

/** Glob with '*' only, anchored at both ends. */
export function globMatch(glob: string, value: string): boolean {
  const re = new RegExp('^' + glob.split('*').map(escapeRegex).join('.*') + '$');
  return re.test(value);
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function pointerSegment(key: string | number): string {
  return String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}

export function pointerGet(value: unknown, pointer: string): unknown {
  if (!pointer || pointer === '/') return value;
  let cur: any = value;
  for (const raw of pointer.split('/').slice(1)) {
    if (cur === null || cur === undefined) return undefined;
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = cur[key];
  }
  return cur;
}

/**
 * Does a mask path (with '*' segments) cover the given concrete pointer or one of its parents?
 * A path that starts with "/**" may begin at any depth: "/**" + "/id" covers every key named "id".
 */
export function pointerCovers(maskPath: string, pointer: string): boolean {
  const m = maskPath.split('/').slice(1);
  const p = pointer.split('/').slice(1);
  if (m[0] !== '**') return segmentsCover(m, p);
  const rest = m.slice(1);
  return rest.length > 0 && p.some((_, i) => segmentsCover(rest, p.slice(i)));
}

function segmentsCover(m: string[], p: string[]): boolean {
  if (m.length > p.length) return false;
  for (let i = 0; i < m.length; i++) {
    if (m[i] === '*' || m[i] === p[i]) continue;
    if (m[i].includes('*') && globMatch(m[i], p[i])) continue;
    return false;
  }
  return true;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Walk a JSON value and transform every string (keys are left alone). */
export function mapStrings(value: unknown, fn: (s: string) => unknown): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) out[k] = mapStrings(value[k], fn);
    return out;
  }
  return value;
}

export function runId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** The page path within a build, without the query parameters that only select the build. */
export function pathOf(url: string, build: BuildConfig): string {
  try {
    const u = new URL(url);
    const b = new URL(build.baseUrl);
    if (u.origin !== b.origin) return url;
    for (const k of Object.keys(build.params || {})) u.searchParams.delete(k);
    // Leave the query exactly as the page had it unless a selector parameter was removed.
    const search = Object.keys(build.params || {}).length ? (u.searchParams.toString() ? `?${u.searchParams}` : '') : u.search;
    return u.pathname + search + u.hash;
  } catch {
    return url;
  }
}

/** Full URL for a path on a build, with the build's selector parameters applied. */
export function joinUrl(build: BuildConfig, p: string): string {
  // The start path "/" means the build URL itself, as given: adding a slash to a page URL makes the site redirect.
  const raw = /^https?:\/\//.test(p)
    ? p
    : !p || p === '/'
      ? build.baseUrl
      : build.baseUrl.replace(/\/+$/, '') + (p.startsWith('/') ? p : '/' + p);
  const params = Object.entries(build.params || {});
  if (!params.length) return raw;
  const u = new URL(raw);
  for (const [k, v] of params) u.searchParams.set(k, v);
  return u.toString();
}

/** How a build is shown to people: its URL including the selector parameters. */
export function displayUrl(build: BuildConfig): string {
  const q = new URLSearchParams(build.params || {}).toString();
  return q ? `${build.baseUrl}?${q}` : build.baseUrl;
}
