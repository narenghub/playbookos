// ── A FORMATTER THAT DOES NOT DECIDE ────────────────────────────────────────
//
// `report.property_screening` renders EstateNex's acquisition screening worklist: which properties
// sit at which stage, and what evidence each one needs to advance.
//
// ── IT DOES NOT CLASSIFY, AND THAT IS THE WHOLE DESIGN ─────────────────────
//
// The founder's decision of 2026-12-19, Option 2: *"worker assembles the evidence, server
// classifies using the existing authoritative investment engine. Do not duplicate investment
// policies."*
//
// So `stage`, `outcome`, `reason` and `evidence_to_advance` all arrive IN the payload. The server
// produced them by calling `readiness.dossier()`, which runs `classification.classify()` — the one
// authoritative engine, holding the ceilings from policy.js. This file contains no ceiling, no
// price comparison and no stage rule, and it must stay that way: a second copy of an investment
// policy that drifts from the first would decide which distressed properties get pursued, and the
// divergence would show up as a confident report rather than as an error.
//
// What the worker adds is the rendering and the reconciliation, off the server's critical path.
//
// The same reasons as every other handler here: no database handle reaches the worker, the run is a
// pure function of its payload, and `reexecutable: true` stays honest because the same payload
// yields a byte-identical report that a test can assert without any hardware.

'use strict';

/** Refused, not truncated. A worklist over the cap is a wrong worklist, not a long one. */
const MAX_PAYLOAD_BYTES = 256 * 1024;

/**
 * The closed set of stages, in screening order. Mirrors `classification.STAGES`, which is the
 * authority — this is the vocabulary the report renders, not a second definition of it. An unknown
 * stage REFUSES the task rather than being bucketed, because a stage this file has never heard of
 * is one the engine has started producing and nobody has decided how to show.
 */
const STAGES = Object.freeze([
  'discovered', 'screened', 'verified', 'inspection_ready', 'acquisition_approved',
  'rejected_or_deferred',
]);

/** Outcomes that `rejected_or_deferred` carries. Any other value refuses. */
const OUTCOMES = Object.freeze(['rejected', 'deferred']);

class Aborted extends Error {
  constructor() { super('aborted'); this.name = 'Aborted'; this.aborted = true; }
}

const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * @param {object} payload `{ asOf, properties: [{property_id, stage, outcome?, reason?,
 *                            evidence_to_advance?, address?, ceiling_cents?, asking_price_cents?}] }`
 * @param {AbortSignal} signal
 */
async function run(payload, signal) {
  if (!payload || typeof payload !== 'object') throw new Error('payload must be an object');
  if (!isDay(payload.asOf)) {
    throw new Error(`payload.asOf must be YYYY-MM-DD, got '${payload.asOf}'`);
  }
  if (!Array.isArray(payload.properties)) throw new Error('payload.properties must be an array');

  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new Error(`payload is ${bytes} bytes; the ceiling is ${MAX_PAYLOAD_BYTES}`);
  }

  const buckets = new Map(STAGES.map((s) => [s, { stage: s, count: 0, byOutcome: {}, blocked_on: {} }]));

  for (let i = 0; i < payload.properties.length; i += 1) {
    // Checked between units of work: a handler that accepts a signal and never reads it cannot be
    // cancelled, and a cancellation that does nothing is worse than none, because it is believed.
    if (signal && signal.aborted) throw new Aborted();

    const p = payload.properties[i];
    if (!p || typeof p !== 'object') throw new Error(`properties[${i}] is not an object`);
    if (!p.property_id) throw new Error(`properties[${i}] has no property_id`);

    const b = buckets.get(p.stage);
    if (!b) throw new Error(`properties[${i}] has stage '${p.stage}', which is not a known stage`);

    if (p.outcome !== undefined && p.outcome !== null) {
      if (!OUTCOMES.includes(p.outcome)) {
        throw new Error(`properties[${i}] has outcome '${p.outcome}', which is not rejected or deferred`);
      }
      b.byOutcome[p.outcome] = (b.byOutcome[p.outcome] || 0) + 1;
    }

    // What the worklist is FOR: the evidence that would move each property forward, counted so the
    // team can see which single missing thing unblocks the most properties.
    const needs = Array.isArray(p.evidence_to_advance) ? p.evidence_to_advance : [];
    for (const n of needs) {
      const key = String(n).slice(0, 300);
      b.blocked_on[key] = (b.blocked_on[key] || 0) + 1;
    }

    b.count += 1;
  }

  const sections = STAGES.map((s) => buckets.get(s)).filter((b) => b.count > 0);
  const propertyCount = payload.properties.length;

  return {
    as_of: payload.asOf,
    propertyCount,
    sections,
    totals: {
      count: sections.reduce((n, s) => n + s.count, 0),
      // Stated separately because it is the number a person acts on: how many are moving versus how
      // many have stopped.
      advancing: sections.filter((s) => s.stage !== 'rejected_or_deferred')
        .reduce((n, s) => n + s.count, 0),
      stopped: (buckets.get('rejected_or_deferred') || { count: 0 }).count,
    },
    // Said plainly in the report itself, so nobody reading it concludes the worker judged anything.
    classified_by: 'server (estatenex classification engine)',
  };
}

