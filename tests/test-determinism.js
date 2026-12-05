'use strict';
const { suite, test, assert, freshCfg, S } = require('./harness.js');
const { compare, runScript } = require('./scenario.js');

suite('determinism', () => {
  test('identical script replayed after reset gives identical state, metrics, decisions, history', () => {
    const sim = new S.Simulator(freshCfg());
    const a = runScript(sim);
    sim.reset();
    sim.setIntervalSec(5);
    const b = runScript(sim);
    const r = compare(a, b);
    assert.equal(r.mismatches.length, 0, r.mismatches.slice(0, 5).join('\n        '));
    assert.equal(r.maxAbs, 0, 'bit-identical');
    assert.ok(a.brain.log.length > 10, 'script exercised the brain (' + a.brain.log.length + ' log entries)');
    assert.equal(Object.keys(a.metrics).length, 20);
    assert.ok(a.history.length > 100);
  });

  test('two independent simulator instances agree bit-for-bit', () => {
    const a = runScript(new S.Simulator(freshCfg()));
    const b = runScript(new S.Simulator(freshCfg()));
    const r = compare(a, b);
    assert.equal(r.mismatches.length, 0, r.mismatches.slice(0, 5).join('\n        '));
  });

  test('reset restores exactly the initial state (no leakage between runs)', () => {
    const fresh = new S.Simulator(freshCfg()).snapshot();
    const sim = new S.Simulator(freshCfg());
    runScript(sim);
    sim.reset();
    const r = compare(fresh, sim.snapshot());
    assert.equal(r.mismatches.length, 0, r.mismatches.slice(0, 5).join('\n        '));
  });

  test('the brain forward-prediction does not mutate the live state', () => {
    const sim = new S.Simulator(freshCfg());
    sim.advance(1200);
    const before = JSON.stringify(sim.state);
    sim.predict('L2:A', 60);
    sim.predict('L4', 10);
    assert.equal(JSON.stringify(sim.state), before);
  });
});

if (require.main === module) require('./harness.js').report();
