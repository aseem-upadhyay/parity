import { Finding, FindingsFile } from './findings';

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const json = (v: unknown) => esc(JSON.stringify(v, null, 2));

const TYPE_LABEL: Record<string, string> = {
  missing_event: 'Missing event',
  extra_event: 'Extra event',
  count_mismatch: 'Count differs',
  attribute_mismatch: 'Attributes differ',
  step_mismatch: 'Fired on a different step',
};

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#16181d;--muted:#5f6876;--line:#dfe3e8;--high:#c62828;--medium:#b26a00;--low:#4b5563;--code:#f0f2f5;--accent:#1f5fbf}
@media (prefers-color-scheme:dark){:root{--bg:#101216;--card:#181b21;--ink:#eceef2;--muted:#9aa3af;--line:#2a2f38;--high:#ff7b72;--medium:#f2b65a;--low:#9aa3af;--code:#0d0f13;--accent:#7fb0ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 16px 64px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:36px 0 12px}
.sub{color:var(--muted);margin:0 0 20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.tile b{display:block;font-size:24px;font-variant-numeric:tabular-nums}
.tile span{color:var(--muted);font-size:13px}
.scroll{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap}
tr:last-child td{border-bottom:0}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
code,pre{font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
code{background:var(--code);padding:1px 5px;border-radius:4px;word-break:break-all}
pre{background:var(--code);padding:10px 12px;border-radius:8px;overflow:auto;max-height:340px;margin:6px 0 0}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:8px 0}
summary{cursor:pointer;padding:10px 14px;list-style:none;display:flex;gap:10px;align-items:baseline}
summary::-webkit-details-marker{display:none}
.body{padding:0 14px 14px}
.pill{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap}
.high{color:var(--high)}.medium{color:var(--medium)}.low{color:var(--low)}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}
.muted{color:var(--muted)}.ok{color:#2f9e6b}.bad{color:var(--high)}
h3{font-size:14px;margin:22px 0 6px}
`;

function findingHtml(f: Finding): string {
  const diffs = f.diffs.length
    ? `<div class="scroll" style="margin-top:8px"><table><tr><th>Attribute</th><th>Problem</th><th>Reference</th><th>Candidate</th></tr>${f.diffs
        .map(
          (d) =>
            `<tr><td><code>${esc(d.path)}</code></td><td>${esc(d.kind.replace(/_/g, ' '))}</td><td><code>${esc(JSON.stringify(d.expected) ?? '—')}</code></td><td><code>${esc(JSON.stringify(d.actual) ?? '—')}</code></td></tr>`,
        )
        .join('')}</table></div>`
    : '';
  const shots = f.evidence.filter((e) => /\.(jpg|png)$/.test(e));
  return `<details id="${esc(f.id)}"><summary><span class="pill ${f.severity}">${esc(TYPE_LABEL[f.type] || f.type)}</span><span>${esc(f.summary)}</span></summary>
<div class="body">
<p class="muted">Step ${f.case.step}: ${esc(f.case.action)} · <code>${esc(f.id)}</code>${f.origin ? ` · fired from <code>${esc(f.origin)}</code>` : ''}</p>
${diffs}
<div class="cols"><div><h3>Reference sent</h3><pre>${f.expected ? json(f.expected) : 'nothing'}</pre></div><div><h3>Candidate sent</h3><pre>${f.actual ? json(f.actual) : 'nothing'}</pre></div></div>
${shots.length ? `<p class="muted">Screenshots: ${shots.map((s) => `<a href="${esc(s)}">${esc(s.split('/').pop())}</a>`).join(' · ')}</p>` : ''}
<p class="muted">Confirm a fix with <code>${esc(f.verify)}</code></p>
</div></details>`;
}

/** A readable page generated from the findings file. The JSON stays the source of truth. */
export function renderReport(file: FindingsFile): string {
  const s = file.summary;
  const byCase = new Map<string, Finding[]>();
  for (const f of file.findings) byCase.set(f.case.id, [...(byCase.get(f.case.id) || []), f]);
  const rank = { high: 0, medium: 1, low: 2 } as Record<string, number>;

  const tiles = [
    [s.findings.total, 'findings'],
    [s.groups, 'root causes'],
    [s.findings.byType.missing_event || 0, 'missing events'],
    [s.findings.byType.attribute_mismatch || 0, 'attribute mismatches'],
    [`${s.cases.compared}/${s.cases.total}`, 'cases compared'],
    [s.cases.replayFailed, 'cases that failed to replay'],
  ]
    .map(([n, label]) => `<div class="tile"><b>${esc(n)}</b><span>${esc(label)}</span></div>`)
    .join('');

  const groups = file.groups
    .map(
      (g) =>
        `<tr><td>${esc(g.summary)}${g.events.length > 1 ? `<br><span class="muted">${g.events.map(esc).join(', ')}</span>` : ''}</td><td>${esc(g.vendor)}</td><td class="n">${g.occurrences}</td><td class="n">${g.cases.length}</td></tr>`,
    )
    .join('');

  const cases = file.cases
    .map((c) => {
      const status =
        c.status === 'compared'
          ? `<span class="ok">compared</span>`
          : `<span class="bad">failed to replay on the ${c.status.endsWith('reference') ? 'reference' : 'candidate'} build at step ${c.failedStep}: ${esc(c.error)}</span>`;
      const fid = !c.fidelity.checked ? 'no recording' : c.fidelity.ok ? 'matches recording' : `<span class="bad">differs from recording</span>`;
      return `<tr><td>${esc(c.name)}<br><code>${esc(c.id)}</code></td><td>${status}</td><td>${fid}</td><td class="n">${c.events.reference} / ${c.events.candidate}</td><td class="n">${c.findings}</td></tr>`;
    })
    .join('');

  const perCase = file.cases
    .filter((c) => byCase.has(c.id))
    .map((c) => {
      const list = byCase.get(c.id)!.sort((a, b) => rank[a.severity] - rank[b.severity] || a.case.step - b.case.step);
      return `<h3>${esc(c.name)} <span class="muted">(${list.length})</span></h3>${list.map(findingHtml).join('')}`;
    })
    .join('');

  const notes = (file.comparison.absent || [])
    .filter((a) => a.note)
    .map((a) => `<li>${esc(a.note)}</li>`)
    .join('');
  const masks = file.comparison.masks;
  const unstable = file.comparison.unstable.map((u) => `<li><code>${esc(u.event)}</code> in <code>${esc(u.case)}</code></li>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parity report ${esc(file.run.id)}</title><style>${CSS}</style></head><body><main>
<h1>Event parity report</h1>
<p class="sub">Run ${esc(file.run.id)}${file.run.tester ? ` by ${esc(file.run.tester)}` : ''} · ${esc(file.device)} · reference <code>${esc(file.builds.reference.baseUrl)}</code>${file.builds.reference.commit ? ` @ ${esc(file.builds.reference.commit)}` : ''} vs candidate <code>${esc(file.builds.candidate.baseUrl)}</code>${file.builds.candidate.commit ? ` @ ${esc(file.builds.candidate.commit)}` : ''}</p>
${file.comparison.candidateExtras === 'ignored' ? '<p class="sub">This report checks that everything the reference build sends is also sent by the candidate build, with the same values. Attributes and events that only the candidate sends are not listed.</p>' : ''}
<div class="tiles">${tiles}</div>
${notes ? `<h2>Check first</h2><ul>${notes}</ul>` : ''}
<h2>Root causes</h2>
${groups ? `<div class="scroll"><table><tr><th>What differs</th><th>Vendor</th><th>Occurrences</th><th>Cases</th></tr>${groups}</table></div>` : '<p class="muted">No differences found in the cases that were compared.</p>'}
<h2>Cases</h2>
<div class="scroll"><table><tr><th>Case</th><th>Status</th><th>Replay check</th><th>Events ref / cand</th><th>Findings</th></tr>${cases}</table></div>
<h2>Findings by case</h2>
${perCase || '<p class="muted">None.</p>'}
<h2>What was not compared</h2>
<p class="muted">${masks.builtin.length + masks.configured.length + masks.calibrated.length} attributes are masked because they change on every run (${masks.calibrated.length} found by running the reference build twice). The full list is in <code>findings.json</code> under <code>comparison.masks</code>.</p>
${file.comparison.notCompared.length ? `<ul>${file.comparison.notCompared.map((n) => `<li><b>${esc(n.vendor)}</b>: ${esc(n.reason)}</li>`).join('')}</ul>` : ''}
${file.comparison.ignoredEvents.length ? `<p class="muted">Ignored events: ${file.comparison.ignoredEvents.map((i) => `<code>${esc(i)}</code>`).join(' ')}</p>` : ''}
${unstable ? `<p class="muted">Events whose count changed between two reference runs, left out for that case:</p><ul>${unstable}</ul>` : ''}
</main></body></html>`;
}
