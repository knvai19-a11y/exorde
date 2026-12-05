'use strict';
const { suite, test, assert, steadySim, M, CONFIG } = require('./harness.js');

const def = id => M.metricDef(CONFIG, id);
const st = (id, v) => M.bandStatus(v, def(id));

suite('metrics', () => {
  test('exactly 20 metrics, numbered 1..20, each with formula, explanation, bands and limitations', () => {
    assert.equal(CONFIG.metrics.length, 20);
    CONFIG.metrics.forEach((d, i) => {
      assert.equal(d.n, i + 1, 'numbering');
      for (const k of ['id', 'name', 'unit', 'formula', 'explanation', 'limitations', 'bandText']) assert.ok(d[k] !== undefined, d.id + '.' + k);
      assert.ok(Array.isArray(d.bands), d.id + ' bands');
    });
  });

  test('every metric is computed with a legal status and finite value (or explicit N/A reason)', () => {
    const sim = steadySim({ brain: true, warmupSec: 1800 });
    const legal = ['green', 'amber', 'red', 'review', 'info', 'na'];
    for (const d of CONFIG.metrics) {
      const v = sim.m.values[d.id];
      assert.ok(v, 'missing ' + d.id);
      assert.ok(legal.includes(v.status), d.id + ' status ' + v.status);
      if (v.value === null) { assert.equal(v.status, 'na'); assert.ok(v.reason, d.id + ' N/A without reason'); }
      else assert.finite(v.value, d.id);
    }
  });

  test('metric values equal their formulas recomputed from physics outputs', () => {
    const sim = steadySim({ brain: false, warmupSec: 1200 });
    const o = sim.out, pw = o.power, v = sim.m.values;
    const racks = o.halls.A.racks.concat(o.halls.B.racks);
    const qAir = o.halls.A.coilKw + o.halls.B.coilKw;
    assert.close(v.pue.value, pw.facilityKw / pw.itKw, 1e-12, 'PUE');
    assert.close(v.eerFan.value, 3.412 * qAir / pw.fansKw, 1e-9, 'EER');
    assert.close(v.cop.value, qAir / pw.coolingKw, 1e-12, 'COP');
    assert.close(v.cue.value, v.pue.value * sim.state.controls.gridIntensity, 1e-12, 'CUE');
    assert.close(v.avgInlet.value, racks.reduce((a, r) => a + r.inletC, 0) / 20, 1e-12, 'avg inlet');
    assert.close(v.maxInlet.value, Math.max(...racks.map(r => r.inletC)), 1e-12, 'max inlet');
    const dT = racks.reduce((a, r) => a + r.deltaTK, 0) / 20;
    assert.close(v.avgDeltaT.value, dT, 1e-12, 'ΔT');
    assert.close(v.rti.value, 100 * dT / 12, 1e-9, 'RTI');
    assert.close(v.hotspot.value, v.maxInlet.value - v.avgInlet.value, 1e-12, 'hotspot');
    assert.close(v.itLoad.value, racks.reduce((a, r) => a + r.loadKw, 0), 1e-9, 'IT');
    assert.close(v.coolingPower.value, pw.fansKw + pw.chillerKw + pw.pumpsKw + pw.econKw, 1e-12, 'cooling power');
    const over = racks.reduce((a, r) => a + Math.max(0, r.inletC - 27), 0);
    assert.close(v.rci.value, Math.max(0, Math.min(100, 100 * (1 - over / (20 * 5)))), 1e-9, 'RCI');
    const sumReq = racks.reduce((a, r) => a + r.reqAirflow, 0);
    const sumMet = racks.reduce((a, r) => a + Math.min(r.supplyAirflow, r.reqAirflow), 0);
    assert.close(v.adequacy.value, 100 * sumMet / sumReq, 1e-9, 'adequacy');
    const vs = o.halls.A.supplyAirflow + o.halls.B.supplyAirflow, vi = o.halls.A.ingestedAirflow + o.halls.B.ingestedAirflow;
    assert.close(v.bypass.value, 100 * (1 - vi / vs), 1e-9, 'bypass');
    assert.close(v.recirc.value, 100 * racks.reduce((a, r) => a + r.fRecirc, 0) / 20, 1e-9, 'recirc');
    const comp = racks.filter(r => r.inletC >= 18 && r.inletC <= 27).length;
    assert.close(v.compliance.value, 100 * comp / 20, 1e-12, 'compliance');
    const ag = sim.m.aggregates;
    assert.close(v.ccf.value, Math.min(ag.airCapacityKw, ag.plantCapacityKw) / pw.itKw, 1e-12, 'CCF');
    const pss = o.plant.chillers.reduce((a, c) => a + c.powerTargetKw, 0);
    assert.close(v.chillerCop.value, o.plant.chillerKw / pss, 1e-12, 'chiller COP');
    // Chiller COP equals the curve value at present conditions
    assert.close(v.chillerCop.value, o.plant.cop, 1e-9, 'COP curve');
    let num = 0, den = 0;
    for (const r of racks) { const Ts = o.halls[r.id[0]].supplyC; num += r.rackAirflow * (r.inletC - Ts); den += r.rackAirflow * (r.exhaustC - Ts); }
    assert.close(v.shi.value, Math.min(1, Math.max(0, num / den)), 1e-12, 'SHI');
    assert.ok(v.wue.value === null || v.wue.value >= 0, 'WUE non-negative or N/A at t≈0');
    // After energy accumulates, WUE = water_L / IT_kWh from evaporative condenser
    assert.ok(sim.state.energy.waterL >= 0);
  });

  test('band boundaries follow the configured inclusive/exclusive ends', () => {
    // PUE: <1.20 review, [1.20,1.40] green, (1.40,1.70] amber, >1.70 red
    assert.equal(st('pue', 1.1999), 'review'); assert.equal(st('pue', 1.20), 'green');
    assert.equal(st('pue', 1.40), 'green'); assert.equal(st('pue', 1.4001), 'amber');
    assert.equal(st('pue', 1.70), 'amber'); assert.equal(st('pue', 1.7001), 'red');
    // CCF: <1 red, [1,1.1) amber, [1.1,1.5] green, (1.5,2] amber, >2 review
    assert.equal(st('ccf', 0.99), 'red'); assert.equal(st('ccf', 1.0), 'amber'); assert.equal(st('ccf', 1.10), 'green');
    assert.equal(st('ccf', 1.50), 'green'); assert.equal(st('ccf', 1.51), 'amber'); assert.equal(st('ccf', 2.0), 'amber'); assert.equal(st('ccf', 2.01), 'review');
    // Max inlet: <=27 green, (27,30] amber, >30 red
    assert.equal(st('maxInlet', 27.0), 'green'); assert.equal(st('maxInlet', 27.01), 'amber'); assert.equal(st('maxInlet', 30.01), 'red');
    // Average inlet: <18 amber, [18,24] green, (24,27] amber, >27 red
    assert.equal(st('avgInlet', 17.9), 'amber'); assert.equal(st('avgInlet', 18), 'green'); assert.equal(st('avgInlet', 24), 'green');
    assert.equal(st('avgInlet', 24.1), 'amber'); assert.equal(st('avgInlet', 27.1), 'red');
    // ΔT: [7,15] green, [5,7) or (15,18] amber, else red
    assert.equal(st('avgDeltaT', 4.9), 'red'); assert.equal(st('avgDeltaT', 5), 'amber'); assert.equal(st('avgDeltaT', 7), 'green');
    assert.equal(st('avgDeltaT', 15), 'green'); assert.equal(st('avgDeltaT', 15.1), 'amber'); assert.equal(st('avgDeltaT', 18.1), 'red');
    // RCI, compliance, adequacy
    assert.equal(st('rci', 95), 'green'); assert.equal(st('rci', 94.9), 'amber'); assert.equal(st('rci', 79.9), 'red');
    assert.equal(st('compliance', 100), 'green'); assert.equal(st('compliance', 95), 'amber'); assert.equal(st('compliance', 89), 'red');
    assert.equal(st('adequacy', 95), 'green'); assert.equal(st('adequacy', 85), 'amber'); assert.equal(st('adequacy', 84.9), 'red');
    // CUE, SHI, recirc, bypass, hotspot, WUE
    assert.equal(st('cue', 0.549), 'green'); assert.equal(st('cue', 0.55), 'amber'); assert.equal(st('cue', 0.70), 'amber'); assert.equal(st('cue', 0.71), 'red');
    assert.equal(st('shi', 0.099), 'green'); assert.equal(st('shi', 0.25), 'amber'); assert.equal(st('shi', 0.26), 'red');
    assert.equal(st('recirc', 4.9), 'green'); assert.equal(st('recirc', 15), 'amber'); assert.equal(st('recirc', 15.1), 'red');
    assert.equal(st('bypass', 9.9), 'green'); assert.equal(st('bypass', 25), 'amber'); assert.equal(st('bypass', 25.1), 'red');
    assert.equal(st('hotspot', 2.9), 'green'); assert.equal(st('hotspot', 6), 'amber'); assert.equal(st('hotspot', 6.1), 'red');
    assert.equal(st('wue', 0.4), 'green'); assert.equal(st('wue', 1.8), 'amber'); assert.equal(st('wue', 1.9), 'red');
    // EER, COP, chiller COP, RTI
    assert.equal(st('eerFan', 35), 'green'); assert.equal(st('eerFan', 20), 'amber'); assert.equal(st('eerFan', 19.9), 'red');
    assert.equal(st('cop', 3), 'green'); assert.equal(st('cop', 2), 'amber'); assert.equal(st('cop', 1.9), 'red');
    assert.equal(st('chillerCop', 5), 'green'); assert.equal(st('chillerCop', 3.8), 'amber'); assert.equal(st('chillerCop', 3.7), 'red');
    assert.equal(st('rti', 90), 'green'); assert.equal(st('rti', 110), 'green'); assert.equal(st('rti', 75), 'amber');
    assert.equal(st('rti', 125), 'amber'); assert.equal(st('rti', 74), 'red'); assert.equal(st('rti', 126), 'red');
    // IT load is informational; non-finite → n/a
    assert.equal(st('itLoad', 90), 'info');
    assert.equal(st('pue', null), 'na'); assert.equal(st('pue', NaN), 'na');
  });

  test('cooling-power status is evaluated on its share of facility power', () => {
    const sim = steadySim({ brain: false, warmupSec: 300 });
    const v = sim.m.values.coolingPower;
    assert.close(v.coolingSharePct, 100 * sim.out.power.coolingKw / sim.out.power.facilityKw, 1e-12);
    assert.equal(v.status, M.bandStatus(v.coolingSharePct, def('coolingPower')));
  });

  test('zero IT load gives N/A (not a fabricated number) for IT-normalised metrics', () => {
    // IT power decays through the 120 s workload lag: P = P0 e^{-t/120}; after
    // 6 h it is ~1e-76 kW, below the 1e-9 kW division guard.
    const s2 = steadySim({ brain: false, warmupSec: 0, setup: s => { s.control('hall.A.utilPct', 0); s.control('hall.B.utilPct', 0); } });
    s2.advance(6 * 3600);
    assert.lessEq(s2.out.power.itKw, 1e-9, 'IT power decayed below epsilon');
    for (const id of ['pue', 'ccf', 'cue']) {
      assert.equal(s2.m.values[id].value, null, id + ' must be N/A');
      assert.ok(s2.m.values[id].reason, id + ' reason');
    }
  });
});

if (require.main === module) require('./harness.js').report();
