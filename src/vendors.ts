import { Config, VendorDef } from './types';

/**
 * Built-in vendor registry.
 *
 * "hits" are the endpoints an event is sent to, never the vendor's library file:
 * libraries still load from the vendor, hits are answered locally.
 *
 * These patterns come from each vendor's public tag behaviour and have not been
 * checked against your builds. Run "parity discover" on the reference build and
 * add or correct entries under "vendors" in parity.config.json.
 */
export const BUILTIN_VENDORS: VendorDef[] = [
  {
    name: 'ga',
    hits: [
      '^https?://[^/]*google-analytics\\.com/([gjr]/)?collect',
      '^https?://[^/]*analytics\\.google\\.com/g/collect',
      '^https?://stats\\.g\\.doubleclick\\.net/([gj]/)?collect',
    ],
    globals: [{ global: 'dataLayer', kind: 'array' }],
  },
  {
    name: 'google-ads',
    hits: [
      '^https?://googleads\\.g\\.doubleclick\\.net/pagead/(viewthroughconversion|conversion)',
      '^https?://www\\.googleadservices\\.com/pagead/conversion',
      '^https?://www\\.google\\.[a-z.]+/pagead/1p-(user-list|conversion)',
      '^https?://www\\.google\\.[a-z.]+/(rmkt/collect|measurement/conversion|ccm/collect|ads/ga-audiences)',
      '^https?://ad\\.doubleclick\\.net/ccm/s/collect',
    ],
    // Fired by the tag manager from dataLayer events; page code never calls it, so there is no
    // call to compare. What can go wrong is a conversion that does not fire at all.
    compare: 'presence',
  },
  {
    // Campaign Manager conversion tags, loaded as an iframe or image.
    name: 'floodlight',
    hits: ['^https?://\\d+\\.fls\\.doubleclick\\.net/', '^https?://ad\\.doubleclick\\.net/(ddm/)?activity'],
    compare: 'presence',
  },
  {
    name: 'facebook',
    hits: ['^https?://(www\\.)?facebook\\.com/tr/?(\\?|$)'],
    globals: [{ global: 'fbq', kind: 'function' }],
  },
  {
    name: 'bing',
    // /p/action/<id>.js is the tag's configuration file, not an event.
    hits: ['^https?://bat\\.bing\\.com/action/'],
    globals: [{ global: 'uetq', kind: 'array' }],
  },
  {
    name: 'hotjar',
    hits: ['^https?://(in|metrics|content|vc|ws\\d*)\\.hotjar\\.(com|io)/'],
    websockets: ['^wss?://[^/]*hotjar\\.(com|io)/'],
    // The recording stream never matches between two runs. Only explicit hj() calls are compared.
    compare: 'api-only',
    globals: [{ global: 'hj', kind: 'function' }],
  },
  {
    name: 'contentsquare',
    hits: ['^https?://(?!t\\.contentsquare\\.net)[^/]*(contentsquare\\.net|clicktale\\.net)/'],
    compare: 'api-only',
    globals: [{ global: '_uxa', kind: 'array' }],
  },
  {
    name: 'criteo',
    hits: ['^https?://[^/]*criteo\\.(com|net)/event'],
    globals: [{ global: 'criteo_q', kind: 'array' }],
  },
  {
    name: 'outbrain',
    hits: ['^https?://tr\\.outbrain\\.com/'],
    globals: [{ global: 'obApi', kind: 'function' }],
  },
  {
    name: 'taboola',
    hits: ['^https?://trc(-events)?\\.taboola\\.com/'],
    globals: [{ global: '_tfa', kind: 'array' }],
  },
  {
    name: 'rtb',
    hits: ['^https?://[^/]*creativecdn\\.com/tags'],
    globals: [{ global: 'rtbhEvents', kind: 'array' }],
  },
  {
    name: 'trovit',
    hits: ['^https?://[^/]*trovit\\.com/(?![^?]*\\.js(\\?|$))'],
    globals: [{ global: 'ta', kind: 'function' }],
  },
  {
    name: 'branch',
    hits: ['^https?://api2?\\.branch\\.io/'],
    // Branch needs the real answer to its "open" call before it sends anything else.
    respond: 'passthrough',
    globals: [{ global: 'branch', kind: 'object', methods: ['logEvent', 'track', 'setIdentity', 'logout'] }],
  },
  {
    name: 'moengage',
    // Only the event report. Settings and device registration must get their real answers.
    hits: ['^https?://(sdk|api)-\\d+\\.moengage\\.com/v\\d+/sdk/report/'],
    globals: [
      {
        global: 'Moengage',
        kind: 'object',
        methods: [
          'track_event',
          'track_page_view',
          'add_unique_user_id',
          'update_unique_user_id',
          'add_user_attribute',
          'add_first_name',
          'add_last_name',
          'add_user_name',
          'add_email',
          'add_mobile',
          'add_gender',
          'add_birthday',
          'destroy_session',
        ],
      },
    ],
  },
  {
    name: 'openai-pixel',
    hits: ['^https?://bzr\\.openai\\.com/v\\d+/sdk/events'],
    globals: [{ global: 'oaiq', kind: 'function' }],
  },
  {
    name: 'audience-play',
    hits: ['^https?://[^/]*audienceplay\\.[a-z]+/(?![^?]*\\.js(\\?|$))'],
  },
];

