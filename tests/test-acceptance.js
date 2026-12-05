'use strict';
/**
 * The 14 mandatory acceptance tests (spec Part XVI §45).
 * Numerical tolerance: 1e-9 absolute unless stated (cfg.simulation.*ToleranceAbs).
 */
const { suite, test, assert, freshCfg, steadySim, assertStateFinite, P, B, S, CONFIG } = require('./harness.js');
const { compare, runScript } = require('./scenario.js');

const HALLS = ['A', 'B'];
const TOL = 1e-9;
const applied = (sim, pred) => sim.bs.log.filter(e => e.ruleId !== 'MANUAL' && (!pred || pred(e)));

/** Thermal (stored-energy) state that must never change instantaneously. */
function thermalState(s) {
  return {
    halls: HALLS.map(h => ({ T: s.halls[h].T, inlets: s.halls[h].racks.map(r => r.inletC), loads: s.halls[h].racks.map(r => r.loadKw), dis: s.halls[h].cracs.map(u => u.dischargeC) })),
    chw: s.plant.T
  };
}

/** Clone a running simulator (state, brain, history) into an independent twin. */
function twin(sim) {
  const t = new S.Simulator(freshCfg());
  t.state = P.deepClone(sim.state);
  t.bs = P.deepClone(sim.bs);
  t.history = P.deepClone(sim.history);
  t.sparks = P.deepClone(sim.sparks);
  t.intervalSec = sim.intervalSec;
  t.refresh();
  return t;
}

/** Step 1 s at a time, checking per-step invariants. */
function stepChecked(sim, seconds, each) {
  for (let k = 0; k < seconds; k++) {
    const before = { out: sim.out, state: P.deepClone(sim.state) };
    sim.advance(1);
    assert.equal(sim.fault, null, 'solver fault at t = ' + sim.state.t);
    if (each) each(before, sim);
  }
}

function capacityRespected(sim) {
  for (const h of HALLS) {
    const ho = sim.out.halls[h];
    assert.lessEq(ho.coilKw, ho.capacityKw + TOL, 'Hall ' + h + ' coil <= capacity');
    for (const u of ho.units) assert.lessEq(u.coilKw, CONFIG.equipment.crac.ratedSensibleKw + TOL, 'CRAC rating');
  }
  const p = sim.out.plant;
  assert.lessEq(p.chillerKw, p.chillerCapKw + TOL, 'chiller <= capacity');
  for (const c of p.chillers) assert.lessEq(c.loadKw, CONFIG.equipment.plant.chillerRatedKw + TOL);
}

function pueConsistent(sim) {
  const pw = sim.out.power;
  assert.close(pw.facilityKw, pw.itKw + pw.fansKw + pw.chillerKw + pw.pumpsKw + pw.econKw + pw.overheadKw, 1e-9, 'facility power sum');
  assert.close(sim.m.values.pue.value, pw.facilityKw / pw.itKw, 1e-12, 'PUE = P_fac / P_IT');
}

