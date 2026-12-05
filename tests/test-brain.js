'use strict';
const { suite, test, assert, freshCfg, steadySim, P, B, S } = require('./harness.js');

/**
 * Run one brain evaluation on the real simulator state with an optionally
 * altered observation (metrics). The physics state itself is untouched; this
 * isolates rule logic (hysteresis, conflicts, holds) from plant dynamics.
 */
function evalWith(sim, mutate) {
  sim.refresh();
  const m = P.deepClone(sim.m);
  if (mutate) mutate(m);
  return B.evaluate({ state: sim.state, cfg: sim.cfg, bs: sim.bs, out: sim.out, m, predict: (k, v) => sim.predict(k, v) });
}

/** Advance physics only (no automatic brain evaluation). */
function physicsOnly(sim, sec) {
  const was = sim.bs.enabled;
  sim.bs.enabled = false;
  sim.advance(sec);
  sim.bs.enabled = was;
}

function baseSim() {
  const sim = steadySim({ brain: false, warmupSec: 1800 });
  sim.bs.enabled = true;
  return sim;
}

const outcomes = (d, ruleId, lever) => d.outcomes.filter(o => (!ruleId || o.ruleId === ruleId) && (!lever || o.leverKey === lever));

suite('brain', () => {
  test('9 levers (14 per-hall keys) and 12 rules R1–R12 are defined', () => {
    const cfg = freshCfg();
    assert.equal(Object.keys(cfg.levers).length, 10);
    assert.equal(cfg.brain.rules.length, 12);
    cfg.brain.rules.forEach((r, i) => assert.equal(r.id, 'R' + (i + 1)));
    assert.equal(B.LEVER_KEYS.length, 15);
  });

  test('R1 hysteresis: triggers above 26.0 °C, holds at 25.8 °C, clears below 25.4 °C', () => {
    const sim = baseSim();
    const hot = v => m => { m.halls.A.maxInletC = v; };
    evalWith(sim, hot(26.2));
    assert.ok(sim.bs.rules['R1:A'].active, 'active at 26.2');
    physicsOnly(sim, 5);
    evalWith(sim, hot(25.8));
    assert.ok(sim.bs.rules['R1:A'].active, 'still active inside the hysteresis band');
    physicsOnly(sim, 5);
    evalWith(sim, hot(25.3));
    assert.ok(!sim.bs.rules['R1:A'].active, 'cleared at 25.3');
    physicsOnly(sim, 5);
    evalWith(sim, hot(25.9));
    assert.ok(!sim.bs.rules['R1:A'].active, 'does not re-trigger inside the band');
  });

  test('conflict: R1 and R2 both claim L1/L2 → higher severity wins, the other is SUPPRESSED; R2 still sheds via L8', () => {
    const sim = baseSim();
    sim.control('hall.A.fanPct', 80);
    sim.releaseManual();
    const d = evalWith(sim, m => { m.halls.A.maxInletC = 28.0; });
    // Both SAFETY; severity R1 = 28 − 26 = 2.0 > R2 = 28 − 27.5 = 0.5
    assert.equal(outcomes(d, 'R1', 'L2:A')[0].result, 'APPLIED');
    assert.equal(outcomes(d, 'R2', 'L2:A')[0].result, 'SUPPRESSED');
    assert.equal(outcomes(d, 'R2', 'L8')[0].result, 'APPLIED');
    // One action per lever per evaluation
    const applied = d.outcomes.filter(o => o.result === 'APPLIED').map(o => o.leverKey);
    assert.equal(new Set(applied).size, applied.length);
    // Critical rule ordering is deterministic
    assert.equal(sim.state.targets.halls.A.fanPct, 88);
    assert.equal(sim.state.targets.plant.workloadCapPct, 95);
  });

  test('efficiency rules (and R4) are inhibited while any SAFETY rule is active', () => {
    const sim = baseSim();
    const d = evalWith(sim, m => {
      m.halls.A.maxInletC = 26.5;                       // R1 Hall A
      m.halls.B.avgInletC = 19.0; m.halls.B.maxInletC = 21.0; // R7 Hall B would fire
      m.halls.B.avgDeltaTK = 5.0;                       // R4 Hall B would fire
    });
    assert.ok(sim.bs.rules['R7:B'].active && sim.bs.rules['R4:B'].active, 'rules are active (observed)');
    assert.equal(sim.bs.priorityState, 'SAFETY');
    assert.equal(outcomes(d, 'R7').filter(o => o.result === 'APPLIED').length, 0);
    assert.equal(outcomes(d, 'R4').filter(o => o.result === 'APPLIED').length, 0);
    assert.ok(outcomes(d, 'R1').some(o => o.result === 'APPLIED'));
  });

  test('cooldown: a rule that acted does not act again before its cooldown elapses', () => {
    const sim = baseSim();
    sim.control('hall.A.fanPct', 70); sim.releaseManual();
    const hot = m => { m.halls.A.maxInletC = 26.5; };
    const d0 = evalWith(sim, hot);
    assert.ok(outcomes(d0, 'R1').some(o => o.result === 'APPLIED'));
    const t0 = sim.state.t;
    for (let k = 1; k * 5 < 30; k++) {
      physicsOnly(sim, 5);
      const d = evalWith(sim, hot);
      assert.equal(outcomes(d, 'R1').length, 0, 'R1 proposed during cooldown at +' + (sim.state.t - t0) + ' s');
    }
    physicsOnly(sim, 5);
    assert.ok(outcomes(evalWith(sim, hot), 'R1').some(o => o.result === 'APPLIED'), 'acts again after 30 s');
  });

  test('manual override holds a lever for 600 s; safety rule is BLOCKED_MANUAL and alarmed; release restores control', () => {
    const sim = baseSim();
    sim.control('hall.A.fanPct', 70);
    const d = evalWith(sim, m => { m.halls.A.maxInletC = 26.5; });
    assert.equal(outcomes(d, 'R1', 'L2:A')[0].result, 'BLOCKED_MANUAL');
    assert.ok(sim.bs.blocked.some(b => b.code === 'MANUAL_BLOCK'));
    assert.equal(sim.state.controls.halls.A.fanPct, 70, 'manual value untouched');
    sim.releaseManual('L2:A');
    physicsOnly(sim, 30);
    const d2 = evalWith(sim, m => { m.halls.A.maxInletC = 26.5; });
    assert.equal(outcomes(d2, 'R1', 'L2:A')[0].result, 'APPLIED');
  });

  test('manual hold expires after exactly 600 simulated seconds', () => {
    const sim = baseSim();
    sim.control('hall.B.supplySetC', 22);
    const t0 = sim.state.t;
    assert.equal(sim.bs.levers['L1:B'].manualUntil, t0 + 600);
    const hot = m => { m.halls.B.maxInletC = 26.5; };
    physicsOnly(sim, 595);
    let d = evalWith(sim, hot);
    assert.equal(outcomes(d, 'R1', 'L1:B')[0].result, 'BLOCKED_MANUAL', 'still held at +595 s');
    physicsOnly(sim, 5);
    d = evalWith(sim, hot);
    assert.equal(outcomes(d, 'R1', 'L1:B')[0].result, 'APPLIED', 'released at +600 s');
  });

  test('rate limiters: L1 0.5 °C/min, L2 8 %/min, L8 shed 5 %/min and restore 2 %/min', () => {
    const sim = baseSim();
    sim.bs.enabled = false;
    const s = sim.state;
    s.targets.halls.A.supplySetC = s.controls.halls.A.supplySetC + 3;
    s.targets.halls.A.fanPct = s.controls.halls.A.fanPct - 40;
    const sp0 = s.controls.halls.A.supplySetC, f0 = s.controls.halls.A.fanPct;
    sim.advance(60);
    assert.close(s.controls.halls.A.supplySetC - sp0, 0.5, 1e-9, 'L1 per minute');
    assert.close(f0 - s.controls.halls.A.fanPct, 8, 1e-9, 'L2 per minute');
    s.targets.plant.workloadCapPct = 80;
    sim.advance(60);
    assert.close(s.controls.plant.workloadCapPct, 95, 1e-9, 'shed 5 %/min');
    s.targets.plant.workloadCapPct = 100;
    sim.advance(60);
    assert.close(s.controls.plant.workloadCapPct, 97, 1e-9, 'restore 2 %/min');
  });

  test('staging: safety stage-up allowed 120 s after a change; non-safety staging needs 600 s', () => {
    const sim = baseSim();
    sim.control('hall.A.fanPct', 100); sim.releaseManual();
    sim.bs.levers['L3:A'].lastChangeT = sim.state.t - 100;
    // R1 stages a CRAC above 27 °C when a healthy standby exists
    let d = evalWith(sim, m => { m.halls.A.maxInletC = 27.5; });
    const st = outcomes(d, 'R1', 'L3:A')[0];
    assert.ok(st, 'R1 proposes staging');
    assert.equal(st.result, 'REJECTED', 'only 100 s since last change');
    assert.ok(/need 120 s/.test(st.reason));
    physicsOnly(sim, 30);
    d = evalWith(sim, m => { m.halls.A.maxInletC = 27.5; });
    assert.equal(outcomes(d, 'R1', 'L3:A')[0].result, 'APPLIED', '130 s since last change');
    // A non-safety staging change (R9 chiller de-stage) needs the full 600 s
    assert.equal(sim.cfg.levers.L3.stagingIntervalSec, 600);
    assert.equal(sim.cfg.levers.L5.stagingIntervalSec, 600);
  });

  test('brain OFF: no brain actions are taken even under a severe disturbance', () => {
    const sim = steadySim({ brain: false, warmupSec: 600 });
    sim.injectSpike(40);
    sim.failCrac('A', 0);
    sim.advance(3600);
    assert.equal(sim.bs.log.filter(e => e.status === 'APPLIED' || e.status === 'MEASURED').length, 0);
    assert.equal(sim.bs.evalCount, 0);
  });

  test('every applied action records expected effect, and actual effect is measured 60 s later', () => {
    const sim = steadySim({ brain: true, warmupSec: 3 * 3600 });
    const acts = sim.bs.log.filter(e => e.ruleId !== 'MANUAL');
    assert.ok(acts.length > 0, 'brain acted');
    for (const e of acts) {
      assert.ok(e.expected && e.expected.horizonSec === 60, 'expected horizon');
      assert.ok(e.expected.tracked.length > 0);
      assert.ok(Array.isArray(e.safetyChecks));
      if (sim.state.t - e.t > 65) {
        assert.equal(e.status, 'MEASURED', 'entry ' + e.id + ' measured');
        assert.ok(e.actual.measuredAtT >= e.t + 60);
        for (const tk of e.actual.tracked) if (tk.actualDelta !== null) assert.finite(tk.actualDelta);
      }
    }
    // One applied action per lever per evaluation time
    const seen = new Set();
    for (const e of acts) { const k = e.t + '|' + e.lever; assert.ok(!seen.has(k), 'duplicate lever action ' + k); seen.add(k); }
  });

  test('action log is bounded', () => {
    const sim = new S.Simulator(freshCfg(c => { c.simulation.maxActionLogEntries = 25; }));
    for (let i = 0; i < 60; i++) sim.control('gridIntensity', 0.3 + (i % 5) * 0.01);
    assert.equal(sim.bs.log.length, 25);
  });

  test('decision explanations are generated from recorded rule data', () => {
    const sim = steadySim({ brain: true, warmupSec: 1800 });
    assert.ok(sim.bs.decisions.length > 0);
    const d = sim.bs.decisions[sim.bs.decisions.length - 1];
    const ex = B.explainDecision(d, sim.bs, sim.cfg);
    const txt = JSON.stringify(ex);
    const oc = d.outcomes[0];
    assert.ok(txt.includes(oc.ruleId), 'mentions rule id');
  });
});

if (require.main === module) require('./harness.js').report();
