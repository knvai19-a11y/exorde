/**
 * Minimal dependency-free test harness (Node >= 14).
 *   const { suite, test, assert } = require('./harness.js');
 * Each test file calls suite(name, fn) and exports nothing; run-all.js
 * collects the results. A file can also be run on its own: `node tests/x.js`.
 */
'use strict';
require('../js/economics.js');
require('../js/sim.js');

const results = [];
let current = null;

class AssertionError extends Error {}

function fail(msg) { throw new AssertionError(msg); }

const assert = {
  ok(v, msg) { if (!v) fail(msg || 'expected truthy, got ' + v); },
  equal(a, b, msg) { if (a !== b) fail((msg ? msg + ': ' : '') + 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); },
  close(a, b, tol, msg) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tol) {
      fail((msg ? msg + ': ' : '') + 'expected ' + b + ' ± ' + tol + ', got ' + a + ' (|Δ| = ' + Math.abs(a - b) + ')');
    }
  },
  finite(v, msg) { if (!Number.isFinite(v)) fail((msg ? msg + ': ' : '') + 'not finite: ' + v); },
  lessEq(a, b, msg) { if (!(a <= b)) fail((msg ? msg + ': ' : '') + a + ' is not <= ' + b); },
  greater(a, b, msg) { if (!(a > b)) fail((msg ? msg + ': ' : '') + a + ' is not > ' + b); },
  deepEqual(a, b, msg) {
    const sa = JSON.stringify(a), sb = JSON.stringify(b);
    if (sa !== sb) fail((msg ? msg + ': ' : '') + 'objects differ');
  },
  throws(fn, msg) { let t = false; try { fn(); } catch (e) { t = true; } if (!t) fail(msg || 'expected an exception'); }
};

function suite(name, fn) {
  current = name;
  fn();
  current = null;
}

function test(name, fn) {
  const t0 = Date.now();
  const r = { suite: current, name, pass: false, error: null, ms: 0 };
  try { fn(); r.pass = true; } catch (e) { r.error = e instanceof AssertionError ? e.message : (e && e.stack) || String(e); }
  r.ms = Date.now() - t0;
  results.push(r);
  const tag = r.pass ? 'PASS' : 'FAIL';
  console.log('  ' + tag + '  ' + (current ? '[' + current + '] ' : '') + name + '  (' + r.ms + ' ms)' + (r.pass ? '' : '\n        ' + r.error));
}

function report() {
  const passed = results.filter(r => r.pass).length;
  const failed = results.length - passed;
  console.log('\n' + results.length + ' tests · ' + passed + ' passed · ' + failed + ' failed');
  return { total: results.length, passed, failed, results };
}

function freshCfg(mutate) {
  const cfg = JSON.parse(JSON.stringify(globalThis.EXORDE_CONFIG));
  if (mutate) mutate(cfg);
  return cfg;
}

/** Simulator with brain on/off, advanced to "steady state" (default 3600 s). */
function steadySim(opts) {
  opts = opts || {};
  const sim = new globalThis.ExordeSim.Simulator(freshCfg(opts.mutate));
  sim.setBrainEnabled(opts.brain !== undefined ? opts.brain : false);
  if (opts.setup) opts.setup(sim);
  sim.advance(opts.warmupSec !== undefined ? opts.warmupSec : 3600);
  return sim;
}

/** Every finite-number check on the dynamic state. */
function assertStateFinite(s) {
  const walk = (o, path) => {
    if (typeof o === 'number') { if (!Number.isFinite(o)) fail('non-finite state at ' + path + ': ' + o); return; }
    if (o && typeof o === 'object') for (const k of Object.keys(o)) walk(o[k], path + '.' + k);
  };
  walk(s, 'state');
}

module.exports = {
  suite, test, assert, report, results, freshCfg, steadySim, assertStateFinite,
  P: globalThis.ExordePhysics, M: globalThis.ExordeMetrics, B: globalThis.ExordeBrain, S: globalThis.ExordeSim,
  CONFIG: globalThis.EXORDE_CONFIG
};

if (require.main === module) console.log('harness loaded');