suite('acceptance', () => {
  // ------------------------------------------------------------------ 1
  test('T1 · 40 °C weather spike — brain OFF then brain ON', () => {
    for (const brain of [false, true]) {
      const sim = new S.Simulator(freshCfg());
      sim.reset();
      sim.setBrainEnabled(brain);
      sim.advance(3600);                                         // steady state
      const amb0 = sim.out.ambient.actualC, base0 = sim.out.ambient.baseC;
      const th0 = thermalState(sim.state);
      const tSpike = sim.state.t;
      const logLen0 = sim.bs.log.length;
      sim.injectSpike(40);
      // Ambient changes immediately by the injected amount
      assert.close(sim.out.ambient.actualC - sim.out.ambient.baseC, 40, 1e-12, 'spike applied');
      assert.close(sim.out.ambient.baseC, base0, 1e-12);
      assert.ok(sim.out.ambient.actualC > amb0 + 39.9);
      // Rack / hall temperatures do not jump
      assert.deepEqual(thermalState(sim.state), th0, 'no instantaneous thermal change');
      let peakIn = -Infinity, peakPue = 0;
      stepChecked(sim, 1800, (b, s) => {
        if (!brain) {
          // Rack inlet follows the 180 s lag exactly (brain OFF → no lever moves inside the step)
          for (const h of HALLS) {
            const r0 = b.state.halls[h].racks[0];
            assert.close(s.state.halls[h].racks[0].inletC, P.firstOrderLag(r0.inletC, b.out.halls[h].racks[0].inletTargetC, 1, 180), 1e-12, 'inlet lag');
          }
        }
        for (const h of HALLS) assert.lessEq(Math.abs(s.state.lastStepDiag.halls[h].normalizedResidual), 1e-9, 'energy balance');
        capacityRespected(s);
        pueConsistent(s);
        peakIn = Math.max(peakIn, s.m.values.maxInlet.value);
        peakPue = Math.max(peakPue, s.m.values.pue.value);
      });
      // First 1 s change of any inlet is small (lag, not jump)
      // Spike decays with tau = 1800 s: 40 e^{-1}
      assert.close(sim.state.weather.spikeK, 40 * Math.exp(-1), 1e-9, 'spike decay');
      assert.equal(sim.state.t, tSpike + 1800);
      assert.ok(peakIn > th0.halls[0].inlets.reduce((a, b) => Math.max(a, b), -Infinity), 'inlets rose');
      if (brain) {
        const acts = sim.bs.log.slice(logLen0).filter(e => e.ruleId !== 'MANUAL');
        assert.ok(acts.length > 0, 'brain responded');
        // Each recorded action's observed trigger values satisfy the rule's own condition
        for (const e of acts) {
          const r = CONFIG.brain.rules.find(x => x.id === e.ruleId);
          if (e.ruleId === 'R1') assert.ok(e.trigger['T_in,max'] > r.clearC, 'R1 acted while active');
          if (e.ruleId === 'R2' && e.lever !== 'L8') assert.ok(e.trigger['T_in,max'] > r.clearC, 'R2 acted while active');
          if (e.ruleId === 'R3') assert.ok(e.trigger.T_CHW > e.trigger.T_CHW_set || e.trigger.chillerAvailKw <= 0);
        }
        assert.ok(acts.some(e => e.priority === 'SAFETY'), 'a SAFETY rule responded to the heat');
      }
    }
  });

  // ------------------------------------------------------------------ 2
  test('T2 · CRAC failure — unit goes to zero, capacity falls, racks warm, brain stages standby', () => {
    const sim = steadySim({ brain: false, warmupSec: 3600 });
    const capBefore = sim.out.halls.A.capacityKw;
    const inBefore = sim.m.halls.A.maxInletC;
    const th0 = thermalState(sim.state);
    sim.failCrac('A', 0);
    const u = sim.out.halls.A.units[0];
    assert.equal(u.airflow, 0, 'airflow'); assert.equal(u.coilKw, 0, 'cooling'); assert.equal(u.fanKw, 0, 'fan power');
    assert.equal(u.capacityKw, 0);
    assert.ok(sim.out.halls.A.capacityKw < capBefore, 'hall capacity decreased');
    assert.deepEqual(thermalState(sim.state), th0, 'temperatures do not jump');
    sim.advance(1800);
    assert.ok(sim.m.halls.A.maxInletC > inBefore + 0.5, 'rack inlets warmed physically (' + inBefore.toFixed(2) + ' → ' + sim.m.halls.A.maxInletC.toFixed(2) + ')');
    assert.ok(sim.alarms.some(a => a.code === 'CRAC_FAILED'));

    // Brain ON: R1 stages the healthy standby once T_in,max > 27 °C
    const on = steadySim({ brain: true, warmupSec: 3600 });
    const n0 = on.state.controls.halls.A.cracEnabled.filter(Boolean).length;
    on.failCrac('A', 0);
    on.advance(1800);
    const st = applied(on, e => e.lever === 'L3:A' && e.ruleId === 'R1');
    assert.ok(st.length >= 1, 'R1 staged a standby CRAC');
    assert.ok(on.state.controls.halls.A.cracEnabled.filter(Boolean).length > n0);
    const healthyRunning = on.out.halls.A.units.filter(x => x.running && !x.failed).length;
    assert.ok(healthyRunning >= 2, 'two healthy units running again');
  });

  // ------------------------------------------------------------------ 3
  test('T3 · fan affinity P50/P100 = 0.125 (formula and simulated unit)', () => {
    assert.close(P.fanPowerKw(100, CONFIG), 3.2, 1e-15);
    assert.close(P.fanPowerKw(50, CONFIG), 0.4, 1e-15);
    assert.close(P.fanPowerKw(50, CONFIG) / P.fanPowerKw(100, CONFIG), 0.125, 1e-15);
    const sim = steadySim({ brain: false, warmupSec: 0 });
    const p100 = sim.out.halls.A.units[0].fanKw;
    sim.control('hall.A.fanPct', 50);
    sim.advance(3600);                     // fan speed lag tau = 45 s → e^{-80} residual
    const p50 = sim.out.halls.A.units[0].fanKw;
    assert.close(p100, 3.2, 1e-12);
    assert.close(p50 / p100, 0.125, 1e-12);
  });

  // ------------------------------------------------------------------ 4
  test('T4 · 60 min steady-state convergence — no divergence, balanced energy, no oscillation, limits held', () => {
    const sim = new S.Simulator(freshCfg());
    let maxRes = 0;
    const samples = [];
    stepChecked(sim, 3600, (b, s) => {
      const d = s.state.lastStepDiag;
      maxRes = Math.max(maxRes, Math.abs(d.halls.A.normalizedResidual), Math.abs(d.halls.B.normalizedResidual), Math.abs(d.plant.normalizedResidual));
      if (s.state.t % 60 === 0) { samples.push(s.m.values.maxInlet.value); assertStateFinite(s.state); }
      const c = s.state.controls;
      for (const h of HALLS) {
        const hc = c.halls[h];
        assert.ok(hc.fanPct >= 30 - TOL && hc.fanPct <= 100 + TOL, 'fan range');
        assert.ok(hc.supplySetC >= 14 - TOL && hc.supplySetC <= 26 + TOL, 'supply range');
      }
      assert.ok(c.plant.chwSetC >= 7 - TOL && c.plant.chwSetC <= 16 + TOL, 'CHW range');
      assert.ok(c.plant.workloadCapPct >= 40 - TOL && c.plant.workloadCapPct <= 100 + TOL);
      capacityRespected(s);
    });
    assert.lessEq(maxRes, 1e-9, 'max normalised energy residual');
    const dg = sim.diagnostics;
    for (const h of HALLS) assert.lessEq(Math.abs(dg.halls[h].cumulativeNormalized), 1e-9, 'cumulative hall balance');
    assert.lessEq(Math.abs(dg.plant.cumulativeNormalized), 1e-9, 'cumulative CHW balance');
    assert.equal(sim.out.warnings.length, 0, 'no numerical warnings');
    // No uncontrolled oscillation: over the final 30 min T_in,max changes by < 0.5 K and reverses direction at most twice
    const tail = samples.slice(-30);
    assert.lessEq(Math.max(...tail) - Math.min(...tail), 0.5, 'tail range');
    let rev = 0, dir = 0;
    for (let i = 1; i < tail.length; i++) {
      const d = tail[i] - tail[i - 1];
      if (Math.abs(d) < 1e-3) continue;
      const sgn = Math.sign(d);
      if (dir && sgn !== dir) rev++;
      dir = sgn;
    }
    assert.lessEq(rev, 2, 'direction reversals');
    // No artificial stabilisation: hall temperature still obeys C dT/dt = ΣQ (residual above), and is not pinned
    const s1 = sim.state.halls.A.T; sim.advance(600);
    assert.ok(Math.abs(sim.state.halls.A.T - s1) > 0 || sim.out.halls.A.heatInKw === sim.out.halls.A.coilKw, 'temperature only static when heat in = heat out');
  });

  // ------------------------------------------------------------------ 5
  test('T5 · supply setpoint +2 °C — discharge (τ = 60 s) and inlet (τ = 180 s) follow the lag equations', () => {
    const sim = steadySim({ brain: false, warmupSec: 3600 });
    const sup0 = sim.out.halls.A.supplyC, in0 = sim.m.halls.A.avgInletC;
    const th0 = thermalState(sim.state);
    sim.control('hall.A.supplySetC', sim.state.controls.halls.A.supplySetC + 2);
    assert.deepEqual(thermalState(sim.state), th0, 'no instantaneous response');
    stepChecked(sim, 900, (b, s) => {
      b.out.halls.A.units.forEach((uo, j) => {
        if (uo.dischargeC === null) return;
        assert.close(s.state.halls.A.cracs[j].dischargeC, P.firstOrderLag(uo.dischargeC, uo.dischargeTargetC, 1, 60), 1e-12, 'discharge lag');
      });
      b.out.halls.A.racks.forEach((ro, i) => {
        assert.close(s.state.halls.A.racks[i].inletC, P.firstOrderLag(ro.inletC, ro.inletTargetC, 1, 180), 1e-12, 'inlet lag');
      });
    });
    sim.advance(2700);
    const dSup = sim.out.halls.A.supplyC - sup0, dIn = sim.m.halls.A.avgInletC - in0;
    assert.ok(dSup > 1.0 && dSup <= 2.0 + 1e-9, 'supply rose by a physically limited amount (' + dSup.toFixed(3) + ' K)');
    assert.ok(dIn > 0.5, 'rack inlets rose (' + dIn.toFixed(3) + ' K)');
  });

  // ------------------------------------------------------------------ 6
  test('T6 · all 29 controls edited mid-simulation — no reset, no corruption, no jump, physical propagation', () => {
    const base = steadySim({ brain: false, warmupSec: 1800 });
    base.setIntervalSec(60);
    for (let i = 0; i < 5; i++) base.tick();
    const C = [
      ['Global · season preset', s => s.control('season', 'winter'), (a, s) => s.out.ambient.baseC < a.out.ambient.baseC],
      ['Global · ambient override', s => { s.control('overrideActive', true); s.control('overrideC', 45); }, (a, s) => s.out.ambient.baseC === 45],
      ['Global · grid carbon intensity', s => s.control('gridIntensity', 0.8), (a, s) => s.m.values.cue.value > a.m.values.cue.value],
      ['Global · weather spike injector', s => s.injectSpike(10), (a, s) => Math.abs(s.out.ambient.actualC - a.out.ambient.actualC - 10) < 1e-12],
      ['Global · spike clear', s => s.clearSpike(), (a, s) => s.state.weather.spikeK === 0, s => { s.injectSpike(20); s.advance(60); }],
      ...HALLS.flatMap(h => [
        ['Hall ' + h + ' · supply air setpoint', s => s.control('hall.' + h + '.supplySetC', s.state.controls.halls[h].supplySetC + 2), (a, s) => s.out.halls[h].units.some((u, j) => u.running && u.dischargeTargetC > a.out.halls[h].units[j].dischargeTargetC)],
        ['Hall ' + h + ' · fan speed', s => s.control('hall.' + h + '.fanPct', 70), (a, s) => s.state.controls.halls[h].fanPct === 70],
        ['Hall ' + h + ' · CRAC staging', s => s.control('hall.' + h + '.cracCount', 3), (a, s) => s.state.controls.halls[h].cracEnabled.filter(Boolean).length === 3],
        ['Hall ' + h + ' · damper %', s => s.control('hall.' + h + '.damperPct', 60), (a, s) => s.out.halls[h].availableAirflow < a.out.halls[h].availableAirflow],
        ['Hall ' + h + ' · containment', s => s.control('hall.' + h + '.containment', 'OPEN'), (a, s) => s.m.halls[h].recircPct > a.m.halls[h].recircPct],
        ['Hall ' + h + ' · utilisation', s => s.control('hall.' + h + '.utilPct', 80), (a, s) => s.out.halls[h].racks[0].targetKw > a.out.halls[h].racks[0].targetKw],
        ['Hall ' + h + ' · workload skew', s => s.control('hall.' + h + '.skew', 1.0), (a, s) => s.out.halls[h].racks[s.out.halls[h].racks.length - 1].targetKw > a.out.halls[h].racks[0].targetKw]
      ]),
      ['Plant · CHW setpoint', s => s.control('plant.chwSetC', 10), (a, s) => s.out.plant.chwSetC === 10],
      ['Plant · chiller staging', s => s.control('plant.chillerCount', 2), (a, s) => s.out.plant.nStaged === 2 && s.out.power.pumpsKw > a.out.power.pumpsKw],
      ['Plant · economizer mode', s => s.control('plant.economizerMode', 'OFF'), (a, s) => s.out.plant.econ.mode === 'OFF'],
      ['Plant · CHW flow %', s => s.control('plant.chwFlowPct', 70), (a, s) => s.out.power.pumpsKw < a.out.power.pumpsKw],
      ['Plant · fixed overhead load', s => s.control('plant.fixedOverheadKw', 20), (a, s) => Math.abs(s.out.power.overheadKw - a.out.power.overheadKw - 8) < 1e-9],
      ['Plant · workload cap (deferrable)', s => s.control('plant.workloadCapPct', 80), (a, s) => s.out.halls.A.racks[0].targetKw < a.out.halls.A.racks[0].targetKw],
      ['Event · fail selected CRAC', s => s.failCrac('A', 0), (a, s) => s.out.halls.A.units[0].airflow === 0 && s.out.halls.A.units[0].fanKw === 0],
      ['Event · restore selected CRAC', s => s.restoreCrac('A', 0), (a, s) => !s.state.halls.A.cracs[0].failed, s => { s.failCrac('A', 0); s.advance(300); }],
      ['Event · fail selected chiller', s => s.failChiller(0), (a, s) => s.out.plant.chillerCapKw < a.out.plant.chillerCapKw],
      ['Event · force rack to rated load', s => s.forceRack('B', 2, true), (a, s) => s.out.halls.B.racks[2].targetKw === 8]
    ];
    assert.equal(C.length, 29, 'control count');
    for (const [name, apply, immediate, pre] of C) {
      const s = twin(base);
      if (pre) pre(s);
      const ref = twin(s);
      const before = { out: s.out, m: s.m, t: s.state.t, hist: s.history.length, energy: P.deepClone(s.state.energy) };
      const th0 = thermalState(s.state);
      apply(s);
      assert.equal(s.state.t, before.t, name + ': no reset / time jump');
      assert.equal(s.history.length, before.hist, name + ': history intact');
      assert.deepEqual(s.state.energy, before.energy, name + ': accumulators intact');
      assert.deepEqual(thermalState(s.state), th0, name + ': no instantaneous thermal response');
      assertStateFinite(s.state);
      assert.equal(s.out.warnings.filter(w => w.level === 'error').length, 0, name + ': invalid values');
      assert.ok(immediate(before, s), name + ': control took effect on its physical input');
      // 1 s later: thermal states move only by a lag step
      s.advance(1); ref.advance(1);
      for (const h of HALLS) {
        s.state.halls[h].racks.forEach((r, i) => assert.lessEq(Math.abs(r.inletC - ref.state.halls[h].racks[i].inletC), 0.2, name + ': 1 s inlet change bounded'));
        assert.lessEq(Math.abs(s.state.halls[h].T - ref.state.halls[h].T), 0.2, name + ': 1 s hall change bounded');
      }
      // 15 min later: the change has propagated into outputs/metrics
      s.advance(899); ref.advance(899);
      assert.equal(s.fault, null, name + ': solver fault');
      assertStateFinite(s.state);
      const r = compare({ o: s.out, m: s.m.values }, { o: ref.out, m: ref.m.values }, 1e-9);
      assert.ok(r.mismatches.length > 0, name + ': no propagation');
    }
  });

  // ------------------------------------------------------------------ 7
  test('T7 · pause freezes every dynamic state (temperatures, airflow, power, workload, brain timers, history)', () => {
    const sim = new S.Simulator(freshCfg());
    let fn = null, cleared = 0;
    const timers = { set: f => { fn = f; return 1; }, clear: () => { cleared++; fn = null; } };
    const sch = new S.Scheduler(sim, null, timers);
    sim.setIntervalSec(60);
    sch.start();
    for (let i = 0; i < 30; i++) fn();                              // 30 simulated minutes, brain ON
    sim.failCrac('A', 0);                                         // brain is mid-response
    for (let i = 0; i < 5; i++) fn();
    const timerFn = fn;
    sch.pause();
    assert.equal(cleared, 1, 'interval cleared');
    const snap = JSON.stringify({ snap: sim.snapshot(), out: sim.out, diag: sim.diagnostics, alarms: sim.alarms });
    for (let i = 0; i < 200; i++) timerFn();                      // stray timer callbacks after pause
    sch.onTimer();
    sim.refresh();                                                // UI redraws while paused
    const after = JSON.stringify({ snap: sim.snapshot(), out: sim.out, diag: sim.diagnostics, alarms: sim.alarms });
    assert.equal(after, snap, 'no drift while paused');
    // Resume continues from the same instant
    const t = sim.state.t;
    sch.start(); fn();
    assert.equal(sim.state.t, t + 60);
  });

  // ------------------------------------------------------------------ 8
  test('T8 · determinism — reset and replay gives identical states, 20 metrics, decisions, equipment, history', () => {
    const sim = new S.Simulator(freshCfg());
    const a = runScript(sim);
    sim.reset();
    const b = runScript(sim);
    const r = compare(a, b, CONFIG.simulation.determinismToleranceAbs);
    assert.equal(r.mismatches.length, 0, r.mismatches.slice(0, 5).join('\n        '));
    assert.equal(Object.keys(a.metrics).length, 20);
    assert.ok(a.brain.decisions.length > 0 && a.brain.log.length > 0);
    assert.ok(a.state.halls.A.cracs.length === 4 && a.state.plant.chillers.length === 2);
    assert.ok(a.history.length > 0);
  });

  // ------------------------------------------------------------------ 9
  test('T9 · energy conservation — per hall and air side → CHW side, no double counting', () => {
    const sim = steadySim({ brain: true, warmupSec: 600 });
    sim.injectSpike(10); sim.control('plant.economizerMode', 'FORCE'); sim.control('season', 'winter');
    let n = 0;
    stepChecked(sim, 5400, (b, s) => {
      const d = s.state.lastStepDiag;
      for (const h of HALLS) {
        const dh = d.halls[h], ho = s.lastStepOut.halls[h];
        assert.lessEq(Math.abs(dh.normalizedResidual), 1e-9, 'hall ' + h + ' balance');
        // Heat into air counted once: IT + fan heat + envelope
        assert.close(ho.heatInKw, ho.itKw + ho.fanHeatKw + ho.envKw, 1e-9);
        assert.close(dh.fanHeatKw, dh.fanPowerKw, 1e-12, 'fan heat = fan power');
      }
      // All coil heat removed from air enters the water
      assert.close(d.halls.A.coilKw + d.halls.B.coilKw, d.plant.coilLoadKw, 1e-9, 'air → water');
      assert.close(d.plant.pumpHeatKw, d.plant.pumpPowerKw, 1e-12, 'pump heat = pump power');
      const bal = d.plant.coilLoadKw + d.plant.pumpHeatKw - d.plant.chillerKw - d.plant.econKw - d.plant.storedKw;
      assert.lessEq(Math.abs(bal), 1e-6, 'CHW: coils + pumps = chiller + economizer + storage');
      if (s.state.t === 3000) s.failCrac('B', 0);
      if (s.state.t === 4000) s.failChiller(0);
      n++;
    });
    assert.ok(sim.out.plant.econ.deliveredKw >= 0);
    for (const h of HALLS) assert.lessEq(Math.abs(sim.diagnostics.halls[h].cumulativeNormalized), 1e-9, 'cumulative ' + h);
    assert.lessEq(Math.abs(sim.diagnostics.plant.cumulativeNormalized), 1e-9, 'cumulative CHW');
    assert.equal(n, 5400);
  });

  // ------------------------------------------------------------------ 10
  test('T10 · capacity overload — delivered ≤ capacity, unmet > 0, racks deteriorate, brain raises safety', () => {
    const setup = s => { for (let i = 0; i < 12; i++) s.forceRack('A', i, true); };
    const off = steadySim({ brain: false, warmupSec: 1800 });
    const in0 = off.m.halls.A.maxInletC;
    setup(off);
    let unmetSeen = false;
    stepChecked(off, 1800, (b, s) => {
      capacityRespected(s);
      const ho = s.out.halls.A;
      const running = ho.units.filter(u => u.running).length;
      assert.lessEq(ho.capacityKw, running * 34 + TOL, 'no extra capacity created');
      if (ho.unmetKw > 0) unmetSeen = true;
    });
    assert.ok(unmetSeen && off.out.halls.A.unmetKw > 0, 'unmet cooling demand positive');
    assert.close(off.out.halls.A.unmetKw, off.out.halls.A.heatInKw - off.out.halls.A.coilKw, 1e-9);
    assert.ok(off.m.halls.A.maxInletC > in0 + 2, 'rack inlets deteriorated');
    assert.ok(off.alarms.some(a => a.code === 'AIR_CAPACITY'));
    // Brain ON with standby units unavailable: safety rules act, physics still caps cooling
    const on = steadySim({ brain: true, warmupSec: 1800 });
    on.failCrac('A', 2); on.failCrac('A', 3);
    const l0 = on.bs.log.length;
    setup(on);
    stepChecked(on, 1800, (b, s) => capacityRespected(s));
    const acts = on.bs.log.slice(l0).filter(e => e.ruleId !== 'MANUAL');
    assert.ok(acts.some(e => e.ruleId === 'R1'), 'R1 responded');
    assert.ok(acts.some(e => e.ruleId === 'R2' && e.lever === 'L8'), 'R2 shed deferrable workload');
    assert.ok(on.out.halls.A.capacityKw <= 2 * 34 + TOL);
  });

  // ------------------------------------------------------------------ 11
  test('T11 · zero airflow through a rack — no crash, cooling unavailable, risk reported, no clamp', () => {
    const sim = steadySim({ brain: true, warmupSec: 1800 });
    sim.blockRackAirflow('A', 5, true);
    sim.advance(900);
    assert.equal(sim.fault, null, 'no solver fault');
    assertStateFinite(sim.state);
    const r = sim.out.halls.A.racks[5];
    assert.equal(r.rackAirflow, 0);
    assert.equal(r.coolingStatus, 'NO_AIRFLOW');
    assert.equal(r.exhaustC, null, 'exhaust undefined (not a fabricated number)');
    assert.equal(r.deltaTK, null);
    assert.ok(r.loadKw > 0, 'rack still dissipates its power into the hall');
    assert.ok(sim.alarms.some(a => a.code === 'RACK_NO_AIRFLOW' && a.msg.includes('A-06')), 'thermal risk reported');
    assert.equal(sim.m.facility.noFlowRacks, 1);
    assert.equal(sim.m.facility.nDeltaT, 19, 'ΔT excludes the no-flow rack instead of inventing one');
    // Its heat is still in the hall energy balance
    assert.close(sim.out.halls.A.itKw, sim.out.halls.A.racks.reduce((a, x) => a + x.loadKw, 0), 1e-9);
    assert.lessEq(Math.abs(sim.state.lastStepDiag.halls.A.normalizedResidual), 1e-9);
    // Whole-hall zero supply airflow: server fans still move hall air, so every
    // rack ingests 100 % recirculated air (f = 1) and is flagged STARVED.
    const z = steadySim({ brain: false, warmupSec: 600 });
    z.state.halls.A.cracs.forEach((u, j) => z.failCrac('A', j));
    z.advance(600);
    assert.equal(z.fault, null);
    assert.equal(z.out.halls.A.supplyAirflow, 0);
    for (const x of z.out.halls.A.racks) {
      assert.equal(x.coolingStatus, 'STARVED');
      assert.equal(x.ingestedAirflow, 0);
      assert.close(x.fRecirc, 1, 1e-12);
    }
    assert.equal(z.m.halls.A.adequacyPct, 0);
    assert.ok(z.alarms.some(a => a.code === 'NO_SUPPLY') && z.alarms.some(a => a.code === 'AIR_CAPACITY'));
    assert.ok(z.state.halls.A.T > 30, 'hall heats without limit (no clamp): ' + z.state.halls.A.T.toFixed(2));
  });

  // ------------------------------------------------------------------ 12
  test('T12 · chiller failure — capacity, power, overload and brain safety response', () => {
    // (a) two running, one fails: capacity −350 kW, the survivor carries the load
    const two = steadySim({ brain: false, warmupSec: 1800, setup: s => s.control('plant.chillerCount', 2) });
    const cap0 = two.out.plant.chillerCapKw;
    assert.close(cap0, 700, 0.1, 'two healthy chillers ≈ 700 kW (health derate tiny)');
    const lost = CONFIG.equipment.plant.chillerRatedKw * (two.state.plant.chillers[0].health || 1);
    two.failChiller(0);
    assert.close(two.out.plant.chillerCapKw, cap0 - lost, 1e-9, 'capacity decreases by the failed unit’s health-rated capacity');
    assert.equal(two.out.plant.chillers[0].powerKw, 0, 'failed unit draws no power');
    two.advance(1200);
    const p = two.out.plant;
    assert.close(p.chillers[1].loadKw, p.chillerKw, 1e-9, 'survivor carries all chiller load');
    assert.close(two.out.power.chillerKw, p.chillers[1].powerKw, 1e-12);
    assert.close(p.chillers[1].powerTargetKw, p.chillers[1].loadKw / p.cop, 1e-9, 'P = Q / COP');
    // (b) the only running chiller fails, brain OFF: overload computed, CHW warms
    const one = steadySim({ brain: false, warmupSec: 1800 });
    const T0 = one.out.plant.chwC;
    one.failChiller(0);
    assert.equal(one.out.plant.chillerCapKw, 0);
    assert.ok(one.out.plant.overloaded && one.out.plant.unmetKw > 0, 'overload calculated');
    assert.ok(one.alarms.some(a => a.code === 'PLANT_OVERLOAD') && one.alarms.some(a => a.code === 'NO_CHILLER'));
    one.advance(600);
    assert.ok(one.out.plant.chwC > T0 + 0.5, 'chilled water warms (' + T0.toFixed(2) + ' → ' + one.out.plant.chwC.toFixed(2) + ')');
    // (c) brain ON: R3 (SAFETY) stages the healthy standby immediately
    const on = steadySim({ brain: true, warmupSec: 1800 });
    const l0 = on.bs.log.length;
    on.failChiller(0);
    on.advance(10);
    const r3 = on.bs.log.slice(l0).filter(e => e.ruleId === 'R3' && e.lever === 'L5');
    assert.equal(r3.length, 1, 'R3 staged chiller 2');
    assert.equal(r3[0].priority, 'SAFETY');
    on.advance(600);
    assert.equal(on.out.plant.nRunning, 1);
    assert.equal(on.out.plant.unmetKw, 0, 'plant recovered');
    // (d) both chillers failed: safety unresolved is reported, nothing invented
    on.failChiller(1);
    on.advance(60);
    assert.equal(on.out.plant.chillerCapKw, 0);
    assert.ok(on.alarms.some(a => a.code === 'SAFETY_UNRESOLVED'), 'unresolvable safety condition reported');
  });

  // ------------------------------------------------------------------ 13
  test('T13 · interval invariance — 1 s, 60 s and 1800 s ticks give the same trajectory', () => {
    const events = { 1800: s => s.injectSpike(20), 3600: s => s.failCrac('A', 0), 5400: s => s.control('hall.B.utilPct', 85), 7200: s => s.restoreCrac('A', 0) };
    const END = 10800;
    const run = interval => {
      const sim = new S.Simulator(freshCfg());
      sim.setIntervalSec(interval);
      const at = {};
      while (sim.state.t < END) {
        if (events[sim.state.t]) events[sim.state.t](sim);
        sim.tick();
        if (sim.state.t % 1800 === 0) at[sim.state.t] = P.deepClone({ state: sim.state, metrics: sim.m.values, log: sim.bs.log });
      }
      return at;
    };
    const a = run(1), b = run(60), c = run(1800);
    for (const t of Object.keys(a)) {
      for (const [name, other] of [['60 s', b], ['1800 s', c]]) {
        const r = compare(a[t], other[t], CONFIG.simulation.intervalInvarianceToleranceAbs);
        assert.equal(r.mismatches.length, 0, 't = ' + t + ' vs ' + name + ': ' + r.mismatches.slice(0, 3).join('; '));
      }
    }
    assert.equal(Object.keys(a).length, 6);
  });

  // ------------------------------------------------------------------ 14
  test('T14 · workload shedding via R2 — only deferrable load, critical preserved, lagged IT, slower restore', () => {
    const sim = steadySim({ brain: true, warmupSec: 3600 });
    sim.failCrac('A', 0); sim.failCrac('A', 2); sim.failCrac('A', 3);
    const caps = [];
    let shedMax = 0, restoreMax = 0, minMargin = Infinity;
    const minute = [];
    stepChecked(sim, 3600 + 1800, (b, s) => {
      for (const h of HALLS) {
        const ho = s.lastStepOut.halls[h];
        ho.racks.forEach((r, i) => {
          // critical share is never shed
          minMargin = Math.min(minMargin, s.state.halls[h].racks[i].loadKw - r.criticalKw);
          assert.close(r.targetKw, r.criticalKw + (r.demandKw - r.criticalKw) * s.state.controls.plant.workloadCapPct / 100, 1e-9, 'target = critical + deferrable × cap');
          // IT power follows the 120 s workload lag
          assert.close(s.state.halls[h].racks[i].loadKw, P.firstOrderLag(r.loadKw, r.targetKw, 1, 120), 1e-12, 'workload lag');
        });
        assert.close(ho.itKw, ho.racks.reduce((a, r) => a + r.loadKw, 0), 1e-9, 'heat generation = IT power');
      }
      const c = s.state.controls.plant.workloadCapPct;
      if (s.state.t % 60 === 0) {
        minute.push(c);
        if (minute.length > 1) {
          const d = minute[minute.length - 1] - minute[minute.length - 2];
          if (d < 0) shedMax = Math.max(shedMax, -d); else restoreMax = Math.max(restoreMax, d);
        }
      }
      caps.push(c);
      if (s.state.t === 3600 + 1800) { s.restoreCrac('A', 2); s.restoreCrac('A', 3); }
    });
    const r2 = applied(sim, e => e.ruleId === 'R2' && e.lever === 'L8');
    assert.ok(r2.length > 0, 'R2 triggered and shed deferrable load');
    assert.ok(Math.min(...caps) < 100, 'workload cap reduced');
    assert.ok(minMargin >= -1e-9, 'critical load preserved (min margin ' + minMargin + ' kW)');
    assert.close(shedMax, CONFIG.levers.L8.shedRatePerMin, 1e-9, 'shed at 5 pp/min');
    assert.ok(restoreMax > 0, 'restoration observed');
    assert.close(restoreMax, CONFIG.levers.L8.restoreRatePerMin, 1e-9, 'restore at 2 pp/min');
    assert.ok(restoreMax < shedMax, 'restoration slower than shedding');
  });
});

if (require.main === module) require('./harness.js').report();
