import * as fs from 'fs';
import * as path from 'path';
import { BuildName, Config, InternalApiDef } from './types';

export const ENV_FILE = '.env';
const PREFIX = 'PARITY_';

/** Every variable the harness reads, with what it sets. Also the source of "parity env". */
export const ENV_VARS: Array<{ name: string; sets: string; example: string }> = [
  { name: 'PARITY_REFERENCE_URL', sets: 'The existing build, the source of truth. Query parameters select the build.', example: 'https://www.example.com' },
  { name: 'PARITY_CANDIDATE_URL', sets: 'The new build, the one being checked.', example: 'https://next.example.com' },
  { name: 'PARITY_REFERENCE_COMMIT', sets: 'Commit the reference build was made from, shown in the report.', example: 'a1b2c3d' },
  { name: 'PARITY_CANDIDATE_COMMIT', sets: 'Commit the candidate build was made from, shown in the report.', example: 'e4f5a6b' },
  { name: 'PARITY_INTERNAL_APIS', sets: 'Your own event APIs, as name=regex pairs separated by ";", or a JSON list.', example: 'events=events\\.example\\.com/v1/track' },
  { name: 'PARITY_IGNORE_KEYS', sets: 'Keys left out of the comparison wherever they appear, separated by commas. "*" matches any characters.', example: '*experiment*,session_id' },
  { name: 'PARITY_IGNORE_EVENTS', sets: 'Events captured but never compared, as vendor|transport|name globs separated by commas.', example: 'ga|datalayer|gtm.*' },
  { name: 'PARITY_DEVICE', sets: 'Playwright device to emulate.', example: 'Pixel 7' },
  { name: 'PARITY_TESTER', sets: 'Name written into the findings file.', example: 'sam' },
  { name: 'PARITY_SETTLE_MS', sets: 'How long to wait after each step for events to be sent.', example: '2500' },
  { name: 'PARITY_STEP_TIMEOUT_MS', sets: 'How long a step may wait for its element.', example: '15000' },
  { name: 'PARITY_COMPARE_VENDOR_HITS', sets: 'Also compare the network hits vendors send (true or false).', example: 'false' },
  { name: 'PARITY_REPORT_CANDIDATE_EXTRAS', sets: 'Also report what only the candidate sends (true or false).', example: 'false' },
  { name: 'PARITY_BLOCK_SERVICE_WORKERS', sets: 'Block service workers so that every request is seen (true or false).', example: 'true' },
  { name: 'PARITY_CASES_DIR', sets: 'Folder the test cases are kept in.', example: 'cases' },
  { name: 'PARITY_RUNS_DIR', sets: 'Folder the runs are written to.', example: 'runs' },
  { name: 'PARITY_CONFIG', sets: 'Config file to read instead of parity.config.json.', example: 'parity.config.json' },
  { name: 'PARITY_PORT', sets: 'Port of the live dashboard.', example: '4700' },
  { name: 'PARITY_PASSWORD', sets: 'Typed into password fields on replay. Passwords are never stored in a case.', example: '' },
];

export type Env = Record<string, string | undefined>;

/**
 * Read KEY=VALUE lines from a .env file into the environment. Only PARITY_
 * variables are taken, so other tools' secrets in the same file stay out of
 * this process. A variable that is already set wins over the file.
 * Values are taken literally: no escapes and no ${} expansion, so a regular
 * expression can be written as it is.
 */
export function loadEnvFile(cwd: string, env: Env = process.env): string | undefined {
  const file = path.resolve(cwd, ENV_FILE);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return undefined;
  for (const [key, value] of Object.entries(parseEnvFile(fs.readFileSync(file, 'utf8')))) {
    if (key.startsWith(PREFIX) && env[key] === undefined) env[key] = value;
  }
  return file;
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) value = value.slice(1, value.lastIndexOf(quote));
    // Unquoted: a "#" after a space starts a comment. One inside a URL does not.
    else value = value.replace(/\s+#.*$/, '').trim();
    out[m[1]] = value;
  }
  return out;
}

export interface EnvSettings {
  /** Settings that take the place of the same ones in the config file. */
  config: Partial<Config>;
  builds: Record<BuildName, { baseUrl?: string; commit?: string }>;
  /** Keys to leave out of the comparison, on top of parity.ignore.json. */
  ignoreKeys: string[];
  configFile?: string;
  port?: number;
  /** PARITY_ variables that are set but that the harness does not read. */
  unknown: string[];
}

const list = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

