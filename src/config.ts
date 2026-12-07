import * as fs from 'fs';
import * as path from 'path';
import { ENV_FILE, Env, readEnv } from './env';
import { BuildConfig, BuildName, Config, MaskRule } from './types';
import { isPlainObject, pointerSegment } from './util';
import { BUILTIN_VENDORS } from './vendors';

export const CONFIG_FILE = 'parity.config.json';
export const IGNORE_FILE = 'parity.ignore.json';

/**
 * What every setting is when nothing sets it. Nothing here is specific to one
 * site: the two build URLs and any internal event APIs come from the environment
 * or the config file.
 */
export const DEFAULT_CONFIG: Config = {
  builds: {
    reference: { baseUrl: '', commit: '' },
    candidate: { baseUrl: '', commit: '' },
  },
  device: 'Pixel 7',
  tester: '',
  settleMs: 2500,
  stepTimeoutMs: 15000,
  blockServiceWorkers: true,
  compareVendorHits: false,
  reportCandidateExtras: false,
  internalApis: [],
  vendors: [],
  // GTM's own auto-events describe the DOM, which legitimately differs between codebases.
  ignoreEvents: ['ga|datalayer|gtm.*'],
  masks: [],
  rewrites: [],
  casesDir: 'cases',
  runsDir: 'runs',
};

function isWebUrl(s: string): boolean {
  try {
    return /^https?:$/.test(new URL(s).protocol);
  } catch {
    return false;
  }
}

/** The closest known name, when one is close enough to be what was meant. */
function nearest(word: string, known: string[]): string | undefined {
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length];
  };
  const scored = known.map((k) => ({ k, d: distance(word.toLowerCase(), k.toLowerCase()) })).sort((x, y) => x.d - y.d)[0];
  return scored && scored.d <= Math.max(2, Math.floor(scored.k.length / 3)) ? scored.k : undefined;
}

/**
 * Check a config as the user wrote it. Returns one line per problem, empty when
 * there is none. A mistyped setting would otherwise be ignored without a word,
 * and the run would quietly use the default in its place.
 */
