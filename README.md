# parity

**Find out whether a new build of your site still sends the same analytics events as the old one.**

Rewrites, framework migrations and redesigns break tracking quietly: an event
stops firing, an attribute changes type, a conversion pixel goes missing, and
nobody notices until the dashboards do. parity opens the two builds in a
mobile-web browser, captures every marketing-vendor event and every call to your
own event APIs, and compares them attribute by attribute.

[![How parity works, in 45 seconds. Click to watch.](media/parity-how-it-works.png)](media/parity-how-it-works.mp4)

*How it works, in 45 seconds. Click the picture to watch the video (no sound).*

- The existing build is the **reference**: the source of truth.
- The new build is the **candidate**: the one being checked.
- The output is one zip per run with a `findings.json` that a person or a coding
  agent can fix from, and an HTML report.

```text
4 findings in 4 root causes across 1 of 1 cases.
    1×  ga data layer (dataLayer): "view_item" is missing attribute /price (reference sends 8500000).
    1×  ga data layer (dataLayer): "page_view" attribute /listing_count has a different type: reference 3, candidate "3".
    1×  facebook data layer (fbq): "track:Lead" is not sent by the candidate build.
    1×  events network hit: "lead_intent" attribute /body/properties/source differs: reference "pdp", candidate "property_page".
```