export interface CompiledVendor extends VendorDef {
  hitRes: RegExp[];
  wsRes: RegExp[];
}

export interface CompiledInternal {
  name: string;
  re: RegExp;
  respond: 'stub' | 'passthrough';
  eventsPath?: string;
  namePath?: string;
}

export interface Registry {
  vendors: CompiledVendor[];
  internal: CompiledInternal[];
}

export function buildRegistry(cfg: Config): Registry {
  const byName = new Map<string, VendorDef>();
  for (const v of BUILTIN_VENDORS) byName.set(v.name, v);
  for (const v of cfg.vendors || []) byName.set(v.name, { ...(byName.get(v.name) || {}), ...v });
  const vendors: CompiledVendor[] = [];
  for (const v of byName.values()) {
    vendors.push({
      ...v,
      hitRes: (v.hits || []).map((s) => new RegExp(s, 'i')),
      wsRes: (v.websockets || []).map((s) => new RegExp(s, 'i')),
    });
  }
  const internal: CompiledInternal[] = (cfg.internalApis || []).map((a) => ({
    name: a.name,
    re: new RegExp(a.pattern, 'i'),
    respond: a.respond || 'passthrough',
    eventsPath: a.eventsPath,
    namePath: a.namePath,
  }));
  return { vendors, internal };
}

/**
 * How much of a vendor's network hits is compared. Its own "compare" setting
 * decides when it has one; otherwise the config's default does.
 */
export function hitMode(cfg: Config, vendor: VendorDef): 'all' | 'presence' | 'none' {
  if (vendor.compare === 'all' || vendor.compare === 'presence') return vendor.compare;
  if (vendor.compare === 'api-only') return 'none';
  return cfg.compareVendorHits ? 'all' : 'none';
}

/** What is captured but left out of the comparison, with the reason, for the findings file. */
export function notCompared(cfg: Config, reg: Registry): Array<{ vendor: string; reason: string }> {
  const out: Array<{ vendor: string; reason: string }> = [];
  for (const v of reg.vendors) {
    const mode = hitMode(cfg, v);
    if (mode === 'all') continue;
    const queue = (v.globals || []).map((g) => g.global).join(', ');
    out.push({
      vendor: v.name,
      reason: mode === 'presence'
        ? 'only whether each network hit fires is compared, not the fields it carries'
        : queue
        ? `network hits are captured but not compared; only the calls made to ${queue} are`
        : 'network hits are captured but not compared, and this vendor has no data layer or queue, so nothing of it is compared',
    });
  }
  return out;
}

export type Match =
  | { kind: 'vendor'; vendor: CompiledVendor }
  | { kind: 'internal'; api: CompiledInternal }
  | null;

export function matchUrl(reg: Registry, url: string): Match {
  for (const api of reg.internal) if (api.re.test(url)) return { kind: 'internal', api };
  for (const vendor of reg.vendors) if (vendor.hitRes.some((re) => re.test(url))) return { kind: 'vendor', vendor };
  return null;
}