/** "name=regex;name=regex", or a JSON list for the settings that form has no room for. */
function parseInternalApis(value: string, problems: string[]): InternalApiDef[] {
  const at = 'PARITY_INTERNAL_APIS';
  let apis: unknown[];
  if (value.trim().startsWith('[')) {
    try {
      apis = JSON.parse(value);
    } catch (e) {
      problems.push(`${at} looks like a JSON list but is not valid JSON: ${(e as Error).message}`);
      return [];
    }
  } else {
    apis = value
      .split(/[;\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=');
        return i > 0 ? { name: pair.slice(0, i).trim(), pattern: pair.slice(i + 1).trim() } : pair;
      });
  }
  const out: InternalApiDef[] = [];
  const names = new Set<string>();
  apis.forEach((api, n) => {
    const where = `${at}, entry ${n + 1}`;
    if (typeof api !== 'object' || api === null || Array.isArray(api)) {
      return problems.push(`${where} must look like name=regex, for example events=events\\.example\\.com/track. Got "${String(api)}".`);
    }
    const a = api as Record<string, unknown>;
    for (const k of Object.keys(a)) {
      if (!['name', 'pattern', 'respond', 'eventsPath', 'namePath'].includes(k)) problems.push(`${where}: ${k} is not a known setting. Known settings here: name, pattern, respond, eventsPath, namePath.`);
    }
    if (typeof a.name !== 'string' || !a.name) return problems.push(`${where} needs a name.`);
    if (names.has(a.name)) problems.push(`${where}: the name "${a.name}" is used more than once.`);
    names.add(a.name);
    if (typeof a.pattern !== 'string' || !a.pattern) return problems.push(`${where} ("${a.name}") needs a pattern.`);
    try {
      new RegExp(a.pattern, 'i');
    } catch (e) {
      return problems.push(`${where} ("${a.name}") is not a valid regular expression: ${(e as Error).message.replace(/^Invalid regular expression: /, '')}`);
    }
    if (a.respond !== undefined && a.respond !== 'stub' && a.respond !== 'passthrough') problems.push(`${where} ("${a.name}"): respond must be "stub" or "passthrough".`);
    for (const k of ['eventsPath', 'namePath']) {
      if (a[k] !== undefined && (typeof a[k] !== 'string' || !(a[k] as string).startsWith('/'))) problems.push(`${where} ("${a.name}"): ${k} must be a path that starts with "/".`);
    }
    return out.push(a as unknown as InternalApiDef);
  });
  return out;
}

/**
 * The settings given as PARITY_ environment variables. An empty variable counts
 * as not set. A value that cannot be used stops the command, because a setting
 * that is quietly dropped would make the run use something else in its place.
 */
export function readEnv(env: Env = process.env): EnvSettings {
  const problems: string[] = [];
  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const url = (name: string) => {
    const v = get(name);
    if (v === undefined) return undefined;
    try {
      if (/^https?:$/.test(new URL(v).protocol)) return v;
    } catch {
      /* reported below */
    }
    problems.push(`${name} must be a full URL that starts with http:// or https://. Got "${v}".`);
    return undefined;
  };
  const number = (name: string, what: string, ok: (n: number) => boolean) => {
    const v = get(name);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (Number.isFinite(n) && ok(n)) return n;
    problems.push(`${name} must be ${what}. Got "${v}".`);
    return undefined;
  };
  const bool = (name: string) => {
    const v = get(name)?.toLowerCase();
    if (v === undefined) return undefined;
    if (['true', '1', 'yes', 'on'].includes(v)) return true;
    if (['false', '0', 'no', 'off'].includes(v)) return false;
    problems.push(`${name} must be true or false. Got "${v}".`);
    return undefined;
  };

  const known = new Set(ENV_VARS.map((v) => v.name));
  const config: Partial<Config> = {};
  const set = <K extends keyof Config>(key: K, value: Config[K] | undefined) => {
    if (value !== undefined) config[key] = value;
  };
  set('device', get('PARITY_DEVICE'));
  set('tester', get('PARITY_TESTER'));
  set('settleMs', number('PARITY_SETTLE_MS', 'a number of milliseconds, 0 or more', (n) => n >= 0));
  set('stepTimeoutMs', number('PARITY_STEP_TIMEOUT_MS', 'a number of milliseconds, 0 or more', (n) => n >= 0));
  set('compareVendorHits', bool('PARITY_COMPARE_VENDOR_HITS'));
  set('reportCandidateExtras', bool('PARITY_REPORT_CANDIDATE_EXTRAS'));
  set('blockServiceWorkers', bool('PARITY_BLOCK_SERVICE_WORKERS'));
  set('casesDir', get('PARITY_CASES_DIR'));
  set('runsDir', get('PARITY_RUNS_DIR'));

  const apis = get('PARITY_INTERNAL_APIS');
  if (apis !== undefined) config.internalApis = parseInternalApis(apis, problems);

  const events = get('PARITY_IGNORE_EVENTS');
  if (events !== undefined) {
    config.ignoreEvents = list(events);
    for (const e of config.ignoreEvents) {
      if (e.split('|').length < 3) problems.push(`PARITY_IGNORE_EVENTS: each entry must look like vendor|transport|name, for example ga|datalayer|gtm.*. Got "${e}".`);
    }
  }

  const ignoreKeys = list(get('PARITY_IGNORE_KEYS') || '');
  for (const k of ignoreKeys) {
    // "*" alone would leave every field out, and the run would report no differences at all.
    if (/^\*+$/.test(k)) problems.push(`PARITY_IGNORE_KEYS: each entry must name a key; "${k}" would ignore everything.`);
  }

  const out: EnvSettings = {
    config,
    builds: {
      reference: { baseUrl: url('PARITY_REFERENCE_URL'), commit: get('PARITY_REFERENCE_COMMIT') },
      candidate: { baseUrl: url('PARITY_CANDIDATE_URL'), commit: get('PARITY_CANDIDATE_COMMIT') },
    },
    ignoreKeys,
    configFile: get('PARITY_CONFIG'),
    // Not an error: another program may use the same prefix. Shown as a warning, since it is usually a typing mistake.
    unknown: Object.keys(env).filter((k) => k.startsWith(PREFIX) && !known.has(k) && !!env[k]).sort(),
    port: number('PARITY_PORT', 'a port number, for example 4700', (n) => Number.isInteger(n) && n >= 1 && n <= 65535),
  };
  if (problems.length) {
    throw new Error(`The environment has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n  ${problems.join('\n  ')}`);
  }
  return out;
}