It knows 16 vendors out of the box (GA, Google Ads, Facebook, Bing, Hotjar and
more, [listed below](#what-is-captured)), and you can add your own. Nothing in
it is tied to one site: the two builds and everything else are settings.

## Contents

- [Quick start](#quick-start)
- [Settings](#settings)
- [Two ways to test](#two-ways-to-test)
- [Side by side](#side-by-side)
- [Record and replay](#record-and-replay)
- [In CI](#in-ci)
- [What is captured](#what-is-captured)
- [The findings file](#the-findings-file)
- [Files](#files)
- [Privacy](#privacy)
- [Limits](#limits)
- [License](#license)

## Quick start

Needs Node 20 or newer.

```bash
git clone https://github.com/aseem-upadhyay/parity.git
```

```bash
cd parity
```

```bash
npm install
```

```bash
npm run setup
```

`npm run setup` downloads the Chromium build that Playwright drives.

Name the two builds, the existing one first. Put each URL in quotes, because `?`
and `&` mean something to the shell.

```bash
npx parity init 'https://www.example.com' 'https://next.example.com'
```

That writes a `.env` file with the two URLs and a `parity.config.json` for the
settings that are lists. Then open both builds side by side:

```bash
npx parity live
```

Use each build by hand, doing the same thing on both. A dashboard shows what
each one sends and where they differ, as you go.

### Using it inside your own project

parity reads its settings and keeps its test cases in the folder it is run from,
so it can live in the repository of the site it tests:

```bash
npm install --save-dev github:aseem-upadhyay/parity
```

```bash
npx playwright install chromium
```

```bash
npx parity init 'https://www.example.com' 'https://next.example.com'
```

## Settings

There are two places for settings, and neither is in the code.

| Where | Holds | Commit it? |
|---|---|---|
| Environment variables, or a `.env` file | The two build URLs and every setting that has one value | No. It is yours, and it can hold a password. |
| `parity.config.json` | Settings that are lists: vendors, masks, rewrites | Yes, if the team shares them |

When the same setting is given more than once, the first of these wins:

1. the command line (`parity live <reference> <candidate>`, `--port`, `--config`)
2. a variable set in the shell or by CI
3. the `.env` file in the folder parity is run from
4. `parity.config.json`
5. the built-in default

Only variables that start with `PARITY_` are read from `.env`, so other tools'
secrets in the same file are left alone. Values are taken as written: no quotes
are needed and nothing is escaped, so a regular expression goes in as it is.

List what parity reads and what each variable is set to right now:

```bash
npx parity env
```

### Environment variables

| Variable | What it sets | Default |
|---|---|---|
| `PARITY_REFERENCE_URL` | The existing build, the source of truth. **Required.** | |
| `PARITY_CANDIDATE_URL` | The new build, the one being checked. **Required.** | |
| `PARITY_REFERENCE_COMMIT` | Commit the reference build was made from. Shown in the report. | |
| `PARITY_CANDIDATE_COMMIT` | Commit the candidate build was made from. Shown in the report. | |
| `PARITY_INTERNAL_APIS` | Your own event APIs: `name=regex` pairs separated by `;`. See [below](#your-own-event-apis). | none |
| `PARITY_IGNORE_KEYS` | Keys left out of the comparison wherever they appear, separated by commas. `*` matches any characters. | none |
| `PARITY_IGNORE_EVENTS` | Events captured but never compared: `vendor\|transport\|name` globs separated by commas. | `ga\|datalayer\|gtm.*` |
| `PARITY_COMPARE_VENDOR_HITS` | Also compare the network hits vendors send. | `false` |
| `PARITY_REPORT_CANDIDATE_EXTRAS` | Also report what only the candidate sends. | `false` |
| `PARITY_DEVICE` | Playwright device to emulate. | `Pixel 7` |
| `PARITY_SETTLE_MS` | How long to wait after each step for events to be sent. | `2500` |
| `PARITY_STEP_TIMEOUT_MS` | How long a step may wait for its element. | `15000` |
| `PARITY_BLOCK_SERVICE_WORKERS` | Block service workers, which hide requests from the harness. | `true` |
| `PARITY_PASSWORD` | Typed into password fields on replay. A case never stores a password. | |
| `PARITY_TESTER` | Your name, written into the findings file. | |
| `PARITY_CASES_DIR` | Folder the test cases are kept in. | `cases` |
| `PARITY_RUNS_DIR` | Folder the runs are written to. | `runs` |
| `PARITY_CONFIG` | Config file to read. | `parity.config.json` |
| `PARITY_PORT` | Port of the live dashboard. | `4700` |

[`.env.example`](.env.example) has all of them with comments.

A value that cannot be used (a URL without `http://`, a number that is not one,
a regular expression that does not compile) stops the command with a list of
what to fix. A `PARITY_` variable parity does not know is reported as a note,
since it is usually a typing mistake.

### Two builds on one host

Both builds can live on one host, with a query parameter choosing between them:

```ini
PARITY_REFERENCE_URL=https://staging.example.com?build=stable
PARITY_CANDIDATE_URL=https://staging.example.com?build=next
```

Query parameters in a build URL are treated as the switch that selects the
build. They are sent with every page the build serves: the start page, and every
page reached from it by a link, where only the request carries them and the
address the page itself sees is left alone. They are left out of the paths
stored in test cases and taken out of every URL inside an event payload, so they
never show up as a difference, also when only one of the two builds needs them
(production against a staging build). Two separate hosts work the same way
without them.

### Your own event APIs

Vendors are recognised out of the box. Your own event or logging backend is not,
because only you know its address. Name each one with a regular expression that
is matched against the full request URL:

```ini
PARITY_INTERNAL_APIS=events=events\.example\.com/v1/track;conversions=api\.example\.com/conversions
```

Their payloads are compared in full. If you are not sure what your site posts
to, `npx parity discover` lists every host a build contacts and the paths of its
XHR, fetch and beacon requests.

An API that sends several events in one request needs two more settings, which
have no room in the short form. Give the variable a JSON list instead, or put
the same list under `internalApis` in `parity.config.json`:

```json
"internalApis": [
  { "name": "events", "pattern": "events\\.example\\.com/v1/track", "eventsPath": "/events", "namePath": "/name" }
]
```

`eventsPath` points at the list of events inside the body and `namePath` at the
name inside one event. `"respond": "stub"` answers the request locally, so that
nothing reaches your backend; the default lets it through.

### The config file

`parity.config.json` holds the settings that are lists.
[`parity.config.example.json`](parity.config.example.json) shows every setting,
including the single-value ones, which can also be written there (`builds`,
`device`, `settleMs` and so on) if you would sooner keep everything in one file.

```json
{
  "vendors": [
    { "name": "my-pixel", "hits": ["^https?://collect\\.pixel\\.example/"], "globals": [{ "global": "myPixelQueue", "kind": "array" }] },
    { "name": "google-ads", "compare": "all" }
  ],
  "masks": [
    { "vendor": "events", "transport": "network", "name": "*", "path": "/body/session_id", "reason": "new on every visit" }
  ],
  "rewrites": []
}
```

- **`vendors`** adds a vendor, or changes a built-in one of the same name.
  `hits` are regular expressions for the addresses its events are sent to,
  `globals` the queues or functions page code calls (`kind` is `array`,
  `function` or `object`).
- **`masks`** leaves one attribute of one vendor's events out of the comparison.
  `path` is a JSON pointer; a `*` segment matches any key or position. The live
  dashboard's **Ignore field** button writes these for you.
- **`rewrites`** replaces text in captured events before they are compared, for
  a value that legitimately differs between the builds (an asset host, a
  version string). Each has `build` (`reference`, `candidate` or `both`),
  `pattern` and `with`.

The file is checked every time it is read. A setting that is not known (usually
a typing mistake), a value of the wrong kind, or a regular expression that does
not compile stops the command with a list of what to fix.

### Keys to ignore everywhere

Some keys differ between any two visits and say nothing about parity:
experiment assignments, session ids. `PARITY_IGNORE_KEYS` leaves a key out
wherever it appears: any vendor, any event, any depth, together with everything
under it. Case counts.

```ini
PARITY_IGNORE_KEYS=*experiment*,session_id
```

To record why each key is ignored, list them in `parity.ignore.json` next to the
config instead. Both sources are used.

```json
{ "keys": [{ "key": "*experiment*", "reason": "experiment assignment" }] }
```

What was left out is listed in `findings.json` under
`comparison.masks.configured`.

## Two ways to test

| | Side by side (`parity live`) | Record and replay (`parity record`, `bind`, `run`) |
|---|---|---|
| Who drives the builds | You, by hand, on both | You once, on the reference; the harness after that |
| Needs test cases | No | Yes |
| When you see differences | While you test | After the run |
| Runs unattended (CI) | No | Yes |
| Copes with builds whose pages are built differently | Yes | Only after binding each step |

Start with side by side to see where the builds stand. Record cases for the
flows that matter, so that they are checked on every build from then on.

## Side by side

Both builds must be running.

```bash
npx parity live
```

To compare two other builds for one session, give their URLs, the reference
first. They take the place of the configured ones, which are left as they are.

```bash
npx parity live 'https://www.example.com' 'https://staging.example.com?build=next'
```

Three windows open: the reference build and the candidate build, each as a
phone-sized page with its own cookies, and a dashboard. Use the two builds by
hand, doing the same thing on each. Nothing is recorded as steps and nothing is
replayed. `--start /path` opens both builds on another page.

The dashboard is also at `http://localhost:4700` (change the port with `--port`
or `PARITY_PORT`). It answers on this machine only. It has three panes:

- **Reference** and **Candidate**: every event each build has sent, newest
  first, grouped by the page it fired on. Click one for its payload. Vendor
  hits, data-layer calls and your internal APIs are all there. A "Not captured"
  note lists addresses a build posts data to that no pattern matches; if one is
  an event or logging backend, add it to `PARITY_INTERNAL_APIS`.
- **Differences**: the root causes, most frequent first, and under each the
  affected events with the fields that differ.

How the comparison works:

- **Page by page.** Events are compared with the events the other build sent on
  the same page (the same path). A page only one build has been on is shown as
  *waiting* and reports nothing, because you have simply not got there yet on
  the other build.
- **Marked sections.** Where the two builds use different addresses for the
  same screen, or a flow crosses several pages, type a name and press **Mark**,
  do the flow on both builds, and press **End mark**. Everything in between is
  compared as one unit.
- **Fired on a different page.** An event both builds send, but on different
  pages, is reported once, at low severity.
- **Counts are advisory.** A person does not scroll or tap exactly the same way
  twice, so "sent 3 times against 2" is low severity here.
- **Values that are generated per visit.** Nothing is run twice, so there is no
  second run to learn these from. Two timestamps, two UUIDs, two random hex ids
  or two Google browser ids are compared by kind, not by value; the dashboard
  lists every field treated this way. For anything else that changes on every
  visit, press **Ignore field** on the difference. The field is added to `masks`
  in `parity.config.json` (the file is created if there is none) and stays
  ignored in later sessions; **Compare again** removes it.

Buttons:

| Button | What it does |
|---|---|
| **Export findings** | Writes what has been compared so far as an ordinary run: `findings.json`, `report.html`, the events of each page, and the zip to send. |
| **Clear** | Forgets the events collected so far and starts comparing afresh. |
| **End** | Closes both builds. Closing both build windows does the same. |

Every event is also written to `live/<session>/reference.events.jsonl` and
`candidate.events.jsonl` as it arrives, so a long session survives a crash and
Clear loses nothing.

In an exported `findings.json`, `comparison.mode` is `"live"`: each case is one
page or marked section, a finding's `step` is the order in which that page was
first visited, `step_mismatch` means "fired on a different page", and
`comparison.oneSided` lists the pages only one build was taken to.

## Record and replay

Both builds must be running.

### 1. Record on the reference build

```bash
npx parity record
```

A phone-sized browser opens with a small dark toolbar.

1. Go to the page where the test starts. Log in first if the flow needs it.
2. Press **New case**, give it a name, tick the box if the flow changes backend
   data (submits a form, saves an item, logs in), press **Start**. The page
   reloads so that page-load events belong to the case.
3. Do the flow. The toolbar counts steps and events. Use **↕** to move it if it
   covers something, and **Note** to leave a remark.
4. Press **Stop**. Record more cases, or close the browser.

### 2. Bind to the candidate build

```bash
npx parity bind
```

Each new case is replayed on the candidate build. Where its markup is different
and a step cannot find its element, the toolbar asks you to tap the matching
element once. That tap is saved as the candidate's selector. For a step that
scrolls a row or a list, tap anywhere inside it.

If a case starts on a different URL in the candidate build:

```bash
npx parity bind my-case --start /new/path
```

### 3. Run

```bash
npx parity run
```

Every case runs on the reference build, the candidate build, and the reference
build again. The second reference run shows which fields change on every run
(timestamps, session ids) so they are not reported. Cases marked as changing
backend data skip that extra run.

A start page that times out or answers with a server error is opened a second
time before the case is given up on. A case that cannot be replayed is listed as
failed and the rest still run.

The run prints where it wrote the report and the bundle. **Send the
`parity-<run>.zip` file.** If it prints a "Check first" note, read that before
the findings: it names an internal API the reference build sent nothing to,
which usually means its pattern needs correcting.

Run a single case, for example to confirm a fix:

```bash
npx parity run my-case
```

### All commands

| Command | What it does |
|---|---|
| `npx parity init [reference candidate]` | Write `.env` and `parity.config.json` in this folder. A file that is already there is left alone. |
| `npx parity env` | List the variables parity reads and what each is set to. |
| `npx parity discover` | Browse a build by hand, then list every vendor captured and every other host contacted, with the paths of its XHR, fetch and beacon requests. Use it first, to see whether a vendor or an event API is being missed. |
| `npx parity live [reference candidate]` | Compare both builds side by side while you use them by hand. |
| `npx parity record` | Record cases on the reference build. |
| `npx parity bind [case]` | Replay on the candidate build and point at any element it cannot find. |
| `npx parity run [case…]` | Replay on both builds and write the findings bundle. |
| `npx parity verify [case]` | Replay on the reference build only and check it follows the manual recording. |
| `npx parity state <case>` | Re-capture the logged-in session a case starts from, when it has expired. |
| `npx parity list` | List recorded cases. |
| `npx parity bundle [run folder]` | Zip a run again. |
| `npx parity merge a.zip b.zip -o merged` | Combine bundles from several testers; duplicate findings are dropped. |

`npx parity help` lists every option.

## In CI

A CI job needs no files of its own: give it the two URLs as variables and it
runs the cases committed with your project.

```bash
PARITY_REFERENCE_URL='https://www.example.com' PARITY_CANDIDATE_URL='https://preview-123.example.com' npx parity run --fail-on high
```

`run` exits with status 0 whatever it finds. `--fail-on` names the severity that
should fail the job: it exits with status 1 when a finding of that severity or
higher exists (`high`, `medium`, `low`, or `any`), or when a case could not be
replayed.

A case that types a password needs `PARITY_PASSWORD`; keep it in the CI system's
secrets. Keep the `parity-<run>.zip` as the job's artifact.

## What is captured

For each vendor, two things are captured where they exist: the calls made to its
data layer or queue in the page, and the network hits it sends.

Only the data-layer calls are compared. A network hit is built by the vendor's
own library and carries fields nobody on the team wrote or can look up, while a
data-layer call is exactly what the page's code handed over, which makes it the
thing to debug from. Hits are still captured, shown on the live dashboard and
kept in the logs. Internal APIs are the exception: they are yours, so their
payloads are compared in full.

| Vendor | Data layer / queue (compared) | Network hits (captured) |
|---|---|---|
| GA | `dataLayer` | `google-analytics.com`, `analytics.google.com` collect |
| Google Ads | none: the tag manager fires it | conversion, remarketing and consent pings; compared on whether each fires |
| Floodlight | none: the tag manager fires it | `*.fls.doubleclick.net` activity tags; compared on whether each fires |
| Facebook | `fbq` | `facebook.com/tr` |
| Bing | `uetq` | `bat.bing.com/action` |
| Hotjar | `hj` | session-recording stream |
| Contentsquare | `_uxa` | session-recording stream |
| Criteo | `criteo_q` | `criteo.com/event` |
| Outbrain | `obApi` | `tr.outbrain.com` |
| Taboola | `_tfa` | `trc.taboola.com`, `trc-events.taboola.com` |
| RTB House | `rtbhEvents` | `creativecdn.com/tags` |
| OpenAI pixel | `oaiq` | `bzr.openai.com/…/sdk/events` |
| Trovit | `ta` | `trovit.com` |
| Branch | `branch` | `api2.branch.io` |
| MoEngage | `Moengage` | `/sdk/report/` |
| Audience Play | | `audienceplay.*` (pattern unverified) |
| Internal APIs | | whatever you list; the full payload is compared |

A vendor that is not here is added under `vendors` in
[the config file](#the-config-file).

Things to know:

- **Vendor hits are answered locally.** The vendor's library still loads from the
  vendor; the event hits it sends are captured and answered by the harness, so
  test traffic does not reach the vendor. Branch is the exception: its SDK needs
  the real answer to its first call, so its hits pass through. Internal APIs pass
  through by default. Both are settable with `"respond": "stub"`.
- **Hotjar and Contentsquare** stream a session recording that never matches
  between two runs. Only their explicit calls (`hj('event', …)`, `_uxa.push(…)`)
  are compared, whatever `PARITY_COMPARE_VENDOR_HITS` says.
- **GTM's own events** (`gtm.js`, `gtm.click`, …) describe the page markup, which
  legitimately differs between codebases. They are ignored by default.
- **Google Ads and Floodlight have no data layer.** Page code never calls
  them: the tag manager fires them from `dataLayer` events, which are compared.
  What is checked on top of that is whether each conversion or activity fires at
  all, identified by its type and account id (`conversion:123456789`). The
  fields inside the hit, and how many times it fired, are not compared.
- **Changing what is compared of a vendor's hits**: under `vendors`, give the
  vendor `"compare": "all"` (every field), `"presence"` (fires or not) or
  `"api-only"` (nothing). `PARITY_COMPARE_VENDOR_HITS=true` compares every field
  for every vendor that has no setting of its own; a data-layer difference then
  shows up twice, once in the data layer and once in the hit built from it.
- **Callback functions are not compared.** `event_callback` in a gtag call and
  `eventCallback` in a GTM push are page code that is never sent to the vendor,
  so a build that passes one and a build that does not are treated as equal.
- **The vendor patterns come from each vendor's public tag behaviour.** Run
  `npx parity discover` on your own builds and correct any that are off.

## The findings file

`findings.json` follows [`schema/findings.schema.json`](schema/findings.schema.json)
and is validated before it is written. Read it in this order:

1. **`cases`**: what ran. Only cases with `status: "compared"` produce findings.
   A case that failed to replay is a broken test, not a parity problem, and
   `error` says which step failed.
2. **`groups`**: one entry per root cause, most frequent first. Each finding
   lists the `signature` of every group it belongs to in `signatures`, and each
   group lists its findings in `findingIds`. Findings that share a signature are
   fixed by the same change, so fix by group. A finding with several attribute
   differences belongs to several groups, so there can be more groups than
   findings.
3. **`findings`**: one entry per affected event in a case.

A finding:

```json
{
  "id": "f_2613a4c52e",
  "type": "missing_event",
  "severity": "high",
  "summary": "facebook data layer (fbq): \"track:AddToCart\" is not sent by the candidate build at step 5 (tap \"Add to cart\").",
  "vendor": "facebook",
  "transport": "datalayer",
  "event": "track:AddToCart",
  "endpoint": "fbq",
  "case": { "id": "add-to-cart-from-search", "name": "Add to cart from search", "step": 5, "action": "tap \"Add to cart\"" },
  "url": { "reference": "/product?id=101", "candidate": "/product?id=101" },
  "diffs": [],
  "signatures": ["facebook:datalayer:track:AddToCart:missing_event"],
  "expected": { "step": 5, "name": "track:AddToCart", "endpoint": "fbq", "data": ["track", "AddToCart", { "content_ids": ["101"] }] },
  "actual": null,
  "origin": "{{BASE}}/product?id=101:30:3",
  "evidence": ["evidence/add-to-cart-from-search/reference.events.json", "evidence/add-to-cart-from-search/reference.step5.jpg"],
  "verify": "npx parity run --case add-to-cart-from-search"
}
```

The comparison asks one question: is everything the reference build sends also
sent by the candidate, with the same values? What only the candidate sends is
not a finding: an attribute or list item the reference does not have, an event
the reference never sends, or an event the candidate sends more often. To list
those as well, set `PARITY_REPORT_CANDIDATE_EXTRAS=true`.
`comparison.candidateExtras` in the file says which of the two was used.

| `type` | Meaning | Severity |
|---|---|---|
| `missing_event` | The reference sends it, the candidate never does in this case. | high |
| `attribute_mismatch` | Both send it; `diffs` lists each attribute of the reference event that the candidate lacks, or sends with a different value or type. | high |
| `count_mismatch` | Both send it, the candidate fewer times. `count` has both numbers. | medium |
| `step_mismatch` | Same event, fired on a different step. | low |
| `extra_event` | Only with candidate extras reported: the candidate sends it, the reference never does. | medium |

- `expected` is the event exactly as the reference build sent it, `actual` as the
  candidate sent it. The fix is to make `actual` equal `expected`.
- `diffs[].path` is a JSON pointer into `data`. A string that holds JSON is
  expanded first, in data-layer calls and network hits alike, so the pointer
  can reach inside it.
- `origin` is the place in the reference build's code that fired the event, when
  the browser exposed it. It is present for data-layer events only.
- `{{BASE}}` and `{{HOST}}` stand for each build's own address, so that page
  URLs inside payloads compare equal.
- `comparison.masks` lists every attribute left out of the comparison and why.
  An attribute that changed between two runs of the reference build inside one
  item of a list is left out for every item of that list, and its path has `*`
  where the item's position would be.
  `comparison.unstable` lists events whose count differed between two runs of the
  reference build; they are not compared for that case. The one exception: an
  event the reference sent on both runs and the candidate never sent is still
  reported as missing.
- `comparison.absent` lists the vendor channels one build never used. An entry
  with a `note` may be a gap in what was captured and not a difference between
  the builds: an internal API whose pattern does not match where the reference
  build sends its events. Its findings are still listed; settle the note first.
- `verify` re-runs just that case. It needs both builds running.

## Files

Everything is kept in the folder parity is run from.

| Path | Holds | Share it? |
|---|---|---|
| `.env` | The two build URLs and your other settings | **no**, it can hold a password |
| `parity.config.json` | Vendors, masks and rewrites | yes, if the team shares them |
| `parity.ignore.json` | Your own keys to ignore, with reasons | up to you |
| `cases/<id>.json` | Steps and per-build selectors | yes, commit it with the project it tests |
| `cases/<id>.recording.json` | Events from the manual session | yes |
| `cases/<id>.state.json` | Cookies and tokens the case starts from | **no** |
| `runs/<run>/` | `findings.json`, `report.html`, `evidence/` | via the zip |
| `live/<session>/` | Event logs of a side-by-side session, one line per event | no |
| `discovery/<build>.json` | What `parity discover` saw | no |
| `runs/<run>/findings.invalid.json` | Findings that failed their own schema check, kept so the run is not lost. Report it as a bug in the harness. | with the bug report |

In a project that uses parity, add these to `.gitignore`:

```gitignore
.env
*.state.json
runs/
live/
discovery/
```

## Privacy

- **Bundles and logs hold full event payloads**, including whatever the test
  account exposes (phone number, email). So does the live dashboard. Keep them
  out of public channels.
- **Session snapshots (`*.state.json`) hold login cookies and tokens.** They are
  never put in a bundle. Never commit or share them.
- **Passwords are never stored.** A case that types one reads it from
  `PARITY_PASSWORD` when it runs.
- **If the reference build is production, a form you submit there is a real
  submission.** Vendor hits are answered locally, but your own APIs are let
  through unless you set `"respond": "stub"`.
- **The dashboard answers on this machine only**, and only to the page it
  served.

## Limits

- The browser is Chromium emulating a phone (user agent, viewport, touch), not
  real mobile Safari.
- Drags are not recorded. Taps, typing, Enter, dropdowns, browser back and
  scrolling are, including a swipe that scrolls a row or a list inside the page.
  A scroll is replayed in short moves to where it ended, not along the exact
  path the finger took.
- Typing is replayed as one fill, not key by key. Events fired per keystroke will
  fire once on both builds.
- When both builds share a backend, cases run one after the other and backend
  data can still drift between them. Resetting data and accounts is up to the
  tester.
- Certificate errors are ignored, so that local and staging builds with
  self-signed certificates can be tested.

## License

[MIT](LICENSE)