export function validateConfig(user: unknown): string[] {
  if (!isPlainObject(user)) return ['The file must hold one JSON object.'];
  const problems: string[] = [];
  const say = (where: string, what: string) => problems.push(`${where} ${what}`);
  const typeName = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);

  const keys = (where: string, obj: Record<string, unknown>, known: string[]) => {
    for (const k of Object.keys(obj)) {
      if (known.includes(k)) continue;
      const hint = nearest(k, known);
      problems.push(`${where ? `${where}.${k}` : k} is not a known setting.${hint ? ` Did you mean "${hint}"?` : ` Known settings here: ${known.join(', ')}.`}`);
    }
  };
  const string = (where: string, v: unknown, opts: { optional?: boolean; nonEmpty?: boolean } = {}): v is string => {
    if (v === undefined && opts.optional) return false;
    if (typeof v !== 'string') return say(where, `must be text in quotes, not ${v === undefined ? 'left out' : typeName(v)}.`), false;
    if (opts.nonEmpty && !v) return say(where, 'must not be empty.'), false;
    return true;
  };
  const oneOf = (where: string, v: unknown, allowed: string[], optional = true) => {
    if (v === undefined && optional) return;
    if (typeof v !== 'string' || !allowed.includes(v)) say(where, `must be one of ${allowed.map((a) => `"${a}"`).join(', ')}.`);
  };
  const regex = (where: string, v: unknown, flags: string) => {
    if (!string(where, v, { nonEmpty: true })) return;
    try {
      new RegExp(v, flags);
    } catch (e) {
      say(where, `is not a valid regular expression: ${(e as Error).message.replace(/^Invalid regular expression: /, '')}`);
    }
  };
  const pointer = (where: string, v: unknown, optional = true) => {
    if (v === undefined && optional) return;
    if (string(where, v) && !v.startsWith('/')) say(where, `must be a path that starts with "/", such as "/events". Got "${v}".`);
  };
  const milliseconds = (where: string, v: unknown) => {
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) say(where, 'must be a number of milliseconds, 0 or more.');
  };
  /** Runs `each` on every item of a list of objects. */
  const list = (where: string, v: unknown, each: (at: string, item: Record<string, unknown>) => void) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return say(where, `must be a list in [ ], not ${typeName(v)}.`);
    v.forEach((item, i) => (isPlainObject(item) ? each(`${where}[${i}]`, item) : say(`${where}[${i}]`, `must be an object in { }, not ${typeName(item)}.`)));
  };
  const strings = (where: string, v: unknown, each: (at: string, item: unknown) => void) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return say(where, `must be a list in [ ], not ${typeName(v)}.`);
    v.forEach((item, i) => each(`${where}[${i}]`, item));
  };

  keys('', user, Object.keys(DEFAULT_CONFIG));

  if (user.builds !== undefined) {
    if (!isPlainObject(user.builds)) say('builds', `must be an object in { }, not ${typeName(user.builds)}.`);
    else {
      keys('builds', user.builds, ['reference', 'candidate']);
      for (const b of ['reference', 'candidate']) {
        const build = user.builds[b];
        if (build === undefined) continue;
        if (!isPlainObject(build)) {
          say(`builds.${b}`, `must be an object in { }, not ${typeName(build)}.`);
          continue;
        }
        keys(`builds.${b}`, build, ['baseUrl', 'commit', 'params']);
        if (string(`builds.${b}.baseUrl`, build.baseUrl, { optional: true, nonEmpty: true }) && !isWebUrl(build.baseUrl)) {
          // "localhost:4610" parses as a URL with the scheme "localhost", so the scheme is checked too.
          say(`builds.${b}.baseUrl`, `must be a full URL that starts with http:// or https://. Got "${build.baseUrl}".`);
        }
        string(`builds.${b}.commit`, build.commit, { optional: true });
        if (build.params !== undefined) {
          if (!isPlainObject(build.params)) say(`builds.${b}.params`, `must be an object in { }, not ${typeName(build.params)}.`);
          else for (const [k, v] of Object.entries(build.params)) string(`builds.${b}.params.${k}`, v);
        }
      }
    }
  }

  string('device', user.device, { optional: true, nonEmpty: true });
  string('tester', user.tester, { optional: true });
  milliseconds('settleMs', user.settleMs);
  milliseconds('stepTimeoutMs', user.stepTimeoutMs);
  for (const flag of ['blockServiceWorkers', 'compareVendorHits', 'reportCandidateExtras']) {
    if (user[flag] !== undefined && typeof user[flag] !== 'boolean') say(flag, 'must be true or false, without quotes.');
  }
  string('casesDir', user.casesDir, { optional: true, nonEmpty: true });
  string('runsDir', user.runsDir, { optional: true, nonEmpty: true });

  const names = new Set<string>();
  list('internalApis', user.internalApis, (at, api) => {
    keys(at, api, ['name', 'pattern', 'respond', 'eventsPath', 'namePath']);
    if (string(`${at}.name`, api.name, { nonEmpty: true })) {
      if (names.has(api.name)) say(`${at}.name`, `"${api.name}" is used by more than one entry.`);
      names.add(api.name);
    }
    regex(`${at}.pattern`, api.pattern, 'i');
    oneOf(`${at}.respond`, api.respond, ['stub', 'passthrough']);
    pointer(`${at}.eventsPath`, api.eventsPath);
    pointer(`${at}.namePath`, api.namePath);
  });

  const builtin = BUILTIN_VENDORS.map((v) => v.name);
  list('vendors', user.vendors, (at, vendor) => {
    keys(at, vendor, ['name', 'hits', 'respond', 'compare', 'globals', 'websockets']);
    const named = string(`${at}.name`, vendor.name, { nonEmpty: true });
    // An entry named after a built-in vendor only overrides parts of it, so it may leave "hits" out.
    if (vendor.hits === undefined && named && !builtin.includes(vendor.name as string)) {
      say(`${at}.hits`, `is needed: "${vendor.name}" is not a built-in vendor, so without it nothing would be captured.`);
    }
    strings(`${at}.hits`, vendor.hits, (where, item) => regex(where, item, 'i'));
    strings(`${at}.websockets`, vendor.websockets, (where, item) => regex(where, item, 'i'));
    oneOf(`${at}.respond`, vendor.respond, ['stub', 'passthrough']);
    oneOf(`${at}.compare`, vendor.compare, ['all', 'presence', 'api-only']);
    list(`${at}.globals`, vendor.globals, (where, hook) => {
      keys(where, hook, ['global', 'kind', 'methods']);
      string(`${where}.global`, hook.global, { nonEmpty: true });
      oneOf(`${where}.kind`, hook.kind, ['array', 'function', 'object'], false);
      strings(`${where}.methods`, hook.methods, (w, item) => void string(w, item, { nonEmpty: true }));
      if (hook.kind === 'object' && !(Array.isArray(hook.methods) && hook.methods.length)) {
        say(`${where}.methods`, 'is needed when kind is "object": list the methods to capture.');
      }
    });
  });

  strings('ignoreEvents', user.ignoreEvents, (at, item) => {
    if (string(at, item) && item.split('|').length < 3) say(at, `must look like "vendor|transport|name", for example "ga|datalayer|gtm.*". Got "${item}".`);
  });

  list('masks', user.masks, (at, mask) => {
    keys(at, mask, ['vendor', 'transport', 'name', 'path', 'reason']);
    string(`${at}.vendor`, mask.vendor, { nonEmpty: true });
    oneOf(`${at}.transport`, mask.transport, ['network', 'datalayer', '*'], false);
    string(`${at}.name`, mask.name, { nonEmpty: true });
    pointer(`${at}.path`, mask.path, false);
    string(`${at}.reason`, mask.reason, { optional: true });
  });

  list('rewrites', user.rewrites, (at, rule) => {
    keys(at, rule, ['build', 'pattern', 'with']);
    oneOf(`${at}.build`, rule.build, ['reference', 'candidate', 'both'], false);
    regex(`${at}.pattern`, rule.pattern, 'g');
    string(`${at}.with`, rule.with);
  });

  return problems;
}

