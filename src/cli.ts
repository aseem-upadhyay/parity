import * as fs from 'fs';
import * as path from 'path';
import { bindCase } from './bind';
import { openSession, StorageState } from './browser';
import { bundleRun } from './bundle';
import { listCaseIds, loadCase, loadRecording, loadState, saveState, selectCases } from './cases';
import { CONFIG_FILE, IGNORE_FILE, configPath, initProject, loadConfig } from './config';
import { discover } from './discover';
import { ENV_FILE, ENV_VARS, loadEnvFile, readEnv } from './env';
import { liveSession } from './live';
import { mergeBundles } from './merge';
import { recordSession } from './record';
import { replayCase } from './replay';
import { FAIL_ON, failureOf, fidelityOf, runSuite } from './run';
import { EVENT_TYPES, HostStat } from './tap';
import { BuildName } from './types';
import { displayUrl, joinUrl } from './util';

const HELP = `parity: record a flow once, replay it on two builds, diff every event.

Setup
  parity init [reference candidate]
                                  Write .env and parity.config.json in this folder. Give the two build
                                  URLs to have them filled in, or put them in .env afterwards.
  parity env                      List the environment variables parity reads and what each is set to.
  parity discover [--build B]     Browse a build by hand and list every vendor and host it talks to.

Recording (a tester does this)
  parity record                   Open the reference build with the recorder toolbar.
  parity bind [case]              Replay on the candidate build; tap the element for any step it cannot find.
                                  --start /path   use a different start path on the candidate build
  parity verify [case]            Replay on the reference build and check it follows the recording.
  parity state <case>             Re-capture the logged-in session a case starts from.
  parity list                     List recorded cases.

Manual, side by side (a tester does this; nothing is recorded or replayed)
  parity live [reference candidate]
                                  Open both builds in two phone-sized windows and a dashboard that shows
                                  each build's events and the differences between them as you go.
                                  Two URLs, reference first, compare those instead of the configured
                                  ones, for this session only. Put each in quotes:
                                    parity live 'https://a.example?env=old' 'https://a.example?env=new'
                                  --port 4700     port of the dashboard (or PARITY_PORT)
                                  --start /path   page both builds open on

Running
  parity run [case…]              Replay every case (or the named ones) on both builds and write the findings bundle.
                                  --case a,b      another way to name the cases
                                  --no-calibrate  skip the second reference run that finds volatile fields
                                  --headed        show the browser
                                  --fail-on high|medium|low|any
                                                  exit with status 1 when a finding of that severity or
                                                  higher exists, or a case could not be replayed (for CI)
  parity bundle [run folder]      Zip a run again (run does this already).
  parity merge <bundles…> -o dir  Combine bundles from several testers.

Common options
  --config file                   Use another config file (or PARITY_CONFIG).
  --build reference|candidate     Which build to open (record, discover). Default: reference.

Settings
  The two builds are named by PARITY_REFERENCE_URL and PARITY_CANDIDATE_URL. Every setting with a
  single value has a PARITY_ variable; "parity env" lists them. Variables can be kept in a .env file
  in the folder parity is run from. Lists (vendors, masks, rewrites) go in parity.config.json.
  The command line wins over the environment, the environment over .env, and .env over the config file.
`;

export interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

export function parse(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  const bool = new Set(['headed', 'headless', 'no-calibrate', 'help', 'no-bundle']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o') out.flags.out = argv[++i];
    else if (a === '-h') out.flags.help = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out.flags[k] = v;
      else if (bool.has(k)) out.flags[k] = true;
      else out.flags[k] = argv[++i] ?? '';
    } else out._.push(a);
  }
  return out;
}

/** The cases named on the command line, after the command ("run a b") or with --case a,b. */
export function casesArg(args: Args): string | undefined {
  const named = [...args._.slice(1), typeof args.flags.case === 'string' ? args.flags.case : ''].filter(Boolean);
  return named.length ? named.join(',') : undefined;
}

const log = (line: string) => console.log(line);

function buildOf(args: Args): BuildName {
  const b = String(args.flags.build || 'reference');
  if (b !== 'reference' && b !== 'candidate') throw new Error('--build must be "reference" or "candidate".');
  return b;
}

