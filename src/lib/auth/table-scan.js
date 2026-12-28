// Static scan of every table One creates, and the scoping columns each carries. Used by the tenancy
// classification test and by scripts/tenancy-classify.js. Reads source text only; touches no database.
'use strict';
const fs = require('fs');
const path = require('path');

const SCOPE = ['tenant_id', 'company_id', 'org_id', 'organization_id', 'organisation_id', 'account_id', 'workspace_id'];
const USER = ['user_id', 'owner_id', 'created_by', 'assigned_to', 'actor_user_id'];

function splitTop(body) {
  const parts = []; let depth = 0; let cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js') && !e.name.includes('.test.')) out.push(p);
  }
  return out;
}

/** Returns { [table]: { cols: string[], files: string[] } } for every CREATE TABLE / ADD COLUMN in src. */
function scanTables(root) {
  const tables = {};
  const add = (t, cols, f) => {
    const k = t.toLowerCase();
    tables[k] = tables[k] || { cols: new Set(), files: new Set() };
    cols.forEach((c) => tables[k].cols.add(c));
    tables[k].files.add(f);
  };
  for (const p of walk(path.join(root, 'src'))) {
    const rel = path.relative(root, p);
    const s = fs.readFileSync(p, 'utf8');
    const create = /CREATE TABLE(?: IF NOT EXISTS)?\s+"?([a-zA-Z_]\w*)"?\s*\(/gi;
    let m;
    while ((m = create.exec(s))) {
      let i = m.index + m[0].length; let depth = 1; let j = i;
      while (j < s.length && depth) { depth += (s[j] === '(') - (s[j] === ')'); j++; }
      const cols = [];
      for (let c of splitTop(s.slice(i, j - 1))) {
        c = c.trim();
        if (!c || /^(primary|unique|foreign|constraint|check|exclude)\b/i.test(c)) continue;
        cols.push(c.split(/\s+/)[0].replace(/"/g, '').toLowerCase());
      }
      add(m[1], cols, rel);
    }
    const alter = /ALTER TABLE(?: IF EXISTS)?\s+"?([a-zA-Z_]\w*)"?\s+ADD COLUMN(?: IF NOT EXISTS)?\s+"?([a-zA-Z_]\w*)/gi;
    while ((m = alter.exec(s))) add(m[1], [m[2].toLowerCase()], rel);
  }
  const out = {};
  for (const [t, v] of Object.entries(tables)) out[t] = { cols: [...v.cols].sort(), files: [...v.files].sort() };
  return out;
}

/** The scoping class a table's columns imply. The classification file must agree with this. */
function scopeClass(cols) {
  const c = new Set(cols);
  if (c.has('tenant_id')) return 'tenant';
  if (SCOPE.some((x) => c.has(x))) return 'company';
  if (c.has('product')) return 'product';
  if (USER.some((x) => c.has(x))) return 'user';
  return 'unscoped';
}

module.exports = { scanTables, scopeClass, SCOPE, USER };