/** A key to leave out wherever it appears: any vendor, any event, any depth, with everything under it. */
function ignoreRule(key: string, reason: string): MaskRule {
  return { vendor: '*', transport: '*', name: '*', path: `/**/${pointerSegment(key)}`, reason };
}

/**
 * Read parity.ignore.json, the tester's own list of keys to leave out of the
 * comparison. Each becomes a mask for every vendor, every event and any depth.
 * The file is optional and not committed; a faulty one stops the command, since
 * a key that is silently not ignored looks like a real difference.
 */
export function loadIgnoreKeys(cwd: string): MaskRule[] {
  const p = path.resolve(cwd, IGNORE_FILE);
  if (!fs.existsSync(p)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`${IGNORE_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  const problems: string[] = [];
  const rules: MaskRule[] = [];
  if (!isPlainObject(parsed) || !Array.isArray(parsed.keys)) problems.push('The file must hold one JSON object with a "keys" list.');
  else {
    for (const k of Object.keys(parsed)) if (k !== 'keys') problems.push(`${k} is not a known setting. The only one is "keys".`);
    parsed.keys.forEach((item, i) => {
      const at = `keys[${i}]`;
      if (!isPlainObject(item)) return problems.push(`${at} must be an object in { }.`);
      for (const k of Object.keys(item)) if (k !== 'key' && k !== 'reason') problems.push(`${at}.${k} is not a known setting. Known settings here: key, reason.`);
      if (typeof item.key !== 'string' || !item.key) return problems.push(`${at}.key must be text in quotes and not empty.`);
      // "*" alone would leave every field out, and the run would report no differences at all.
      if (/^\*+$/.test(item.key)) return problems.push(`${at}.key must name a key; "${item.key}" would ignore everything.`);
      if (item.reason !== undefined && typeof item.reason !== 'string') return problems.push(`${at}.reason must be text in quotes.`);
      return rules.push(ignoreRule(item.key, `${IGNORE_FILE}${item.reason ? `: ${item.reason}` : ''}`));
    });
  }
  if (problems.length) {
    throw new Error(`${IGNORE_FILE} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n  ${problems.join('\n  ')}`);
  }
  return rules;
}

/** Where the config file is: the one named on the command line, else PARITY_CONFIG, else parity.config.json. */
export function configPath(cwd: string, file?: string, env: Env = process.env): string {
  return path.resolve(cwd, file || (env.PARITY_CONFIG || '').trim() || CONFIG_FILE);
}

/**
 * Put the settings together. Each source takes the place of the ones before it:
 * the built-in defaults, the config file, PARITY_ environment variables, and
 * last `urls`, the two builds named on the command line for this one command.
 * The config file is optional as long as both build URLs come from somewhere.
 */
export function loadConfig(cwd: string, file?: string, urls?: Record<BuildName, string>, env: Env = process.env): Config {
  const fromEnv = readEnv(env);
  const p = configPath(cwd, file, env);
  const named = !!(file || fromEnv.configFile);
  if (named && !fs.existsSync(p)) throw new Error(`No config file at ${p}.`);
  let parsed: unknown = {};
  try {
    if (fs.existsSync(p)) parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`${path.basename(p)} is not valid JSON: ${(e as Error).message}`);
  }
  const problems = validateConfig(parsed);
  if (problems.length) {
    throw new Error(`${path.basename(p)} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n  ${problems.join('\n  ')}`);
  }
  const user = parsed as Partial<Config>;
  const cfg: Config = {
    ...DEFAULT_CONFIG,
    ...user,
    ...fromEnv.config,
    builds: { reference: { baseUrl: '' }, candidate: { baseUrl: '' } },
  };
  for (const b of ['reference', 'candidate'] as const) {
    let build: Partial<BuildConfig> = { commit: '', ...(user.builds?.[b] || {}) };
    const given = fromEnv.builds[b];
    // The commit and selector written in the file describe the file's build, not one named somewhere else.
    if (given.baseUrl) build = { baseUrl: given.baseUrl, commit: given.commit || '' };
    else if (given.commit) build.commit = given.commit;
    if (urls) {
      if (!isWebUrl(urls[b])) throw new Error(`The ${b} URL must be a full URL that starts with http:// or https://. Got "${urls[b]}".`);
      build = { baseUrl: urls[b] };
    }
    if (!build.baseUrl) {
      throw new Error(
        `No URL for the ${b} build. Set PARITY_${b.toUpperCase()}_URL, in the environment or in a ${ENV_FILE} file here, ` +
          `or builds.${b}.baseUrl in ${path.basename(p)}. "npx parity init" writes both files.`,
      );
    }
    const u = new URL(build.baseUrl);
    // "https://host?build=next": the query selects the build, the rest is where it lives.
    const params: Record<string, string> = { ...(build.params || {}) };
    u.searchParams.forEach((v, k) => (params[k] = v));
    // A page URL keeps its path exactly, trailing slash or not: sites redirect the other spelling
    // and the redirect can drop the query, the build selector included.
    cfg.builds[b] = { ...build, baseUrl: u.pathname === '/' ? u.origin : u.origin + u.pathname, params };
  }
  const same = cfg.builds.reference.baseUrl === cfg.builds.candidate.baseUrl;
  if (same && JSON.stringify(cfg.builds.reference.params) === JSON.stringify(cfg.builds.candidate.params)) {
    throw new Error('The reference build and the candidate build point at the same URL, so there is nothing to compare.');
  }
  cfg.ignoreKeys = [...loadIgnoreKeys(cwd), ...fromEnv.ignoreKeys.map((k) => ignoreRule(k, 'PARITY_IGNORE_KEYS'))];
  cfg.casesDir = path.resolve(cwd, cfg.casesDir);
  cfg.runsDir = path.resolve(cwd, cfg.runsDir);
  return cfg;
}