async function run(argv: string[]): Promise<number> {
  const args = parse(argv);
  const cmd = args._[0];
  const cwd = process.cwd();
  if (!cmd || args.flags.help || cmd === 'help') {
    log(HELP);
    return 0;
  }
  if (cmd === 'init') {
    const urls = args._.slice(1);
    if (urls.length !== 0 && urls.length !== 2) throw new Error('Give both URLs, the reference first and the candidate second, or neither.');
    const { written, kept } = initProject(cwd, urls.length ? { reference: urls[0], candidate: urls[1] } : undefined);
    for (const f of written) log(`Wrote ${f}`);
    for (const f of kept) log(`Kept  ${f} (already there)`);
    const envKept = kept.some((f) => path.basename(f) === ENV_FILE);
    if (envKept) log(`\nAdd PARITY_REFERENCE_URL and PARITY_CANDIDATE_URL to ${ENV_FILE}${urls.length ? ': it was not changed' : ''}.`);
    else if (!urls.length) log(`\nPut the two build URLs in ${ENV_FILE}: PARITY_REFERENCE_URL and PARITY_CANDIDATE_URL.`);
    log(`${ENV_FILE} can hold a password and is yours alone: keep it out of version control.`);
    log('Next: npx parity discover, to see what the reference build sends.');
    return 0;
  }
  const envFile = loadEnvFile(cwd);
  if (cmd === 'env') {
    const settings = readEnv();
    log(envFile ? `Read ${envFile}. A variable set in the shell wins over the file.\n` : `No ${ENV_FILE} file in ${cwd}; showing the shell's variables.\n`);
    for (const v of ENV_VARS) {
      const value = process.env[v.name]?.trim();
      // A password is never printed.
      const shown = !value ? '(not set)' : v.name === 'PARITY_PASSWORD' ? '(set)' : value;
      log(`${v.name.padEnd(32)} ${shown}\n${''.padEnd(33)}${v.sets}${v.example ? ` Example: ${v.example}` : ''}`);
    }
    for (const k of settings.unknown) log(`\n${k} is set, but parity does not read a variable of that name.`);
    return 0;
  }
  if (cmd === 'merge') {
    const outDir = path.resolve(cwd, String(args.flags.out || 'merged'));
    const { file, duplicates } = mergeBundles(args._.slice(1).map((p) => path.resolve(cwd, p)), outDir);
    log(`Merged ${args._.length - 1} bundle(s): ${file.findings.length} findings in ${file.groups.length} root causes (${duplicates} duplicates dropped).`);
    log(`  ${path.join(outDir, 'findings.json')}`);
    return 0;
  }

  // "parity live <reference URL> <candidate URL>" compares those two instead of the ones in the config.
  const given = cmd === 'live' ? args._.slice(1) : [];
  if (given.length !== 0 && given.length !== 2) {
    throw new Error('Give both URLs, the reference first and the candidate second, or neither to use the configured ones.');
  }
  const configFlag = args.flags.config ? String(args.flags.config) : undefined;
  const cfg = loadConfig(cwd, configFlag, given.length ? { reference: given[0], candidate: given[1] } : undefined);
  const settings = readEnv();
  for (const k of settings.unknown) log(`Note: ${k} is set, but parity does not read a variable of that name. "parity env" lists the ones it does.`);
  const headless = !!args.flags.headless;
  if (cfg.ignoreKeys?.length && (cmd === 'run' || cmd === 'live')) log(`Ignoring ${cfg.ignoreKeys.length} key pattern(s) from ${IGNORE_FILE} and PARITY_IGNORE_KEYS.`);

  switch (cmd) {
    case 'discover': {
      const build = buildOf(args);
      log(`Browse the ${build} build, then close the browser window.`);
      const d = await discover(cfg, { build, headless, startPath: args.flags.start ? String(args.flags.start) : undefined, outDir: path.resolve(cwd, 'discovery') });
      log('\nCaptured events');
      if (!d.captured.length) log('  none');
      for (const c of d.captured) log(`  ${c.vendor.padEnd(14)} ${c.transport.padEnd(9)} ${String(c.count).padStart(4)}  ${c.name}${c.compared ? '' : '  (not compared)'}`);
      log('\nOther hosts contacted that no vendor pattern matched');
      if (!d.unmatchedHosts.length) log('  none');
      // XHR, fetch and beacon requests are how events are sent, so their paths are shown.
      const calls = (h: HostStat) => h.samples.filter((s) => EVENT_TYPES.includes(s.type));
      for (const h of d.unmatchedHosts) {
        log(`  ${h.host.padEnd(40)} ${String(h.requests).padStart(4)} requests  ${h.types.join(', ')}`);
        for (const s of calls(h)) log(`      ${s.method} ${s.path}`);
      }
      if (d.ownHost && calls(d.ownHost).length) {
        log(`\nXHR, fetch and beacon requests to the build's own host (${d.ownHost.host})`);
        for (const s of calls(d.ownHost)) log(`  ${s.method} ${s.path}`);
      }
      log(`\nSaved to discovery/${build}.json. Add missing vendors under "vendors" in ${CONFIG_FILE}, and missing event APIs under "internalApis" there or in PARITY_INTERNAL_APIS.`);
      return 0;
    }
    case 'record': {
      const saved = await recordSession(cfg, { build: buildOf(args), headless, startPath: args.flags.start ? String(args.flags.start) : undefined, log });
      log(saved.length ? `\nRecorded: ${saved.join(', ')}\nNext: npx parity bind` : '\nNo case was recorded.');
      return 0;
    }
    case 'bind': {
      const only = casesArg(args);
      const cases = selectCases(cfg, only);
      let failed = 0;
      for (const c of cases) {
        if (c.bound && !only) continue;
        log(`▶ ${c.id}`);
        const r = await bindCase(cfg, c, { headless, startPath: args.flags.start ? String(args.flags.start) : undefined, log });
        if (!r.ok) failed++;
      }
      return failed ? 1 : 0;
    }
    case 'verify': {
      const cases = selectCases(cfg, casesArg(args));
      let bad = 0;
      for (const c of cases) {
        const r = await replayCase(cfg, c, 'reference', { headless: !args.flags.headed });
        if (!r.ok) {
          bad++;
          log(`✗ ${c.id}: stopped at step ${r.failedStep}: ${r.error}`);
          continue;
        }
        const f = fidelityOf(loadRecording(cfg, c.id), r);
        if (f.ok) log(`✓ ${c.id}: follows the recording`);
        else {
          bad++;
          log(`✗ ${c.id}: differs from the recording`);
          for (const u of f.urlMismatches) log(`    step ${u.step}: recorded ${u.recorded}, replayed ${u.replayed}`);
          for (const e of f.eventMismatches) log(`    ${e.event}: recorded ${e.recorded}, replayed ${e.replayed}`);
        }
      }
      return bad ? 1 : 0;
    }
    case 'state': {
      const id = args._[1];
      if (!id) throw new Error('Usage: parity state <case>');
      const c = loadCase(cfg, id);
      const session = await openSession(cfg, 'reference', { headless: false, storageState: loadState(cfg, id) });
      await session.page.goto(joinUrl(cfg.builds.reference, c.startPath.reference || '/'));
      log('Sign in or fix the session, then press Enter here to save it.');
      await new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));
      saveState(cfg, id, (await session.context.storageState()) as StorageState);
      await session.close();
      process.stdin.pause();
      log(`Saved the session for ${id}.`);
      return 0;
    }
    case 'list': {
      if (!listCaseIds(cfg).length) log(`No test cases in ${cfg.casesDir}. Record one with "npx parity record".`);
      for (const id of listCaseIds(cfg)) {
        const c = loadCase(cfg, id);
        log(`${id.padEnd(40)} ${String(c.steps.length - 1).padStart(3)} steps  ${c.bound ? 'bound' : 'not bound'}${c.stateChanging ? '  changes backend data' : ''}`);
      }
      return 0;
    }
    case 'run': {
      const failOn = args.flags['fail-on'] === undefined ? undefined : String(args.flags['fail-on']);
      if (failOn !== undefined && !FAIL_ON.includes(failOn)) throw new Error('--fail-on must be "high", "medium", "low" or "any".');
      const out = await runSuite(cfg, {
        only: casesArg(args),
        calibrate: !args.flags['no-calibrate'],
        headless: !args.flags.headed,
        bundle: !args.flags['no-bundle'],
        log,
      });
      const s = out.file.summary;
      log(`\n${s.findings.total} findings in ${s.groups} root causes across ${s.cases.compared} of ${s.cases.total} cases.`);
      if (s.cases.replayFailed) log(`${s.cases.replayFailed} case(s) could not be replayed and were not compared.`);
      for (const g of out.file.groups.slice(0, 10)) log(`  ${String(g.occurrences).padStart(3)}×  ${g.summary}`);
      for (const a of out.file.comparison.absent) if (a.note) log(`\nCheck first: ${a.note}`);
      log(`\nReport:   ${path.join(out.runDir, 'report.html')}`);
      log(`Findings: ${path.join(out.runDir, 'findings.json')}`);
      if (out.zip) log(`Bundle:   ${out.zip}`);
      const why = failOn ? failureOf(out.file, failOn) : undefined;
      if (why) {
        log(`\nExiting with status 1 (--fail-on ${failOn}): ${why}.`);
        return 1;
      }
      return 0;
    }
    case 'live': {
      const port = args.flags.port === undefined ? (settings.port ?? 4700) : Number(args.flags.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be a port number, for example 4700.');
      log(`Reference (source of truth): ${displayUrl(cfg.builds.reference)}`);
      log(`Candidate (being checked):   ${displayUrl(cfg.builds.candidate)}`);
      log('Opening both builds side by side. Use each one by hand; the dashboard compares their events as you go.');
      log('Press End on the dashboard, or close both build windows, to finish.');
      const out = await liveSession(cfg, {
        headless,
        port,
        startPath: args.flags.start ? String(args.flags.start) : undefined,
        configFile: configPath(cwd, configFlag),
        log,
      });
      for (const dir of out.exports) log(`Exported: ${dir}`);
      if (!out.exports.length) log('Nothing was exported. The event logs are kept in the folder above.');
      return 0;
    }
    case 'bundle': {
      let dir = args._[1];
      if (!dir) {
        const runs = fs.existsSync(cfg.runsDir) ? fs.readdirSync(cfg.runsDir).filter((d) => fs.statSync(path.join(cfg.runsDir, d)).isDirectory()).sort() : [];
        if (!runs.length) throw new Error('No runs yet. Run "npx parity run" first.');
        dir = path.join(cfg.runsDir, runs[runs.length - 1]);
      }
      log(`Bundle: ${bundleRun(path.resolve(cwd, dir))}`);
      return 0;
    }
    default:
      log(HELP);
      return 1;
  }
}

export function main(argv: string[]): void {
  run(argv).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`parity: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
