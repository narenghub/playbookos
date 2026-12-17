'use strict';
// ── READ THE RAILWAY DEPLOY CONFIGURATION, WHEREVER IT IS DECLARED ───────────
//
// On 2026-12-09 the playbookos service moved from Config as Code (railway.json, deprecated by Railway)
// to Infrastructure as Code (.railway/railway.ts). The release checks assert properties of the deploy
// configuration: no privileged pre-deploy, a health check, a start command that only starts the server.
// They used to read railway.json directly, so removing it would have turned each assertion into
// "the file is missing" or, worse, a silent skip. This reads both and returns one shape.
//
// .railway/railway.ts is TypeScript evaluated by the Railway CLI, not by this repository (the `railway`
// package is NOT a project dependency: install it with `npm install --no-save railway` before running
// `railway config plan`). So it is read as text: comments stripped, then the service's string-literal
// fields extracted. A field written as an expression rather than a literal is reported as
// `unparsed`, which callers treat as a finding, never as absence.
//
// Returns { files: [...], errors: [...], preDeploy: [{ file, cmd }], healthcheckPath, startCommand,
//           unparsed: [...] }.

const fs = require('fs');
const path = require('path');

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// `key: "literal"` or `key: 'literal'` → the literal; `key: <anything else>` → { expr }.
function field(src, keyPattern) {
  const re = new RegExp(`["']?(?:${keyPattern})["']?\\s*:\\s*([^\\n]*)`, 'gi');
  const found = [];
  let m;
  while ((m = re.exec(src))) {
    const raw = m[1].trim().replace(/,\s*$/, '');
    const lit = /^(["'`])((?:\\.|(?!\1).)*)\1$/.exec(raw);
    found.push(lit ? { value: lit[2] } : { expr: raw });
  }
  return found;
}

function readRailwayConfig(root) {
  const out = { files: [], errors: [], preDeploy: [], healthcheckPath: null, startCommand: null, unparsed: [] };

  const json = path.join(root, 'railway.json');
  if (fs.existsSync(json)) {
    out.files.push('railway.json');
    try {
      const deploy = JSON.parse(fs.readFileSync(json, 'utf8')).deploy || {};
      const pre = deploy.preDeployCommand;
      for (const c of pre == null ? [] : (Array.isArray(pre) ? pre : [pre])) out.preDeploy.push({ file: 'railway.json', cmd: String(c) });
      if (deploy.healthcheckPath) out.healthcheckPath = String(deploy.healthcheckPath);
      if (deploy.startCommand) out.startCommand = String(deploy.startCommand);
    } catch (e) { out.errors.push(`railway.json does not parse: ${e.message}`); }
  }

  const ts = path.join(root, '.railway', 'railway.ts');
  if (fs.existsSync(ts)) {
    out.files.push('.railway/railway.ts');
    const src = stripComments(fs.readFileSync(ts, 'utf8'));
    // Any key whose NAME says pre-deploy: the DSL's exact spelling is not documented, so the match is
    // on the name, and an expression is kept as text so the DDL test still sees it.
    for (const f of field(src, 'pre[-_]?deploy\\w*')) out.preDeploy.push({ file: '.railway/railway.ts', cmd: f.value !== undefined ? f.value : f.expr });
    const hc = field(src, 'healthcheck(?:Path)?');
    if (hc.length) {
      if (hc[0].value !== undefined) out.healthcheckPath = out.healthcheckPath || hc[0].value;
      else out.unparsed.push(`healthcheck: ${hc[0].expr}`);
    }
    const st = field(src, 'start(?:Command)?');
    if (st.length) {
      if (st[0].value !== undefined) out.startCommand = out.startCommand || st[0].value;
      else out.unparsed.push(`start: ${st[0].expr}`);
    }
  }
  return out;
}

module.exports = { readRailwayConfig };