/** The settings a fresh config file starts with: the ones that are lists, which an environment variable holds badly. */
const STARTER_CONFIG: Partial<Config> = {
  internalApis: [],
  vendors: [],
  ignoreEvents: DEFAULT_CONFIG.ignoreEvents,
  masks: [],
  rewrites: [],
};

/** The .env file "parity init" writes. Shipped as .env.example, so the two cannot drift apart. */
function envTemplate(): string {
  const shipped = path.join(__dirname, '..', '.env.example');
  if (fs.existsSync(shipped)) return fs.readFileSync(shipped, 'utf8');
  return '# The existing build, the source of truth.\nPARITY_REFERENCE_URL=\n# The new build, the one being checked.\nPARITY_CANDIDATE_URL=\n';
}

/**
 * Set a folder up for the harness: a .env file for the two build URLs and the
 * other single-value settings, and a config file for the lists. A file that is
 * already there is left alone.
 */
export function initProject(cwd: string, urls?: Record<BuildName, string>): { written: string[]; kept: string[] } {
  const written: string[] = [];
  const kept: string[] = [];
  if (urls) for (const b of ['reference', 'candidate'] as const) if (!isWebUrl(urls[b])) throw new Error(`The ${b} URL must be a full URL that starts with http:// or https://. Got "${urls[b]}".`);
  const envFile = path.resolve(cwd, ENV_FILE);
  if (fs.existsSync(envFile)) kept.push(envFile);
  else {
    let text = envTemplate();
    for (const b of ['reference', 'candidate'] as const) {
      if (urls) text = text.replace(new RegExp(`^PARITY_${b.toUpperCase()}_URL=.*$`, 'm'), () => `PARITY_${b.toUpperCase()}_URL=${urls[b]}`);
    }
    fs.writeFileSync(envFile, text);
    written.push(envFile);
  }
  const configFile = path.resolve(cwd, CONFIG_FILE);
  if (fs.existsSync(configFile)) kept.push(configFile);
  else {
    fs.writeFileSync(configFile, JSON.stringify(STARTER_CONFIG, null, 2) + '\n');
    written.push(configFile);
  }
  return { written, kept };
}
