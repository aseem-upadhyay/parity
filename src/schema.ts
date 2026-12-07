import Ajv from 'ajv';
import * as fs from 'fs';
import * as path from 'path';

export const SCHEMA_PATH = path.join(__dirname, '..', 'schema', 'findings.schema.json');

/** Check a findings file against the published schema. Returns a list of problems, empty when valid. */
export function validateFindings(file: unknown): string[] {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  // Round-trip first so the check sees exactly what will be written to disk.
  const ok = validate(JSON.parse(JSON.stringify(file)));
  if (ok) return [];
  return (validate.errors || []).slice(0, 20).map((e) => `${e.instancePath || '/'} ${e.message}`);
}