/**
 * The arithmetic, checked here and again on the server. A handler validating its own output is the
 * author marking their own work; this exists so a malformed report is refused at both ends.
 */
function validateOutput(out) {
  const problems = [];
  if (!out || typeof out !== 'object') return ['output must be an object'];
  if (!isDay(out.as_of)) problems.push('`as_of` must be YYYY-MM-DD');
  if (!Array.isArray(out.sections)) return problems.concat('`sections` must be an array');

  let summed = 0;
  for (const s of out.sections) {
    if (!s || !STAGES.includes(s.stage)) {
      problems.push(`section '${s && s.stage}' is not a known stage`);
      continue;
    }
    if (!Number.isInteger(s.count) || s.count < 1) {
      problems.push(`section ${s.stage}: count must be a positive integer`);
      continue;
    }
    const outcomeSum = Object.values(s.byOutcome || {}).reduce((n, v) => n + (Number(v) || 0), 0);
    // Outcomes are only carried by rejected_or_deferred, so elsewhere they must be absent — and
    // nowhere may they exceed the section's own count.
    if (outcomeSum > s.count) {
      problems.push(`section ${s.stage}: outcomes sum to ${outcomeSum}, above its count of ${s.count}`);
    }
    if (s.stage !== 'rejected_or_deferred' && outcomeSum > 0) {
      problems.push(`section ${s.stage}: carries outcomes, which only rejected_or_deferred has`);
    }
    summed += s.count;
  }

  // THE RECONCILIATION, as in report-daily-operations: a worklist whose parts do not add up to its
  // whole is the failure that looks entirely normal once rendered.
  if (Number.isInteger(out.propertyCount) && summed !== out.propertyCount) {
    problems.push(`sections sum to ${summed} but propertyCount is ${out.propertyCount}`);
  }
  if (!out.totals || typeof out.totals !== 'object') {
    problems.push('`totals` must be an object');
  } else {
    if (Number.isInteger(out.totals.count) && out.totals.count !== summed) {
      problems.push(`totals.count is ${out.totals.count} but sections sum to ${summed}`);
    }
    const adv = Number(out.totals.advancing) || 0;
    const stop = Number(out.totals.stopped) || 0;
    if (Number.isInteger(out.totals.count) && adv + stop !== out.totals.count) {
      problems.push(`advancing ${adv} + stopped ${stop} does not equal ${out.totals.count}`);
    }
  }
  return problems;
}

module.exports = { run, validateOutput, MAX_PAYLOAD_BYTES, STAGES, OUTCOMES, Aborted };
