#!/usr/bin/env node
// Writes docs/tenancy/table-ownership.json from a static scan of src. Read-only with respect to any
// database. Run with --write to (re)generate; without it, prints the counts and exits 0.
'use strict';
const fs = require('fs');
const path = require('path');
const { scanTables, scopeClass } = require('../src/lib/auth/table-scan');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'tenancy', 'table-ownership.json');

const MEANING = {
  tenant: 'carries tenant_id (present but unread today)',
  company: 'scoped to an operating company (company_id / organization_id) INSIDE the single One workspace; not an Auth0 organisation',
  product: 'scoped to a product line only',
  user: 'owned by a user only',
  unscoped: 'no scoping column: global to the workspace',
};

const tables = scanTables(ROOT);
const out = {
  generatedFrom: 'static scan of src (scripts/tenancy-classify.js)',
  model: 'SINGLE ORGANISATION. Every row of every table belongs to the one Auth0 organisation pinned by ONE_AUTH0_ORG_ID. This file does not claim multi-tenancy: before a second organisation could share this database, every "unscoped", "user" and "product" table would need an owner column and scoped queries.',
  classes: MEANING,
  tables: Object.fromEntries(Object.keys(tables).sort().map((t) => [t, { class: scopeClass(tables[t].cols), pinnedOrg: 'single', definedIn: tables[t].files }])),
};
const counts = {};
for (const v of Object.values(out.tables)) counts[v.class] = (counts[v.class] || 0) + 1;
out.counts = counts;

if (process.argv.includes('--write')) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
}
console.log(JSON.stringify({ tables: Object.keys(out.tables).length, counts }));
