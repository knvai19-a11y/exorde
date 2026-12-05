/**
 * EXORDE BRAIN — Metric engine (exactly 20 primary metrics)
 *
 * All metrics are computed from the physics outputs of the current state.
 * The UI only formats these values; it never computes its own versions.
 * Undefined quantities are returned as { value: null, status: 'na', reason }.
 */
(function (root) {
  'use strict';
  if (!root.EXORDE_CONFIG && typeof require === 'function') require('./config.js');
  if (!root.ExordePhysics && typeof require === 'function') require('./physics.js');

  const HALL_IDS = ['A', 'B'];

  /** First band whose [min, max] contains v wins; otherwise `def.otherwise`. */
  function bandStatus(v, def) {
    if (v === null || !Number.isFinite(v)) return 'na';
    for (const b of def.bands) {
      const okMin = b.min === undefined || (b.minExclusive ? v > b.min : v >= b.min);
      const okMax = b.max === undefined || (b.maxExclusive ? v < b.max : v <= b.max);
      if (okMin && okMax) return b.status;
    }
    return def.otherwise;
  }

  function metricDef(cfg, id) {
    const d = cfg.metrics.find(m => m.id === id);
    if (!d) throw new Error('Unknown metric ' + id);
    return d;
  }

  /** Statistics over a set of racks (one hall or the facility). */
  function rackStats(racks, supplyOf, cfg) {
    const n = racks.length;
    let sumIn = 0, maxIn = -Infinity, minIn = Infinity, hottest = null, coldest = null;
    let sumDT = 0, nDT = 0, sumF = 0, sumReq = 0, sumMet = 0, shiNum = 0, shiDen = 0;
    let sumOver = 0, nComp = 0, noFlow = 0;
    const rciP = metricDef(cfg, 'rci').params;
    const compP = metricDef(cfg, 'compliance').params;
    for (const r of racks) {
      sumIn += r.inletC;
      if (r.inletC > maxIn) { maxIn = r.inletC; hottest = r; }
      if (r.inletC < minIn) { minIn = r.inletC; coldest = r; }
      sumF += r.fRecirc;
      // Adequacy: sum min(V_supply,i, V_req,i) / sum V_req,i
      sumReq += r.reqAirflow;
      sumMet += Math.min(r.supplyAirflow, r.reqAirflow);
      // RCI_HI numerator: sum max(0, T_in,i - 27)
      sumOver += Math.max(0, r.inletC - rciP.recommendedMaxC);
      if (r.inletC >= compP.minC && r.inletC <= compP.maxC) nComp++;
      if (r.exhaustC === null) { if (r.loadKw > 0) noFlow++; continue; }
      sumDT += r.exhaustC - r.inletC; nDT++;
      // SHI = sum V_i (T_in,i - T_s) / sum V_i (T_out,i - T_s)
      const Ts = supplyOf(r);
      shiNum += r.rackAirflow * (r.inletC - Ts);
      shiDen += r.rackAirflow * (r.exhaustC - Ts);
    }
    return {
      n, avgInletC: sumIn / n, maxInletC: maxIn, minInletC: minIn, hottest, coldest,
      spreadK: maxIn - minIn, hotspotSpreadK: maxIn - sumIn / n,
      avgDeltaTK: nDT > 0 ? sumDT / nDT : null, nDeltaT: nDT,
      recircPct: 100 * sumF / n,
      adequacyPct: sumReq > 0 ? 100 * sumMet / sumReq : null,
      sumReq, shiNum, shiDen, sumOverK: sumOver, nCompliant: nComp, noFlowRacks: noFlow,
      rciPct: Math.min(100, Math.max(0, 100 * (1 - sumOver / (n * (rciP.allowableMaxC - rciP.recommendedMaxC)))))
    };
  }

  function hallStats(out, id, cfg) {
    const h = out.halls[id];
    const s = rackStats(h.racks, () => h.supplyC, cfg);
    s.bypassPct = h.supplyAirflow > cfg.simulation.epsilonAirflowM3s ? 100 * Math.max(0, 1 - h.ingestedAirflow / h.supplyAirflow) : null;
    s.supplyC = h.supplyC;
    s.returnC = h.returnC;
    s.capacityKw = h.capacityKw;
    s.heatInKw = h.heatInKw;
    s.coilKw = h.coilKw;
    s.coilLimit = h.coilLimit;
    return s;
  }

  function computeMetrics(state, out, cfg) {
    const eps = cfg.simulation.epsilonPowerKw;
    const pw = out.power;
    const halls = {};
    for (const id of HALL_IDS) halls[id] = hallStats(out, id, cfg);
    const allRacks = HALL_IDS.flatMap(id => out.halls[id].racks);
    const supplyByHall = r => out.halls[r.id[0]].supplyC;
    const fac = rackStats(allRacks, supplyByHall, cfg);
    const qAir = out.halls.A.coilKw + out.halls.B.coilKw;            // sensible heat removed by coils
    const vSup = out.halls.A.supplyAirflow + out.halls.B.supplyAirflow;
    const vIng = out.halls.A.ingestedAirflow + out.halls.B.ingestedAirflow;
    const airCapKw = out.halls.A.capacityKw + out.halls.B.capacityKw;
    const p = out.plant;
    const plantCapKw = Math.min(p.transportCapKw, p.chillerCapKw + (p.econ.enabled ? p.econ.availableKw : 0));
    const availKw = Math.min(airCapKw, plantCapKw);

    const v = {};
    const set = (id, value, reason, extra) => {
      const def = metricDef(cfg, id);
      let status;
      if (value === null || !Number.isFinite(value)) { status = 'na'; value = null; }
      else if (def.statusOn && extra && extra[def.statusOn] !== undefined) status = bandStatus(extra[def.statusOn], def);
      else status = bandStatus(value, def);
      v[id] = Object.assign({ value, status, reason: value === null ? reason : null }, extra || {});
    };

    // 1  PUE = P_facility / P_IT
    set('pue', pw.itKw > eps ? pw.facilityKw / pw.itKw : null, 'IT power is zero; PUE undefined');
    if (v.pue.status === 'review') v.pue.reason = 'PUE below 1.20 — unusual, review model inputs';
    // 2  EER_fan = 3.412 Q_air / P_fans
    set('eerFan', pw.fansKw > eps ? cfg.properties.btuPerWh * qAir / pw.fansKw : null, 'No CRAC fan power (all fans stopped)');
    // 3  COP_sys = Q_cooling,delivered / P_cooling
    set('cop', pw.coolingKw > eps ? qAir / pw.coolingKw : null, 'Cooling power is zero');
    // 4  COP_ch = Q_chiller / P_chiller,ss  with P_chiller,ss = Q/COP(T_amb, T_set)
    //    (the actual calculated COP at present conditions). The ratio to the
    //    90 s-lagged electrical power is reported separately because during
    //    load transients it is not a coefficient of performance.
    const pss = p.chillers.reduce((a, c) => a + c.powerTargetKw, 0);
    set('chillerCop', pss > eps && p.chillerKw > eps ? p.chillerKw / pss : null,
      p.nRunning === 0 ? 'No chiller running' : 'Chiller carries no load',
      { instantaneousRatio: pw.chillerKw > eps && p.chillerKw > eps ? p.chillerKw / pw.chillerKw : null, steadyPowerKw: pss });
    // 5  Delta T avg
    set('avgDeltaT', fac.avgDeltaTK, 'No rack has airflow');
    // 6, 7  Inlet avg / max
    set('avgInlet', fac.avgInletC);
    set('maxInlet', fac.maxInletC, null, { rackId: fac.hottest ? fac.hottest.id : null });
    // 8  RCI_HI
    set('rci', fac.rciPct);
    // 9  RTI = 100 dT_avg / dT_design
    set('rti', fac.avgDeltaTK === null ? null : 100 * fac.avgDeltaTK / cfg.equipment.rack.designDeltaTK, 'Rack ΔT undefined');
    // 10 CCF = Q_available / Q_IT
    set('ccf', pw.itKw > eps ? availKw / pw.itKw : null, 'IT load is zero', { airCapacityKw: airCapKw, plantCapacityKw: plantCapKw, availableKw: availKw });
    if (v.ccf.status === 'review') v.ccf.reason = 'CCF above 2.0 — excessive running capacity';
    // 11 CUE = PUE I_grid
    set('cue', v.pue.value === null ? null : v.pue.value * state.controls.gridIntensity, 'PUE undefined');
    // 12 SHI (clamped to its physical range 0..1)
    let shi = null, shiNote = null;
    if (fac.shiDen > cfg.simulation.epsilonTempK) {
      const raw = fac.shiNum / fac.shiDen;
      shi = Math.min(1, Math.max(0, raw));
      if (raw !== shi) shiNote = 'Raw SHI ' + raw.toFixed(4) + ' clamped to physical range [0, 1] (transient inlet below supply)';
    }
    set('shi', shi, 'SHI denominator is zero (no rack temperature rise)');
    if (shiNote) v.shi.reason = shiNote;
    // 13 Recirculation %
    set('recirc', fac.recircPct);
    // 14 Bypass %
    set('bypass', vSup > cfg.simulation.epsilonAirflowM3s ? 100 * Math.max(0, 1 - vIng / vSup) : null, 'No CRAC supply airflow');
    // 15 IT load
    set('itLoad', pw.itKw, null, { criticalKw: out.halls.A.criticalKw + out.halls.B.criticalKw });
    // 16 Cooling power, status on share of facility
    set('coolingPower', pw.coolingKw, null, { coolingSharePct: pw.facilityKw > eps ? 100 * pw.coolingKw / pw.facilityKw : null });
    // 17 Compliance
    set('compliance', 100 * fac.nCompliant / fac.n);
    // 18 WUE = water (L) / IT energy (kWh)
    set('wue', state.energy.itKWh > 1e-12 ? state.energy.waterL / state.energy.itKWh : null, 'No IT energy accumulated yet (t = 0)',
      { waterL: state.energy.waterL });
    // 19 Airflow adequacy
    set('adequacy', fac.adequacyPct, 'No rack airflow requirement (zero IT load)');
    // 20 Hotspot spread
    set('hotspot', fac.hotspotSpreadK);

    return {
      t: state.t, values: v, facility: fac, halls,
      aggregates: { qAirKw: qAir, airCapacityKw: airCapKw, plantCapacityKw: plantCapKw, availableKw: availKw, supplyAirflow: vSup, ingestedAirflow: vIng }
    };
  }

  const api = { computeMetrics, bandStatus, metricDef, rackStats };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ExordeMetrics = api;
})(typeof window !== 'undefined' ? window : globalThis);
