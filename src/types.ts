export type BuildName = 'reference' | 'candidate';
export const BUILDS: BuildName[] = ['reference', 'candidate'];

export type Transport = 'network' | 'datalayer';

export interface GlobalHook {
  /** Name of the window global, e.g. "dataLayer" or "fbq". */
  global: string;
  /** array: wrap .push; function: wrap calls; object: wrap the listed methods. */
  kind: 'array' | 'function' | 'object';
  methods?: string[];
}

export interface VendorDef {
  name: string;
  /** Regex sources matched against the full request URL. A match is an event hit. */
  hits: string[];
  /** stub: answer locally, nothing reaches the vendor. passthrough: capture and let it go. */
  respond?: 'stub' | 'passthrough';
  /**
   * What is compared of the vendor's network hits, when the config's default should not decide.
   * all: every field. presence: only whether each hit fires, identified by its name; for tags a
   * tag manager fires, which page code never calls. api-only: nothing (session-recording streams).
   */
  compare?: 'all' | 'presence' | 'api-only';
  globals?: GlobalHook[];
  /** Regex sources for websocket URLs to swallow locally. */
  websockets?: string[];
}

export interface InternalApiDef {
  name: string;
  /** Regex source matched against the full request URL. */
  pattern: string;
  respond?: 'stub' | 'passthrough';
  /** JSON pointer to an array of events inside the body, when the API batches. */
  eventsPath?: string;
  /** JSON pointer (inside one event) to the event name. */
  namePath?: string;
}

export interface MaskRule {
  vendor: string;
  transport: Transport | '*';
  /** Event name, '*' matches any. */
  name: string;
  /** JSON pointer into the event data; a '*' segment matches any key or index. */
  path: string;
  reason?: string;
}

export interface RewriteRule {
  build: BuildName | 'both';
  /** Regex source applied to every string value in captured events. */
  pattern: string;
  with: string;
}

export interface BuildConfig {
  /**
   * Where the build lives. Query parameters given here ("https://host?build=next")
   * are taken as the switch that selects the build and are moved into `params`.
   */
  baseUrl: string;
  commit?: string;
  /** Query parameters that select this build when both builds share one host. */
  params?: Record<string, string>;
}

export interface Config {
  builds: Record<BuildName, BuildConfig>;
  /** A Playwright device name ("Pixel 7") used for mobile-web emulation. */
  device: string;
  tester?: string;
  /** How long to wait after each step for events to be sent. */
  settleMs: number;
  /** How long a step may wait for its element before the step fails. */
  stepTimeoutMs: number;
  blockServiceWorkers: boolean;
  /**
   * Compare the network hits vendors send, as well as the calls made to their
   * data layer or queue. Off by default: a hit is built by the vendor's own
   * library and carries fields nobody on the team wrote or can look up, while a
   * data-layer call is exactly what the page's code handed over. Hits are
   * captured and shown either way. Internal APIs are always compared.
   */
  compareVendorHits: boolean;
  /**
   * Report what only the candidate build sends: an attribute, a list item or a
   * whole event the reference build does not have, or an event sent more often.
   * Off by default. The reference build is the source of truth, so the question
   * is whether everything it sends is also sent by the candidate, with the same
   * values; what the candidate sends on top of that is not a parity problem.
   */
  reportCandidateExtras: boolean;
  internalApis: InternalApiDef[];
  /** Extra vendors, or overrides for built-in ones (matched by name). */
  vendors: VendorDef[];
  /** "vendor|transport|name" globs for events that are captured but never compared. */
  ignoreEvents: string[];
  masks: MaskRule[];
  /** Read from parity.ignore.json, never from the config file: keys left out wherever they appear. */
  ignoreKeys?: MaskRule[];
  rewrites: RewriteRule[];
  casesDir: string;
  runsDir: string;
}

export interface CapturedEvent {
  seq: number;
  step: number;
  ts: number;
  vendor: string;
  transport: Transport;
  name: string;
  /** host + path for network events, the global name for data-layer events. */
  endpoint: string;
  method?: string;
  data: unknown;
  /** Call site in the page that produced the event, when the browser exposes it. */
  origin?: string;
  /** Path of the page that was open when the event fired, without the build's selector parameters. */
  page?: string;
  /** False for events that are captured for the record but excluded from comparison. */
  compared: boolean;
  /** True when only the fact that the event fired is compared, and none of its fields. */
  presence?: boolean;
}

export type SelectorKind = 'testid' | 'id' | 'attr' | 'text' | 'href' | 'css';

export interface Selector {
  kind: SelectorKind;
  /** A Playwright selector string. */
  value: string;
}

export type ActionType = 'goto' | 'tap' | 'fill' | 'press' | 'select' | 'scroll' | 'back';

export interface Step {
  n: number;
  action: ActionType;
  /** Human-readable description, e.g. tap "Contact Owner". */
  label: string;
  /**
   * What was typed, pressed or chosen. For a scroll, where it ended: "y" for
   * the page, "x,y" for a scrolling container (which then has `targets`).
   */
  value?: string;
  /** True when the value was typed into a password field and was not stored. */
  secret?: boolean;
  targets?: Partial<Record<BuildName, Selector[]>>;
  /** Page path after the step settled, per build. */
  urlAfter?: Partial<Record<BuildName, string>>;
}

export interface CaseFile {
  schemaVersion: 1;
  id: string;
  name: string;
  notes: string[];
  createdAt: string;
  device: string;
  /** Tester-declared: the flow changes backend state (submits a form, saves an item, logs in). */
  stateChanging: boolean;
  /** Path the case starts on, per build. Candidate defaults to the reference path. */
  startPath: Partial<Record<BuildName, string>>;
  steps: Step[];
  /** True once every step has resolved on the candidate build. */
  bound: boolean;
}

/** What the manual session produced. Used only to check that automation follows the same flow. */
export interface Recording {
  caseId: string;
  build: BuildName;
  recordedAt: string;
  urlTrail: string[];
  events: CapturedEvent[];
}

export interface StepResult {
  n: number;
  ok: boolean;
  error?: string;
  url: string;
  usedSelector?: Selector;
  autoBound?: boolean;
  /** The first page load failed (timeout or 5xx) and succeeded on the second try. */
  retried?: boolean;
  screenshot?: string;
}

export interface ReplayResult {
  build: BuildName;
  ok: boolean;
  failedStep?: number;
  error?: string;
  steps: StepResult[];
  events: CapturedEvent[];
}
