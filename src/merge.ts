import * as fs from 'fs';
import * as path from 'path';
import { readBundle } from './bundle';
import { buildGroups, Finding, FindingsFile, summarize } from './findings';
import { renderReport } from './report';
import { validateFindings } from './schema';
import { runId, writeJson } from './util';

/**
 * Combine bundles from several testers into one findings file. A finding seen
 * by more than one tester is kept once; evidence is copied under the run it came from.
 */
export function mergeBundles(inputs: string[], outDir: string): { file: FindingsFile; outDir: string; duplicates: number } {
  if (inputs.length < 1) throw new Error('Give at least one bundle, run folder or findings.json to merge.');
  fs.mkdirSync(outDir, { recursive: true });
  const files: FindingsFile[] = [];
  const findings = new Map<string, Finding>();
  let duplicates = 0;

  for (const input of inputs) {
    const entries = readBundle(input);
    const raw = entries['findings.json'];
    if (!raw) throw new Error(`${input} has no findings.json.`);
    const file = JSON.parse(Buffer.from(raw).toString('utf8')) as FindingsFile;
    const problems = validateFindings(file);
    if (problems.length) throw new Error(`${input} is not a valid findings file:\n  ${problems.join('\n  ')}`);
    files.push(file);
    const prefix = `evidence/${file.run.id}/`;
    // Entry names and the run id come from the bundle. Refuse one that would land outside the output folder.
    const evidenceRoot = path.resolve(outDir, 'evidence') + path.sep;
    const copies: Array<[string, Uint8Array]> = [];
    for (const [name, bytes] of Object.entries(entries)) {
      if (!name.startsWith('evidence/')) continue;
      const dest = path.resolve(outDir, prefix + name.slice('evidence/'.length));
      if (!dest.startsWith(evidenceRoot)) throw new Error(`${input} holds a file that would be written outside ${outDir}: ${name}`);
      copies.push([dest, bytes]);
    }
    for (const [dest, bytes] of copies) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
    }
    for (const f of file.findings) {
      if (findings.has(f.id)) {
        duplicates++;
        continue;
      }
      findings.set(f.id, { ...f, evidence: f.evidence.map((e) => e.replace(/^evidence\//, prefix)) });
    }
  }

  const first = files[0];
  const all = [...findings.values()];
  const absentEverywhere = (first.comparison.absent || []).filter((a) =>
    files.every((f) => (f.comparison.absent || []).some((b) => b.vendor === a.vendor && b.transport === a.transport && b.build === a.build)),
  );
  const groups = buildGroups(all, absentEverywhere);
  const seenCases = new Set<string>();
  const cases = files.flatMap((f) => f.cases).filter((c) => (seenCases.has(c.id) ? false : (seenCases.add(c.id), true)));
  const merged: FindingsFile & { mergedFrom: unknown[] } = {
    ...first,
    run: {
      id: `merged-${runId()}`,
      startedAt: files.map((f) => f.run.startedAt).sort()[0],
      finishedAt: files.map((f) => f.run.finishedAt).sort().pop() as string,
      tester: [...new Set(files.map((f) => f.run.tester).filter(Boolean))].join(', '),
      platform: 'merged',
    },
    comparison: {
      ...first.comparison,
      masks: {
        builtin: first.comparison.masks.builtin,
        configured: first.comparison.masks.configured,
        calibrated: dedupe(files.flatMap((f) => f.comparison.masks.calibrated)),
      },
      unstable: dedupe(files.flatMap((f) => f.comparison.unstable)),
      absent: absentEverywhere,
    },
    mergedFrom: files.map((f) => ({ run: f.run, builds: f.builds, device: f.device, findings: f.findings.length })),
    cases,
    summary: summarize(cases, all, groups),
    groups,
    findings: all,
  };
  writeJson(path.join(outDir, 'findings.json'), merged);
  fs.writeFileSync(path.join(outDir, 'report.html'), renderReport(merged));
  return { file: merged, outDir, duplicates };
}

function dedupe<T>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = JSON.stringify(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
