'use strict';
const fs = require('fs');
const path = require('path');
const { suite, test, assert, freshCfg, steadySim, P, S, CONFIG } = require('./harness.js');

suite('physics', () => {
  const cfg = CONFIG;

  test('first-order lag is the exact exponential solution (step-size independent)', () => {
    const tau = 60, x0 = 10, tgt = 20;
    let x = x0;
    for (let k = 0; k < 120; k++) x = P.firstOrderLag(x, tgt, 1, tau);
    const exact = tgt + (x0 - tgt) * Math.exp(-120 / tau);
    assert.close(x, exact, 1e-12, '120 × 1 s steps');
    assert.close(P.firstOrderLag(x0, tgt, 120, tau), exact, 1e-12, 'single 120 s step');
    // One time constant reaches 1 - 1/e = 63.2 % of the step
    assert.close((P.firstOrderLag(0, 1, tau, tau)), 1 - Math.exp(-1), 1e-15);
  });

  test('fan affinity law P = 3.2 (N/100)^3', () => {
    assert.close(P.fanPowerKw(100, cfg), 3.2, 1e-12);
    assert.close(P.fanPowerKw(50, cfg), 0.4, 1e-12);
    assert.close(P.fanPowerKw(50, cfg) / P.fanPowerKw(100, cfg), 0.125, 1e-15);
    assert.close(P.cracAirflow(100, cfg), 2.17, 1e-12);
    assert.close(P.cracAirflow(50, cfg), 1.085, 1e-12);
  });

  test('derived constants: hall capacitance, CRAC airflow, coil effectiveness', () => {
    assert.close(cfg.halls.A.volumeM3, 847, 1e-9);
    assert.close(cfg.halls.B.volumeM3, 504, 1e-9);
    assert.close(cfg.halls.A.thermalCapacitanceJK, 1.2 * 847 * 1005, 1e-6);
    assert.close(cfg.properties.air.rhoCpKw, 1.206, 1e-12);
    // 34 kW / (1.206 · 2.17 · 13) = 12.99 K → the 2.17 m³/s correction is consistent with 13 K
    assert.close(34 / (1.206 * 2.17), 12.99, 0.01);
    assert.close(cfg.equipment.crac.coilEffectiveness, 34 / (1.206 * 2.17 * 24), 1e-12);
  });

  test('coil at design conditions delivers exactly rated 34 kW', () => {
    const V = cfg.equipment.crac.maxAirflowM3s;
    const r = P.coilMaxDeltaT(V, 31, 7, cfg);
    assert.close(cfg.properties.air.rhoCpKw * V * r.dT, 34, 1e-9);
    // Warmer CHW: CHW-limited; very warm return: air-ΔT / rated limit
    assert.equal(P.coilMaxDeltaT(V, 31, 12, cfg).limit, 'CHW');
    assert.ok(['RATED', 'AIR_DT'].includes(P.coilMaxDeltaT(V, 45, 7, cfg).limit));
    assert.lessEq(cfg.properties.air.rhoCpKw * V * P.coilMaxDeltaT(V, 45, 7, cfg).dT, 34 + 1e-9, 'never above rating');
    assert.equal(P.coilMaxDeltaT(0, 30, 7, cfg).limit, 'NO_AIRFLOW');
  });

  test('chiller COP curve: 5.8 at reference, falls with ambient, rises with CHW setpoint', () => {
    assert.close(P.chillerCop(25, 7, cfg), 5.8, 1e-12);
    assert.close(P.chillerCop(35, 7, cfg), 5.8 * (1 - 0.012 * 10), 1e-12);
    assert.close(P.chillerCop(25, 12, cfg), 5.8 * (1 + 0.022 * 5), 1e-12);
    assert.ok(P.chillerCop(40, 7, cfg) < P.chillerCop(30, 7, cfg));
    assert.ok(P.chillerCop(30, 12, cfg) > P.chillerCop(30, 7, cfg));
  });

  test('seasonal ambient sine: summer peak 40 °C at 15:00, trough 28 °C at 03:00', () => {
    assert.close(P.seasonalAmbientC('summer', 15, cfg), 40, 1e-12);
    assert.close(P.seasonalAmbientC('summer', 3, cfg), 28, 1e-12);
    assert.close(P.seasonalAmbientC('winter', 9, cfg), 18, 1e-12);
    assert.close(P.hourOfDay(3600 * 20, cfg), 6, 1e-12, 'wraps past midnight');
  });

  test('rack demand distribution: total preserved, capped at 8 kW, skew monotonic', () => {
    const sum = a => a.reduce((x, y) => x + y, 0);
    for (const skew of [-1.5, -0.6, 0, 0.6, 1.5]) {
      for (const util of [0, 25, 56.25, 90, 100]) {
        const q = P.rackDemandDistribution(12, util, skew, 8);
        assert.close(sum(q), 12 * 8 * util / 100, 1e-9, 'total at skew ' + skew + ' util ' + util);
        for (const x of q) { assert.lessEq(x, 8 + 1e-12); assert.ok(x >= 0); }
      }
    }
    const q = P.rackDemandDistribution(12, 50, 1, 8);
    for (let i = 1; i < 12; i++) assert.ok(q[i] >= q[i - 1], 'monotonic with positive skew');
    const u = P.rackDemandDistribution(8, 50, 0, 8);
    for (const x of u) assert.close(x, 4, 1e-12, 'zero skew is uniform');
  });

  test('airflow allocation conserves supplied air and bias shifts it', () => {
    const req = [0.2, 0.3, 0.25, 0.4, 0.35, 0.3];
    for (const b of [-0.15, 0, 0.1, 0.15]) {
      const a = P.allocateAirflow(1.7, req, b, cfg);
      assert.close(a.reduce((x, y) => x + y, 0), 1.7, 1e-12);
    }
    const a0 = P.allocateAirflow(1.7, req, 0, cfg), a1 = P.allocateAirflow(1.7, req, 0.15, cfg);
    assert.ok(a1[5] > a0[5] && a1[0] < a0[0], 'positive bias moves air to the far end');
  });

  test('rack air model: ingested <= allocated, recirculation >= structural, blocked = no flow', () => {
    for (const Va of [0.05, 0.2, 0.3, 0.6]) {
      const r = P.rackAirModel(4, Va, false, false, true, cfg);
      assert.lessEq(r.ingested, Va + 1e-12);
      assert.ok(r.f >= r.fStruct - 1e-15);
      assert.close(r.ingested + r.recirc, r.Vrack, 1e-12);
    }
    const open = P.rackAirModel(4, 0.4, false, false, false, cfg);
    const closed = P.rackAirModel(4, 0.4, false, false, true, cfg);
    assert.ok(open.fStruct > closed.fStruct, 'open containment recirculates more');
    const b = P.rackAirModel(4, 0.4, true, false, true, cfg);
    assert.equal(b.hasFlow, false);
    assert.equal(b.Vrack, 0);
  });

  test('outputs: airflow residual ~0, power identities, overhead and pump model', () => {
    const sim = steadySim({ brain: false, warmupSec: 600 });
    const o = sim.out, pw = o.power;
    for (const h of ['A', 'B']) {
      const ho = o.halls[h];
      assert.close(ho.airflowResidual, 0, 1e-12, 'airflow residual ' + h);
      assert.close(ho.supplyAirflow, ho.ingestedAirflow + ho.bypassAirflow, 1e-12, 'supply = ingested + bypass ' + h);
      assert.lessEq(ho.coilKw, ho.capacityKw + 1e-9, 'coil <= capacity ' + h);
    }
    assert.close(pw.coolingKw, pw.fansKw + pw.chillerKw + pw.pumpsKw + pw.econKw, 1e-9);
    // UPS loss + remaining proportional overhead + fixed
    const ups = pw.itKw * (1 / CONFIG.equipment.electrical.upsEfficiency - 1);
    assert.close(pw.upsKw, ups, 1e-9);
    assert.close(pw.overheadKw, ups + 0.02 * pw.itKw + 12, 1e-9);
    assert.close(pw.facilityKw, pw.itKw + pw.coolingKw + pw.overheadKw, 1e-9);
    assert.close(pw.pumpsKw, 9 * o.plant.nStaged * (0.3 + 0.7 * 1.0), 1e-9);
    sim.control('plant.chwFlowPct', 50);
    assert.close(sim.out.power.pumpsKw, 9 * sim.out.plant.nStaged * (0.3 + 0.7 * 0.5), 1e-9);
    // Fan power = sum of running units' affinity power
    const fans = ['A', 'B'].reduce((a, h) => a + o.halls[h].units.reduce((s, u) => s + u.fanKw, 0), 0);
    assert.close(pw.fansKw, fans, 1e-12);
  });

  test('economizer obeys approach and drive limits', () => {
    const sim = steadySim({ brain: false, warmupSec: 60, setup: s => { s.control('season', 'winter'); s.control('plant.economizerMode', 'FORCE'); } });
    const e = sim.out.plant.econ, p = sim.out.plant;
    assert.ok(e.enabled);
    assert.lessEq(e.deliveredKw, e.availableKw + 1e-9);
    assert.lessEq(e.availableKw, CONFIG.equipment.economizer.ratedCapacityKw + 1e-9);
    // Hot weather: no driving temperature difference → no free cooling
    const hot = steadySim({ brain: false, warmupSec: 60, setup: s => { s.control('overrideActive', true); s.control('overrideC', 45); s.control('plant.economizerMode', 'FORCE'); } });
    assert.close(hot.out.plant.econ.availableKw, 0, 1e-12);
    assert.ok(p.chwC > -60);
  });

  test('no Math.random and no hidden RNG anywhere in the engine', () => {
    for (const f of ['config.js', 'physics.js', 'metrics.js', 'brain.js', 'sim.js', 'ui.js', 'main.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'js', f), 'utf8');
      assert.ok(!/Math\.random/.test(src), f + ' uses Math.random');
      assert.ok(!/crypto\.getRandomValues/.test(src), f + ' uses crypto RNG');
    }
  });

  test('history buffers are bounded (720 chart / 60 sparkline points)', () => {
    const sim = new S.Simulator(freshCfg());
    sim.setBrainEnabled(false);
    sim.setIntervalSec(60);
    for (let i = 0; i < 800; i++) sim.tick();
    assert.equal(sim.history.length, 720);
    for (const k of Object.keys(sim.sparks)) assert.equal(sim.sparks[k].length, 60);
  });
});

if (require.main === module) require('./harness.js').report();
