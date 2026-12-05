'use strict';
/** Shared replay scenario and tolerance-aware deep comparison. */
const { CONFIG } = require('./harness.js');

/**
 * Walk two structures in parallel; numbers are compared by absolute
 * difference against `tol`, everything else exactly.
 */
function compare(a, b, tol, path, acc) {
  tol = tol === undefined ? CONFIG.simulation.determinismToleranceAbs : tol;
  acc = acc || { maxAbs: 0, mismatches: [] };
  path = path || '$';
  if (typeof a === 'number' && typeof b === 'number') {
    const d = (Number.isNaN(a) && Number.isNaN(b)) ? 0 : Math.abs(a - b);
    if (d > acc.maxAbs) acc.maxAbs = d;
    if (!(d <= tol)) acc.mismatches.push(path + ': ' + a + ' vs ' + b);
    return acc;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) acc.mismatches.push(path + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b));
    return acc;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) acc.mismatches.push(path + ': key count ' + ka.length + ' vs ' + kb.length);
  for (const k of ka) compare(a[k], b[k], tol, path + '.' + k, acc);
  return acc;
}

/** Control/event script exercising brain, failures, spikes and manual edits. */
const SCRIPT = [
  [0, s => s.setIntervalSec(60)],
  [600, s => s.injectSpike(20)],
  [1200, s => s.failCrac('A', 0)],
  [1500, s => s.control('hall.B.utilPct', 80)],
  [1800, s => s.forceRack('A', 3, true)],
  [2400, s => s.control('plant.economizerMode', 'FORCE')],
  [3000, s => s.failChiller(0)],
  [3300, s => s.restoreChiller(0)],
  [3600, s => s.control('hall.A.skew', 0.8)],
  [4200, s => s.restoreCrac('A', 0)],
  [4800, s => s.control('season', 'winter')],
  [5400, s => s.control('plant.chwFlowPct', 70)]
];
const END = 7200;

function runScript(sim) {
  let i = 0;
  while (sim.state.t < END) {
    while (i < SCRIPT.length && SCRIPT[i][0] <= sim.state.t) { SCRIPT[i][1](sim); i++; }
    sim.tick();
  }
  return sim.snapshot();
}

module.exports = { compare, runScript, SCRIPT, END };
