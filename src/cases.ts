import * as fs from 'fs';
import * as path from 'path';
import { StorageState } from './browser';
import { CaseFile, Config, Recording } from './types';
import { readJson, slugify, writeJson } from './util';

export function casePath(cfg: Config, id: string): string {
  return path.join(cfg.casesDir, `${id}.json`);
}
export function recordingPath(cfg: Config, id: string): string {
  return path.join(cfg.casesDir, `${id}.recording.json`);
}
export function statePath(cfg: Config, id: string): string {
  return path.join(cfg.casesDir, `${id}.state.json`);
}

export function listCaseIds(cfg: Config): string[] {
  if (!fs.existsSync(cfg.casesDir)) return [];
  return fs
    .readdirSync(cfg.casesDir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.recording.json') && !f.endsWith('.state.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

export function loadCase(cfg: Config, id: string): CaseFile {
  const p = casePath(cfg, id);
  if (!fs.existsSync(p)) throw new Error(`No test case "${id}" in ${cfg.casesDir}.`);
  return readJson<CaseFile>(p);
}

export function saveCase(cfg: Config, c: CaseFile): void {
  writeJson(casePath(cfg, c.id), c);
}

export function loadRecording(cfg: Config, id: string): Recording | undefined {
  const p = recordingPath(cfg, id);
  return fs.existsSync(p) ? readJson<Recording>(p) : undefined;
}

export function saveRecording(cfg: Config, r: Recording): void {
  writeJson(recordingPath(cfg, r.caseId), r);
}

export function loadState(cfg: Config, id: string): StorageState | undefined {
  const p = statePath(cfg, id);
  return fs.existsSync(p) ? readJson<StorageState>(p) : undefined;
}

export function saveState(cfg: Config, id: string, state: StorageState): void {
  writeJson(statePath(cfg, id), state);
}

export function newCaseId(cfg: Config, name: string): string {
  const base = slugify(name);
  let id = base;
  for (let i = 2; fs.existsSync(casePath(cfg, id)); i++) id = `${base}-${i}`;
  return id;
}

/** Which cases to work on: one named with --case, or all of them. */
export function selectCases(cfg: Config, only?: string): CaseFile[] {
  const ids = only ? only.split(',').map((s) => s.trim()).filter(Boolean) : listCaseIds(cfg);
  if (!ids.length) throw new Error(`No test cases in ${cfg.casesDir}. Record one with "npx parity record".`);
  return ids.map((id) => loadCase(cfg, id));
}
