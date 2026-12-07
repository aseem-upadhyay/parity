import { unzipSync, zipSync } from 'fflate';
import * as fs from 'fs';
import * as path from 'path';

function walk(dir: string, base = dir, out: Record<string, Uint8Array> = {}): Record<string, Uint8Array> {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, base, out);
    else out[path.relative(base, p).split(path.sep).join('/')] = fs.readFileSync(p);
  }
  return out;
}

/** Zip a run folder (findings.json, report.html, evidence/) into one file a tester can send. */
export function bundleRun(runDir: string): string {
  if (!fs.existsSync(path.join(runDir, 'findings.json'))) throw new Error(`${runDir} has no findings.json.`);
  const zip = path.join(path.dirname(runDir), `parity-${path.basename(runDir)}.zip`);
  fs.writeFileSync(zip, zipSync(walk(runDir), { level: 6 }));
  return zip;
}

/** Read a bundle, a run folder or a bare findings.json into a map of file name to bytes. */
export function readBundle(input: string): Record<string, Uint8Array> {
  const stat = fs.statSync(input);
  if (stat.isDirectory()) return walk(input);
  if (input.toLowerCase().endsWith('.zip')) return unzipSync(fs.readFileSync(input));
  return { 'findings.json': fs.readFileSync(input) };
}
