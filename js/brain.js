/**
 * EXORDE BRAIN — Deterministic rule-based optimisation engine
 *
 * Not AI/ML. Every five simulated seconds the brain:
 *   1. measures the actual effect of earlier actions whose horizon elapsed,
 *   2. updates rule activation with hysteresis / dwell timers,
 *   3. collects proposals from active rules (not in cooldown),
 *   4. resolves conflicts: priority (SAFETY > STABILITY > EFFICIENCY),
 *      then severity, then fixed rule order, then rule id,
 *   5. applies at most one action per lever instance after safety checks,
 *   6. logs every applied action with model-predicted expected effect.
 *
 * Continuous levers (L1, L2, L4, L7, L8) are moved by setting a TARGET; the
 * simulator slews the actuator command toward it at the configured rate.
 * Discrete levers (L3, L5, L6, L9) change immediately, subject to minimum
 * intervals; the physics then responds through its own dynamics.
 */
(function (root) {
  'use strict';
  if (!root.EXORDE_CONFIG && typeof require === 'function') require('./config.js');
  if (!root.ExordePhysics && typeof require === 'function') require('./physics.js');
  if (!root.ExordeMetrics && typeof require === 'function') require('./metrics.js');
  const P = root.ExordePhysics;

  const HALL_IDS = ['A', 'B'];

  // ---------------------------------------------------------------------
  // Lever registry (shared by brain and manual controls)
  // ---------------------------------------------------------------------

  const LEVER_KEYS = ['L1:A', 'L1:B', 'L2:A', 'L2:B', 'L3:A', 'L3:B', 'L4', 'L5', 'L6', 'L7:A', 'L7:B', 'L8', 'L9:A', 'L9:B', 'L10'];

  function parseKey(key) {
    const [lever, hall] = key.split(':');
    return { lever, hall: hall || null };
  }

  function countTrue(a) { let n = 0; for (const x of a) if (x) n++; return n; }

  /** Healthy, not-enabled unit index, lowest index first; -1 if none. */
  function healthyStandby(enabled, failedOf) {
    for (let j = 0; j < enabled.length; j++) if (!enabled[j] && !failedOf(j)) return j;
    return -1;
  }

  /**
   * Set the number of commanded units. Adding prefers healthy standby units
   * (lowest index); removing prefers failed units, then the highest index.
   */
  function setUnitCount(enabled, n, failedOf) {
    n = Math.max(0, Math.min(enabled.length, Math.round(n)));
    let cur = countTrue(enabled);
    while (cur < n) {
      let j = healthyStandby(enabled, failedOf);
      if (j < 0) j = enabled.indexOf(false);
      enabled[j] = true; cur++;
    }
    while (cur > n) {
      let j = -1;
      for (let k = enabled.length - 1; k >= 0; k--) if (enabled[k] && failedOf(k)) { j = k; break; }
      if (j < 0) j = enabled.lastIndexOf(true);
      enabled[j] = false; cur--;
    }
  }

  const CONTINUOUS = {
    L1: { ctl: (s, h) => s.controls.halls[h], tgt: (s, h) => s.targets.halls[h], field: 'supplySetC' },
    L2: { ctl: (s, h) => s.controls.halls[h], tgt: (s, h) => s.targets.halls[h], field: 'fanPct' },
    L4: { ctl: s => s.controls.plant, tgt: s => s.targets.plant, field: 'chwSetC' },
    L7: { ctl: (s, h) => s.controls.halls[h], tgt: (s, h) => s.targets.halls[h], field: 'biasPct' },
    L8: { ctl: s => s.controls.plant, tgt: s => s.targets.plant, field: 'workloadCapPct' },
    L10: { ctl: s => s.controls.plant, tgt: s => s.targets.plant, field: 'pumpSpeedPct' }
  };

  function getLever(state, key) {
    const { lever, hall } = parseKey(key);
    if (CONTINUOUS[lever]) return CONTINUOUS[lever].ctl(state, hall)[CONTINUOUS[lever].field];
    switch (lever) {
      case 'L3': return countTrue(state.controls.halls[hall].cracEnabled);
      case 'L5': return countTrue(state.controls.plant.chillerEnabled);
      case 'L6': return { mode: state.controls.plant.economizerMode, engaged: state.plant.econAuto };
      case 'L9': return state.controls.halls[hall].containmentClosed ? 'CLOSED' : 'OPEN';
    }
    throw new Error('Unknown lever ' + key);
  }

  function getLeverTarget(state, key) {
    const { lever, hall } = parseKey(key);
    if (CONTINUOUS[lever]) return CONTINUOUS[lever].tgt(state, hall)[CONTINUOUS[lever].field];
    return getLever(state, key);
  }

  /**
   * Apply a lever value to a state.
   *   immediate = true  -> command and target both set (manual operator change)
   *   immediate = false -> only the target is set (brain; slewed by rate limiter)
   */
  function applyLever(state, key, value, immediate, cfg) {
    const { lever, hall } = parseKey(key);
    if (CONTINUOUS[lever]) {
      const L = cfg.levers[lever];
      const v = P.clamp(value, L.min, L.max);
      CONTINUOUS[lever].tgt(state, hall)[CONTINUOUS[lever].field] = v;
      if (immediate) CONTINUOUS[lever].ctl(state, hall)[CONTINUOUS[lever].field] = v;
      if (lever === 'L10') {
        // Keep legacy chwFlowPct alias in sync with pump speed
        state.targets.plant.pumpSpeedPct = v;
        if (immediate) { state.controls.plant.pumpSpeedPct = v; state.controls.plant.chwFlowPct = v; }
        else state.controls.plant.chwFlowPct = state.controls.plant.pumpSpeedPct;
      }
      return;
    }
    switch (lever) {
      case 'L3': {
        const hs = state.halls[hall];
        setUnitCount(state.controls.halls[hall].cracEnabled, P.clamp(value, cfg.levers.L3.min, cfg.halls[hall].cracInstalled), j => hs.cracs[j].failed);
        return;
      }
      case 'L5':
        setUnitCount(state.controls.plant.chillerEnabled, P.clamp(value, cfg.levers.L5.min, cfg.levers.L5.max), k => state.plant.chillers[k].failed);
        return;
      case 'L6':
        if (value.mode !== undefined) {
          if (state.controls.plant.economizerMode !== value.mode) state.plant.econAuto = false;
          state.controls.plant.economizerMode = value.mode;
        }
        if (value.engaged !== undefined) state.plant.econAuto = !!value.engaged;
        return;
      case 'L9':
        state.controls.halls[hall].containmentClosed = value === 'CLOSED';
        return;
    }
    throw new Error('Unknown lever ' + key);
  }

  function formatLever(key, v) {
    const { lever } = parseKey(key);
    if (v === null || v === undefined) return '—';
    if (lever === 'L6') return v.mode + (v.mode === 'AUTO' ? (v.engaged ? ' (engaged)' : ' (idle)') : '');
    if (typeof v === 'number') return (Math.round(v * 100) / 100).toString();
    return String(v);
  }

  function leverLabel(key, cfg) {
    const { lever, hall } = parseKey(key);
    return lever + ' ' + cfg.levers[lever].name + (hall ? ' · Hall ' + hall : '');
  }

  // ---------------------------------------------------------------------
  // Tracked quantities for expected / actual effect measurement
  // ---------------------------------------------------------------------

  const TRACK = {
    L1: h => ['hallMaxInlet:' + h, 'hallSupply:' + h, 'pue'],
    L2: h => ['hallFanKw:' + h, 'hallMaxInlet:' + h, 'pue'],
    L3: h => ['hallCapacity:' + h, 'hallMaxInlet:' + h, 'pue'],
    L10: () => ['pue'],
    L4: () => ['chillerPowerKw', 'chwC', 'pue'],
    L5: () => ['chillerCapKw', 'chwC', 'pue'],
    L6: () => ['econKw', 'chillerPowerKw', 'pue'],
    L7: h => ['hallSpread:' + h, 'hallMaxInlet:' + h],
    L8: () => ['itKw', 'facMaxInlet', 'pue'],
    L9: h => ['hallRecirc:' + h, 'hallMaxInlet:' + h]
  };

  const TRACK_META = {
    hallMaxInlet: ['Max inlet', '°C'], hallSupply: ['Supply air', '°C'], hallFanKw: ['Fan power', 'kW'],
    hallCapacity: ['CRAC capacity', 'kW'], hallSpread: ['Inlet spread', 'K'], hallRecirc: ['Recirculation', '%'],
    pue: ['PUE', ''], chillerPowerKw: ['Chiller power', 'kW'], chwC: ['CHW supply', '°C'],
    chillerCapKw: ['Chiller capacity', 'kW'], econKw: ['Economizer duty', 'kW'], itKw: ['IT load', 'kW'],
    facMaxInlet: ['Facility max inlet', '°C']
  };

  function trackValue(key, out, m) {
    const [name, h] = key.split(':');
    switch (name) {
      case 'hallMaxInlet': return m.halls[h].maxInletC;
      case 'hallSupply': return out.halls[h].supplyC;
      case 'hallFanKw': return out.halls[h].fanKw;
      case 'hallCapacity': return out.halls[h].capacityKw;
      case 'hallSpread': return m.halls[h].spreadK;
      case 'hallRecirc': return m.halls[h].recircPct;
      case 'pue': return m.values.pue.value;
      case 'chillerPowerKw': return out.power.chillerKw;
      case 'chwC': return out.plant.chwC;
      case 'chillerCapKw': return out.plant.chillerCapKw;
      case 'econKw': return out.plant.econ.deliveredKw;
      case 'itKw': return out.power.itKw;
      case 'facMaxInlet': return m.facility.maxInletC;
    }
    return null;
  }

  function trackLabel(key) {
    const [name, h] = key.split(':');
    const meta = TRACK_META[name] || [name, ''];
    return { label: meta[0] + (h ? ' (' + h + ')' : ''), unit: meta[1] };
  }

  // ---------------------------------------------------------------------
  // Steady-state predictions used by safety checks (model-derived)
  // ---------------------------------------------------------------------

  /**
   * Hall prediction at a new fan speed (and optional extra unit), holding
   * temperatures, loads and dampers constant:
   *   capacity = sum_j rho c_p V_j dT_max,j
   *   heat     = Q_IT + n 3.2 (N/100)^3 + Q_env
   *   adequacy = sum min(V_alloc,i, V_req,i) / sum V_req,i
   */
  function predictHall(ctx, h, fanPct, extraUnits, biasPct) {
    const { cfg, state, out } = ctx;
    const ho = out.halls[h];
    const hc = state.controls.halls[h];
    const rhoCp = cfg.properties.air.rhoCpKw;
    const nRun = ho.units.filter(u => u.running).length + (extraUnits || 0);
    const V = P.cracAirflow(fanPct, cfg);
    const lim = P.coilMaxDeltaT(V, ho.returnC, out.plant.chwC, cfg);
    const capacityKw = nRun * rhoCp * V * lim.dT;
    const fanKw = nRun * P.fanPowerKw(fanPct, cfg);
    const heatKw = ho.itKw + (cfg.equipment.energyAccounting.fanHeatToAir ? fanKw : 0) + ho.envKw;
    const Vavail = hc.damperPct / 100 * nRun * V;
    const req = ho.racks.map(r => r.reqAirflow);
    const alloc = P.allocateAirflow(Vavail, req, (biasPct === undefined ? hc.biasPct : biasPct) / 100, cfg);
    let sReq = 0, sMet = 0;
    for (let i = 0; i < req.length; i++) { sReq += req[i]; sMet += Math.min(req[i], alloc[i]); }
    return { capacityKw, heatKw, fanKw, adequacyPct: sReq > 0 ? 100 * sMet / sReq : 100, alloc, req };
  }

  /**
   * Static (algebraic) inlet-temperature prediction for a damper bias:
   * T_in,i = T_s + f_i(b) (T_h - T_s), with current loads, hotspot flags and
   * supply/return temperatures.
   */
  function predictInletSpread(ctx, h, biasPct) {
    const { cfg, state, out } = ctx;
    const ho = out.halls[h];
    const hc = state.controls.halls[h];
    const req = ho.racks.map(r => r.reqAirflow);
    const alloc = P.allocateAirflow(ho.availableAirflow, req, biasPct / 100, cfg);
    let mx = -Infinity, mn = Infinity, minRatio = Infinity;
    ho.racks.forEach((r, i) => {
      const mdl = P.rackAirModel(r.loadKw, alloc[i], r.blocked, r.hotspot, hc.containmentClosed, cfg);
      const tin = ho.supplyC + mdl.f * (ho.returnC - ho.supplyC);
      if (tin > mx) mx = tin;
      if (tin < mn) mn = tin;
      if (mdl.Vreq > 0) minRatio = Math.min(minRatio, alloc[i] / mdl.Vreq);
    });
    let sReq = 0, sMet = 0;
    for (let i = 0; i < req.length; i++) { sReq += req[i]; sMet += Math.min(req[i], alloc[i]); }
    return { spreadK: mx - mn, adequacyPct: sReq > 0 ? 100 * sMet / sReq : 100, minRatio };
  }

  /** Bias (grid search, fixed step) minimising predicted inlet spread; ties -> closest to current. */
  function balancedBias(ctx, h, rule) {
    const L = ctx.cfg.levers.L7;
    const cur = ctx.state.controls.halls[h].biasPct;
    let best = null;
    const steps = Math.round((L.max - L.min) / rule.searchStepPct);
    for (let k = 0; k <= steps; k++) {
      const b = L.min + k * rule.searchStepPct;
      const p = predictInletSpread(ctx, h, b);
      if (best === null || p.spreadK < best.spreadK - 1e-9 ||
        (Math.abs(p.spreadK - best.spreadK) <= 1e-9 && Math.abs(b - cur) < Math.abs(best.bias - cur))) {
        best = { bias: b, spreadK: p.spreadK, adequacyPct: p.adequacyPct };
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------
  // Brain state
  // ---------------------------------------------------------------------

  function createBrainState(cfg) {
    const bs = {
      enabled: cfg.controls.defaults.brainEnabled,
      evalCount: 0,
      lastEvalT: null,
      rules: {},
      levers: {},
      log: [],
      nextLogId: 1,
      pending: [],
      decisions: [],
      alarms: [],
      blocked: [],
      priorityState: 'NORMAL'
    };
    for (const r of cfg.brain.rules) {
      const scopes = r.scope === 'hall' ? HALL_IDS : ['plant'];
      for (const sc of scopes) {
        bs.rules[r.id + ':' + sc] = { active: false, since: null, lastActionT: null, stableCount: 0, dwellStartT: null, lastObs: null };
      }
    }
    for (const k of LEVER_KEYS) bs.levers[k] = { lastChangeT: null, manualUntil: null, lastSource: null };
    return bs;
  }

  function ruleScopes(rule) { return rule.scope === 'hall' ? HALL_IDS : ['plant']; }

  // ---------------------------------------------------------------------
  // Rule observation (trigger / clear evaluation)
  // ---------------------------------------------------------------------

  function observe(rule, scope, ctx, rs) {
    const { m, out, state, cfg } = ctx;
    const hs = scope !== 'plant' ? m.halls[scope] : null;
    switch (rule.id) {
      case 'R1': return { trigger: hs.maxInletC > rule.triggerC, clear: hs.maxInletC < rule.clearC, severity: hs.maxInletC - rule.triggerC, values: { 'T_in,max': hs.maxInletC, rack: hs.hottest.id } };
      case 'R2': return { trigger: hs.maxInletC > rule.triggerC, clear: hs.maxInletC < rule.clearC, severity: hs.maxInletC - rule.triggerC, values: { 'T_in,max': hs.maxInletC, rack: hs.hottest.id } };
      case 'R3': {
        const p = out.plant;
        const over = p.chwC > p.chwSetC + rule.overloadK;
        const sat = p.chillerAvailKw <= 0 || p.chillerKw >= rule.saturationFraction * p.chillerAvailKw;
        // Documented extension: loss of all running chiller capacity while the
        // plant carries load triggers immediately instead of waiting for the
        // loop to drift 2 K (~18 min at the loop's thermal mass).
        const econAvail = p.econ.enabled ? p.econ.availableKw : 0;
        const lost = p.chillerAvailKw <= 0 && p.loadKw > econAvail;
        return {
          trigger: (over && sat) || lost,
          clear: p.chwC <= p.chwSetC + rule.clearK && p.chillerAvailKw > 0,
          severity: lost ? Math.max(rule.overloadK, p.chwC - p.chwSetC) : p.chwC - p.chwSetC - rule.overloadK,
          values: { T_CHW: p.chwC, T_CHW_set: p.chwSetC, chillerLoadKw: p.chillerKw, chillerAvailKw: p.chillerAvailKw, unmetKw: p.unmetKw }
        };
      }
      case 'R4': {
        const dT = hs.avgDeltaTK;
        return { trigger: dT !== null && dT < rule.triggerK, clear: dT === null || dT > rule.clearK, severity: dT === null ? 0 : rule.triggerK - dT, values: { 'ΔT_avg': dT } };
      }
      case 'R5': {
        const dT = hs.avgDeltaTK;
        return { trigger: dT !== null && dT > rule.triggerK, clear: dT === null || dT < rule.clearK, severity: dT === null ? 0 : dT - rule.triggerK, values: { 'ΔT_avg': dT, 'Recirc%': hs.recircPct } };
      }
      case 'R6': return { trigger: hs.recircPct > rule.triggerPct, clear: hs.recircPct < rule.clearPct, severity: (hs.recircPct - rule.triggerPct) / 10, values: { 'Recirc%': hs.recircPct } };
      case 'R7': return {
        trigger: hs.avgInletC < rule.avgTriggerC && hs.maxInletC < rule.maxTriggerC,
        clear: hs.avgInletC > rule.avgClearC || hs.maxInletC >= rule.maxTriggerC,
        severity: rule.avgTriggerC - hs.avgInletC, values: { 'T_in,avg': hs.avgInletC, 'T_in,max': hs.maxInletC }
      };
      case 'R8': {
        const p = out.plant;
        const ok = m.facility.maxInletC < rule.maxInletC && !p.overloaded && p.unmetKw <= 0;
        rs.stableCount = ok ? rs.stableCount + 1 : 0;
        return { trigger: ok && rs.stableCount >= rule.stableEvaluations, clear: !ok, severity: 0, values: { 'T_in,max': m.facility.maxInletC, stableEvals: rs.stableCount, T_CHW_set: p.chwSetC } };
      }
      case 'R9': {
        const p = out.plant;
        const one = cfg.equipment.plant.chillerRatedKw;
        const cond = p.nRunning >= 2 && p.chillerKw < rule.triggerFraction * one;
        if (cond) { if (rs.dwellStartT === null) rs.dwellStartT = state.t; } else rs.dwellStartT = null;
        const dwell = rs.dwellStartT === null ? 0 : state.t - rs.dwellStartT;
        return { trigger: cond && dwell >= rule.dwellSec, clear: p.chillerKw > rule.clearFraction * one || p.nRunning < 2, severity: 0, values: { chillerLoadKw: p.chillerKw, dwellSec: dwell, running: p.nRunning } };
      }
      case 'R10': {
        const p = out.plant;
        const one = cfg.equipment.plant.chillerRatedKw;
        const cond = p.loadKw > rule.triggerFraction * one;
        if (cond) { if (rs.dwellStartT === null) rs.dwellStartT = state.t; } else rs.dwellStartT = null;
        const dwell = rs.dwellStartT === null ? 0 : state.t - rs.dwellStartT;
        return { trigger: cond && dwell >= rule.dwellSec, clear: p.loadKw < rule.clearFraction * one, severity: (p.loadKw - rule.triggerFraction * one) / one, values: { plantLoadKw: p.loadKw, dwellSec: dwell } };
      }
      case 'R11': {
        const p = out.plant;
        const auto = p.econ.mode === 'AUTO';
        const minKw = cfg.equipment.economizer.minUsefulKw;
        const tamb = out.ambient.actualC;
        return {
          trigger: auto && tamb < p.returnWaterC - rule.marginTriggerK && p.econ.availableKw >= minKw,
          clear: !auto || tamb >= p.returnWaterC - rule.marginClearK || p.econ.availableKw < minKw,
          severity: 0, values: { T_amb: tamb, T_CHW_return: p.returnWaterC, econAvailableKw: p.econ.availableKw }
        };
      }
      case 'R12': return { trigger: hs.spreadK > rule.spreadTriggerK, clear: hs.spreadK < rule.spreadClearK, severity: hs.spreadK - rule.spreadTriggerK, values: { hottest: hs.hottest.id, coldest: hs.coldest.id, 'spread K': hs.spreadK } };
    }
    throw new Error('No observer for ' + rule.id);
  }

  // ---------------------------------------------------------------------
  // Proposal generation
  // ---------------------------------------------------------------------

  function check(name, pass, detail) { return { name, pass: !!pass, detail }; }

  function propose(rule, scope, ctx, rs, obs, safetyActive) {
    const { state, cfg, out, m } = ctx;
    const props = [];
    const add = (leverKey, to, checks, note, opts) => props.push(Object.assign({
      ruleId: rule.id, scope, leverKey, from: getLever(state, leverKey), to, checks: checks || [], note: note || ''
    }, opts || {}));
    const h = scope;
    const hc = h !== 'plant' ? state.controls.halls[h] : null;
    const L = cfg.levers;
    switch (rule.id) {
      case 'R1': {
        const sup = Math.max(rule.supplyFloorC, hc.supplySetC + rule.supplyStepC);
        if (sup < hc.supplySetC - 1e-9) add('L1:' + h, sup, [check('Supply floor', sup >= rule.supplyFloorC, 'floor ' + rule.supplyFloorC + ' °C')]);
        const fan = Math.min(L.L2.max, hc.fanPct + rule.fanStepPct);
        if (fan > hc.fanPct + 1e-9) add('L2:' + h, fan, [check('Fan max', fan <= L.L2.max, '≤ ' + L.L2.max + ' %')]);
        if (m.halls[h].maxInletC > rule.stageCracAboveC) {
          const hs = state.halls[h];
          const spare = healthyStandby(hc.cracEnabled, j => hs.cracs[j].failed);
          if (spare >= 0) add('L3:' + h, countTrue(hc.cracEnabled) + 1, [check('Healthy standby CRAC', true, 'unit ' + h + (spare + 1))], 'stage standby CRAC', { stageUp: true });
        }
        if (out.halls[h].coilLimit === 'CHW') {
          const chw = Math.max(L.L4.min, state.controls.plant.chwSetC + rule.chwStepC);
          if (chw < state.controls.plant.chwSetC - 1e-9) add('L4', chw, [check('CHW floor', chw >= L.L4.min, '≥ ' + L.L4.min + ' °C'), check('Coil CHW-limited', true, 'Hall ' + h + ' discharge limited by CHW temperature')], 'documented R1 extension');
        }
        break;
      }
      case 'R2': {
        const cap = state.controls.plant.workloadCapPct;
        const nc = Math.max(L.L8.min, cap + rule.shedStepPct);
        if (nc < cap - 1e-9) add('L8', nc, [check('Cap floor', nc >= L.L8.min, '≥ ' + L.L8.min + ' %'), check('Critical load protected', true, 'cap applies to deferrable load only')]);
        const fan = Math.min(L.L2.max, hc.fanPct + rule.fanStepPct);
        if (fan > hc.fanPct + 1e-9) add('L2:' + h, fan, []);
        const sup = Math.max(rule.supplyFloorC, hc.supplySetC + rule.supplyStepC);
        if (sup < hc.supplySetC - 1e-9) add('L1:' + h, sup, [check('Supply floor', true, 'floor ' + rule.supplyFloorC + ' °C')]);
        break;
      }
      case 'R3': {
        const pc = state.controls.plant;
        const spare = healthyStandby(pc.chillerEnabled, k => state.plant.chillers[k].failed);
        if (spare >= 0) add('L5', countTrue(pc.chillerEnabled) + 1, [check('Healthy standby chiller', true, 'chiller ' + (spare + 1))], 'stage standby chiller', { stageUp: true });
        if (pc.economizerMode === 'OFF') add('L6', { mode: 'AUTO' }, [check('Economizer available', true, 'OFF → AUTO; physics decides capacity')]);
        break;
      }
      case 'R4': {
        if (safetyActive) break;
        const fan = Math.max(L.L2.min, hc.fanPct + rule.fanStepPct);
        if (fan < hc.fanPct - 1e-9) {
          const pr = predictHall(ctx, h, fan);
          add('L2:' + h, fan, [
            check('Fan min', fan >= L.L2.min, '≥ ' + L.L2.min + ' %'),
            check('Capacity margin', pr.capacityKw >= (1 + cfg.brain.reductionCapacityMargin) * pr.heatKw, 'predicted ' + pr.capacityKw.toFixed(1) + ' kW vs heat ' + pr.heatKw.toFixed(1) + ' kW'),
            check('Airflow adequacy', pr.adequacyPct >= cfg.brain.reductionMinAdequacyPct, 'predicted ' + pr.adequacyPct.toFixed(1) + ' %')
          ]);
        }
        const r12 = cfg.brain.rules.find(r => r.id === 'R12');
        const bb = balancedBias(ctx, h, r12);
        const diff = bb.bias - hc.biasPct;
        if (Math.abs(diff) > r12.deadbandPct) {
          const nb = hc.biasPct + Math.max(-rule.biasStepPct, Math.min(rule.biasStepPct, diff));
          add('L7:' + h, nb, [check('Bias limit', Math.abs(nb) <= L.L7.max, '±' + L.L7.max + ' %')], 'toward balanced bias ' + bb.bias.toFixed(1) + ' %');
        }
        break;
      }
      case 'R5': {
        const fan = Math.min(L.L2.max, hc.fanPct + rule.fanStepPct);
        if (fan > hc.fanPct + 1e-9) add('L2:' + h, fan, []);
        if (m.halls[h].recircPct > rule.recircCloseAbovePct && !hc.containmentClosed) add('L9:' + h, 'CLOSED', []);
        break;
      }
      case 'R6': {
        if (!hc.containmentClosed) add('L9:' + h, 'CLOSED', []);
        const fan = Math.min(L.L2.max, hc.fanPct + rule.fanStepPct);
        if (fan > hc.fanPct + 1e-9) add('L2:' + h, fan, []);
        break;
      }
      case 'R7': {
        if (safetyActive) break;
        const sup = Math.min(rule.supplyMaxC, hc.supplySetC + rule.supplyStepC);
        const r1 = cfg.brain.rules.find(r => r.id === 'R1');
        if (sup > hc.supplySetC + 1e-9) add('L1:' + h, sup, [
          check('Supply max', sup <= rule.supplyMaxC, '≤ ' + rule.supplyMaxC + ' °C'),
          check('Inlet headroom', m.halls[h].maxInletC + rule.supplyStepC < r1.triggerC, 'T_in,max + step < ' + r1.triggerC + ' °C')
        ]);
        const fan = Math.max(rule.fanMinPct, hc.fanPct + rule.fanStepPct);
        if (fan < hc.fanPct - 1e-9) {
          const pr = predictHall(ctx, h, fan);
          add('L2:' + h, fan, [
            check('Fan min (R7)', fan >= rule.fanMinPct, '≥ ' + rule.fanMinPct + ' %'),
            check('Capacity margin', pr.capacityKw >= (1 + cfg.brain.reductionCapacityMargin) * pr.heatKw, 'predicted ' + pr.capacityKw.toFixed(1) + ' kW vs heat ' + pr.heatKw.toFixed(1) + ' kW'),
            check('Airflow adequacy', pr.adequacyPct >= cfg.brain.reductionMinAdequacyPct, 'predicted ' + pr.adequacyPct.toFixed(1) + ' %')
          ]);
        }
        break;
      }
      case 'R8': {
        if (safetyActive) break;
        const pc = state.controls.plant;
        const chw = Math.min(rule.chwMaxC, pc.chwSetC + rule.chwStepC);
        if (chw > pc.chwSetC + 1e-9) {
          // Coil must still reach its setpoint at the new CHW temperature:
          // eps (T_return - T_chw,new) >= T_return - T_supply,set
          const eps = cfg.equipment.crac.coilEffectiveness;
          const checks = [check('CHW max', chw <= rule.chwMaxC, '≤ ' + rule.chwMaxC + ' °C')];
          for (const id of HALL_IDS) {
            const ho = out.halls[id];
            const need = Math.max(0, ho.returnC - state.controls.halls[id].supplySetC);
            const avail = Math.min(cfg.equipment.crac.maxAirDeltaTK, eps * (ho.returnC - chw));
            checks.push(check('Hall ' + id + ' coil not CHW-limited', avail >= need, 'achievable ΔT ' + avail.toFixed(2) + ' K vs needed ' + need.toFixed(2) + ' K'));
          }
          add('L4', chw, checks);
        }
        break;
      }
      case 'R9': {
        if (safetyActive) break;
        const pc = state.controls.plant;
        const n = countTrue(pc.chillerEnabled);
        if (n > cfg.levers.L5.min) {
          const remainingHealthy = Math.min(n - 1, out.plant.chillers.filter(c => c.running).length);
          const remCap = remainingHealthy * cfg.equipment.plant.chillerRatedKw;
          add('L5', n - 1, [check('Remaining capacity', remCap >= cfg.brain.chillerDestageMargin * out.plant.loadKw, remCap.toFixed(0) + ' kW vs ' + cfg.brain.chillerDestageMargin + ' × ' + out.plant.loadKw.toFixed(1) + ' kW')]);
        }
        break;
      }
      case 'R10': {
        if (safetyActive) break;
        const pc = state.controls.plant;
        const spare = healthyStandby(pc.chillerEnabled, k => state.plant.chillers[k].failed);
        if (spare >= 0) add('L5', countTrue(pc.chillerEnabled) + 1, [check('Healthy standby chiller', true, 'chiller ' + (spare + 1))]);
        break;
      }
      case 'R11': {
        if (safetyActive) break;
        if (!state.plant.econAuto) add('L6', { engaged: true }, [check('Calculated capacity', out.plant.econ.availableKw >= cfg.equipment.economizer.minUsefulKw, out.plant.econ.availableKw.toFixed(1) + ' kW available')]);
        break;
      }
      case 'R12': {
        if (safetyActive) break;
        const bb = balancedBias(ctx, h, rule);
        const diff = bb.bias - hc.biasPct;
        if (Math.abs(diff) > rule.deadbandPct) {
          const nb = hc.biasPct + Math.max(-rule.maxShiftPct, Math.min(rule.maxShiftPct, diff));
          const now = predictInletSpread(ctx, h, hc.biasPct);
          const nxt = predictInletSpread(ctx, h, nb);
          add('L7:' + h, nb, [
            check('Bias limit', Math.abs(nb) <= cfg.levers.L7.max + 1e-9, '±' + cfg.levers.L7.max + ' %'),
            check('Airflow conserved', true, 'allocation normalised to available supply'),
            check('Minimum airflow', nxt.adequacyPct >= Math.min(now.adequacyPct, cfg.brain.reductionMinAdequacyPct) - 1e-9, 'adequacy ' + now.adequacyPct.toFixed(1) + ' → ' + nxt.adequacyPct.toFixed(1) + ' %')
          ], 'balanced bias ' + bb.bias.toFixed(1) + ' %, predicted spread ' + now.spreadK.toFixed(2) + ' → ' + nxt.spreadK.toFixed(2) + ' K');
        }
        break;
      }
    }
    return props;
  }

  /** Proposals generated while a rule is NOT active (restore / disengage). */
  function proposeInactive(rule, scope, ctx, safetyActive) {
    const { state, cfg, m } = ctx;
    const props = [];
    if (rule.id === 'R2' && scope === HALL_IDS[0]) {
      const anyActive = HALL_IDS.some(h => ctx.bs.rules['R2:' + h].active);
      const allCool = HALL_IDS.every(h => m.halls[h].maxInletC < rule.restoreBelowC);
      if (!anyActive && !safetyActive && allCool && state.targets.plant.workloadCapPct < cfg.levers.L8.max - 1e-9) {
        props.push({ ruleId: 'R2', scope: 'plant', leverKey: 'L8', from: getLever(state, 'L8'), to: cfg.levers.L8.max, checks: [check('All halls below restore limit', true, 'T_in,max < ' + rule.restoreBelowC + ' °C')], note: 'restore deferrable workload at ' + cfg.levers.L8.restoreRatePerMin + ' pp/min', rankOverride: cfg.brain.priorities.EFFICIENCY });
      }
    }
    if (rule.id === 'R11' && state.plant.econAuto && state.controls.plant.economizerMode === 'AUTO') {
      props.push({ ruleId: 'R11', scope, leverKey: 'L6', from: getLever(state, 'L6'), to: { engaged: false }, checks: [check('Opportunity cleared', true, 'ambient no longer below return water − margin, or capacity < minimum')], note: 'disengage economizer' });
    }
    return props;
  }

  // ---------------------------------------------------------------------
  // Lever interval constraints
  // ---------------------------------------------------------------------

  function intervalCheck(p, ctx, rule) {
    const { cfg, state, bs } = ctx;
    const { lever } = parseKey(p.leverKey);
    const last = bs.levers[p.leverKey].lastChangeT;
    const since = last === null ? Infinity : state.t - last;
    let need = 0;
    if (lever === 'L3' || lever === 'L5') {
      const up = typeof p.to === 'number' && p.to > p.from;
      need = (rule.priority === 'SAFETY' && up) ? cfg.brain.safetyStageUpMinIntervalSec : cfg.levers[lever].stagingIntervalSec;
    } else if (lever === 'L6') need = cfg.levers.L6.minIntervalSec;
    else if (lever === 'L9') need = cfg.levers.L9.minIntervalSec;
    return check('Minimum interval', since >= need, need ? ('since last change ' + (since === Infinity ? '∞' : since) + ' s, need ' + need + ' s') : 'none');
  }

  // ---------------------------------------------------------------------
  // Evaluation
  // ---------------------------------------------------------------------

  /**
   * ctx = { state, cfg, bs, out, m, predict(leverKey, value) -> {out, m} }
   */
  function evaluate(ctx) {
    const { state, cfg, bs } = ctx;
    const t = state.t;
    bs.evalCount++;
    bs.lastEvalT = t;
    measurePending(ctx);

    const rulesById = {};
    for (const r of cfg.brain.rules) rulesById[r.id] = r;

    // 1. Rule activation with hysteresis
    const observations = [];
    for (const rule of cfg.brain.rules) {
      for (const sc of ruleScopes(rule)) {
        const rs = bs.rules[rule.id + ':' + sc];
        const obs = observe(rule, sc, ctx, rs);
        if (!rs.active && obs.trigger) { rs.active = true; rs.since = t; }
        else if (rs.active && obs.clear) { rs.active = false; rs.since = t; }
        rs.lastObs = obs;
        observations.push({ rule, scope: sc, rs, obs });
      }
    }
    const safetyActive = observations.some(o => o.rs.active && o.rule.priority === 'SAFETY');
    const stabilityActive = observations.some(o => o.rs.active && o.rule.priority === 'STABILITY');
    bs.priorityState = safetyActive ? 'SAFETY' : (stabilityActive ? 'STABILITY' : 'EFFICIENCY');

    // 2. Proposals
    let proposals = [];
    const cooling = [];
    for (const o of observations) {
      const key = o.rule.id + ':' + o.scope;
      const inCooldown = o.rs.lastActionT !== null && t - o.rs.lastActionT < o.rule.cooldownSec;
      if (inCooldown) { if (o.rs.active) cooling.push(key); continue; }
      const ps = o.rs.active ? propose(o.rule, o.scope, ctx, o.rs, o.obs, safetyActive) : proposeInactive(o.rule, o.scope, ctx, safetyActive);
      for (const p of ps) {
        p.rule = o.rule;
        p.rank = p.rankOverride || cfg.brain.priorities[o.rule.priority];
        p.severity = o.obs.severity;
        p.obs = o.obs.values;
        proposals.push(p);
      }
    }
    // 3. Deterministic ordering: rank, severity desc, rule order, rule id
    proposals.sort((a, b) => (a.rank - b.rank) || (b.severity - a.severity) || (a.rule.order - b.rule.order) || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));

    // 4. Claim levers and apply
    const claimed = {};
    const decision = { t, priorityState: bs.priorityState, active: observations.filter(o => o.rs.active).map(o => ({ id: o.rule.id, scope: o.scope, priority: o.rule.priority, values: o.obs.values })), outcomes: [] };
    const actedRules = new Set();
    const newBlocked = [];
    for (const p of proposals) {
      const outcome = { ruleId: p.ruleId, scope: p.scope, leverKey: p.leverKey, from: formatLever(p.leverKey, p.from), to: formatLever(p.leverKey, p.to), priority: p.rule.priority, note: p.note };
      if (claimed[p.leverKey]) { outcome.result = 'SUPPRESSED'; outcome.reason = 'lever already claimed by ' + claimed[p.leverKey] + ' (higher priority / severity / order)'; decision.outcomes.push(outcome); continue; }
      const lv = bs.levers[p.leverKey];
      if (lv.manualUntil !== null && t < lv.manualUntil) {
        outcome.result = 'BLOCKED_MANUAL'; outcome.reason = 'manual override hold until t = ' + lv.manualUntil + ' s';
        decision.outcomes.push(outcome);
        if (p.rule.priority === 'SAFETY') newBlocked.push({ code: 'MANUAL_BLOCK', severity: 'warn', msg: 'Safety rule ' + p.ruleId + ' wanted ' + leverLabel(p.leverKey, cfg) + ' ' + outcome.from + ' → ' + outcome.to + ' but the lever is under manual override.' });
        continue;
      }
      const checks = p.checks.concat([intervalCheck(p, ctx, p.rule)]);
      const failed = checks.filter(c => !c.pass);
      if (failed.length) { outcome.result = 'REJECTED'; outcome.reason = failed.map(c => c.name + ': ' + c.detail).join('; '); decision.outcomes.push(outcome); continue; }
      claimed[p.leverKey] = p.ruleId;
      const entry = applyAndLog(ctx, p, checks);
      outcome.result = 'APPLIED'; outcome.logId = entry.id;
      decision.outcomes.push(outcome);
      actedRules.add(p.ruleId + ':' + p.scope);
    }
    for (const k of actedRules) {
      // Restore proposals are scoped 'plant' but belong to the R2:A rule slot.
      const rs = bs.rules[k] || bs.rules['R2:' + HALL_IDS[0]];
      rs.lastActionT = t;
    }

    // 5. Unresolved safety: rule active, not cooling down, yet nothing applied
    for (const o of observations) {
      if (!o.rs.active || o.rule.priority !== 'SAFETY') continue;
      const key = o.rule.id + ':' + o.scope;
      if (actedRules.has(key) || cooling.includes(key)) continue;
      newBlocked.push({ code: 'SAFETY_UNRESOLVED', severity: 'critical', msg: o.rule.id + ' (' + o.rule.name + ', ' + (o.scope === 'plant' ? 'plant' : 'Hall ' + o.scope) + ') is active but no further corrective action is available — levers at limits, blocked, or equipment exhausted. Physical capacity may be insufficient.' });
    }
    bs.blocked = newBlocked;
    // Record a decision only if something was applied or the set of
    // non-applied outcomes differs from the previous record (avoids storing
    // the same rejection every 5 s).
    const sig = d => d.outcomes.map(o => o.ruleId + o.scope + o.leverKey + o.result + (o.result === 'APPLIED' ? '' : String(o.reason).replace(/[-+]?\d+(\.\d+)?/g, '#'))).join('|');
    const prev = bs.decisions[bs.decisions.length - 1];
    const applied = decision.outcomes.some(o => o.result === 'APPLIED');
    if (decision.outcomes.length && (applied || !prev || sig(prev) !== sig(decision))) {
      bs.decisions.push(decision);
      if (bs.decisions.length > cfg.simulation.maxDecisionRecords) bs.decisions.shift();
    }
    return decision;
  }

  function applyAndLog(ctx, p, checks) {
    const { state, cfg, bs, out, m } = ctx;
    const { lever, hall } = parseKey(p.leverKey);
    const H = cfg.simulation.effectHorizonEvaluations * cfg.simulation.brainIntervalSec;
    const tracked = TRACK[lever](hall);
    // Expected effect: forward simulation of the physics model (no further
    // brain actions, same exogenous inputs) from now to t + H, with the action.
    const pred = ctx.predict(p.leverKey, p.to);
    const expected = tracked.map(k => {
      const now = trackValue(k, out, m);
      const fut = trackValue(k, pred.out, pred.m);
      const tl = trackLabel(k);
      return { key: k, label: tl.label, unit: tl.unit, before: now, predicted: fut, predictedDelta: (now === null || fut === null) ? null : fut - now };
    });
    const analytic = analyticEstimate(ctx, p);
    const fromStr = formatLever(p.leverKey, p.from);
    applyLever(state, p.leverKey, p.to, false, cfg);
    bs.levers[p.leverKey].lastChangeT = state.t;
    bs.levers[p.leverKey].lastSource = 'BRAIN:' + p.ruleId;
    const entry = {
      id: bs.nextLogId++, t: state.t, lever: p.leverKey, leverName: leverLabel(p.leverKey, cfg),
      prev: fromStr, next: formatLever(p.leverKey, getLeverTarget(state, p.leverKey)),
      ruleId: p.ruleId, ruleName: p.rule.name, priority: p.rule.priority,
      trigger: p.obs, safetyChecks: checks, note: p.note,
      expected: { horizonSec: H, tracked: expected, analytic },
      actual: null, status: 'APPLIED'
    };
    pushLog(bs, entry, cfg);
    bs.pending.push({ id: entry.id, dueT: state.t + H, tracked: expected.map(e => ({ key: e.key, before: e.before })) });
    return entry;
  }

  /** Spec analytic steady-state estimates (Part XII.38). */
  function analyticEstimate(ctx, p) {
    const { cfg, out, state } = ctx;
    const { lever, hall } = parseKey(p.leverKey);
    const it = out.power.itKw;
    const res = {};
    if (lever === 'L2') {
      // dP_fan = n 3.2 [(N_new/100)^3 - (N_old/100)^3]
      const n = out.halls[hall].units.filter(u => u.running).length;
      res.dPfanKw = n * (P.fanPowerKw(p.to, cfg) - P.fanPowerKw(p.from, cfg));
      res.formula = 'ΔP_fan = n·3.2[(N_new/100)³ − (N_old/100)³]';
    } else if (lever === 'L3') {
      const sp = state.controls.halls[hall].fanPct;
      res.dPfanKw = (p.to - p.from) * P.fanPowerKw(sp, cfg);
      res.formula = 'ΔP_fan = Δn·3.2(N/100)³ (steady speed)';
    } else if (lever === 'L4') {
      // dP_ch = Q/COP_new - Q/COP_old
      const q = out.plant.chillerKw;
      const a = out.ambient.actualC;
      const c0 = P.chillerCop(a, p.from, cfg), c1 = P.chillerCop(a, p.to, cfg);
      res.dPchillerKw = q / c1 - q / c0;
      res.copOld = c0; res.copNew = c1;
      res.formula = 'ΔP_ch = Q/COP_new − Q/COP_old';
    } else if (lever === 'L5') {
      const pl = cfg.equipment.plant;
      res.dPpumpsKw = (p.to - p.from) * pl.pumpKwPerStage * (pl.pumpFixedFraction + pl.pumpVariableFraction * state.controls.plant.chwFlowPct / 100);
      res.formula = 'ΔP_pumps = ΔN·9(0.3 + 0.7 f_flow)';
    } else if (lever === 'L8') {
      res.formula = 'Deferrable load × Δcap; P_IT follows with τ = 120 s';
    }
    const dP = (res.dPfanKw || 0) + (res.dPchillerKw || 0) + (res.dPpumpsKw || 0);
    if (dP !== 0 && it > cfg.simulation.epsilonPowerKw) { res.dPUE = dP / it; res.formula += ' ; ΔPUE = ΔP/P_IT'; }
    return res;
  }

  function pushLog(bs, entry, cfg) {
    bs.log.push(entry);
    if (bs.log.length > cfg.simulation.maxActionLogEntries) bs.log.shift();
  }

  /** Measure the actual change of tracked quantities after the horizon. */
  function measurePending(ctx) {
    const { state, bs, out, m } = ctx;
    const keep = [];
    for (const pd of bs.pending) {
      if (state.t < pd.dueT) { keep.push(pd); continue; }
      const entry = bs.log.find(e => e.id === pd.id);
      if (!entry) continue;
      entry.actual = {
        measuredAtT: state.t,
        tracked: pd.tracked.map((tk, i) => {
          const now = trackValue(tk.key, out, m);
          const delta = (now === null || tk.before === null) ? null : now - tk.before;
          const exp = entry.expected.tracked[i].predictedDelta;
          return { key: tk.key, value: now, actualDelta: delta, discrepancy: (delta === null || exp === null) ? null : delta - exp };
        })
      };
      entry.status = 'MEASURED';
    }
    bs.pending = keep;
  }

  /** Record a manual (operator) intervention in the action log. */
  function logManual(bs, cfg, state, leverKey, prevStr, nextStr) {
    const entry = {
      id: bs.nextLogId++, t: state.t, lever: leverKey, leverName: leverKey ? leverLabel(leverKey, cfg) : 'operator',
      prev: prevStr, next: nextStr, ruleId: 'MANUAL', ruleName: 'Operator intervention', priority: 'USER',
      trigger: {}, safetyChecks: [], note: leverKey ? 'lever held manual for ' + cfg.brain.manualHoldSec + ' s' : '',
      expected: null, actual: null, status: 'MANUAL'
    };
    pushLog(bs, entry, cfg);
    if (leverKey) {
      bs.levers[leverKey].manualUntil = state.t + cfg.brain.manualHoldSec;
      bs.levers[leverKey].lastChangeT = state.t;
      bs.levers[leverKey].lastSource = 'MANUAL';
    }
    return entry;
  }

  // ---------------------------------------------------------------------
  // Alarms (monitoring; computed whether or not the brain is enabled)
  // ---------------------------------------------------------------------

  function computeAlarms(state, out, m, cfg, bs) {
    const a = [];
    const crit = cfg.alarms.inletCriticalC;
    if (m.facility.maxInletC > crit) a.push({ code: 'INLET_CRITICAL', severity: 'critical', msg: 'T_in,max ' + m.facility.maxInletC.toFixed(2) + ' °C at ' + m.facility.hottest.id + ' exceeds ' + crit + ' °C.' });
    for (const h of HALL_IDS) {
      const ho = out.halls[h];
      if (ho.unmetKw > 1e-6) a.push({ code: 'AIR_CAPACITY', severity: 'critical', msg: 'Hall ' + h + ' heat load ' + ho.heatInKw.toFixed(1) + ' kW exceeds available CRAC capacity ' + ho.capacityKw.toFixed(1) + ' kW (shortfall ' + ho.unmetKw.toFixed(1) + ' kW).' });
      if (!ho.hasSupply) a.push({ code: 'NO_SUPPLY', severity: 'critical', msg: 'Hall ' + h + ' has no CRAC supply airflow.' });
      for (const r of ho.racks) {
        if (r.coolingStatus === 'NO_AIRFLOW') a.push({ code: 'RACK_NO_AIRFLOW', severity: 'critical', msg: r.id + ' has no effective cooling airflow; exhaust temperature undefined, rack in modelled over-temperature failure.' });
        else if (r.exhaustC !== null && r.exhaustC > cfg.alarms.exhaustWarnC) a.push({ code: 'EXHAUST_HIGH', severity: 'warn', msg: r.id + ' exhaust ' + r.exhaustC.toFixed(1) + ' °C.' });
      }
      state.halls[h].cracs.forEach((u, j) => { if (u.failed) a.push({ code: 'CRAC_FAILED', severity: 'warn', msg: 'CRAC ' + h + (j + 1) + ' failed.' }); });
    }
    const p = out.plant;
    if (p.unmetKw > 1e-6) a.push({ code: 'PLANT_OVERLOAD', severity: 'critical', msg: 'CHW plant unmet load ' + p.unmetKw.toFixed(1) + ' kW; chilled water warming.' });
    if (p.nRunning === 0) a.push({ code: 'NO_CHILLER', severity: 'critical', msg: 'No chiller running (staged units failed or none staged).' });
    state.plant.chillers.forEach((c, k) => { if (c.failed) a.push({ code: 'CHILLER_FAILED', severity: 'warn', msg: 'Chiller ' + (k + 1) + ' failed.' }); });
    for (const w of out.warnings) a.push({ code: 'NUMERIC', severity: w.level === 'error' ? 'critical' : 'warn', msg: w.msg });
    if (bs && bs.enabled) for (const b of bs.blocked) a.push(b);
    return a;
  }

  // ---------------------------------------------------------------------
  // Decision explanation (generated strictly from recorded data)
  // ---------------------------------------------------------------------

  function fmtVals(values) {
    return Object.entries(values || {}).map(([k, v]) => k + ' = ' + (typeof v === 'number' ? (Math.round(v * 100) / 100) : v)).join(', ');
  }

  function explainDecision(d, bs, cfg) {
    const rules = {};
    for (const r of cfg.brain.rules) rules[r.id] = r;
    return d.outcomes.map(o => {
      const r = rules[o.ruleId];
      const act = d.active.find(a => a.id === o.ruleId && (a.scope === o.scope || o.scope === 'plant'));
      const entry = o.logId ? bs.log.find(e => e.id === o.logId) : null;
      const lines = [];
      lines.push('Observed: ' + (act ? fmtVals(act.values) : (entry ? fmtVals(entry.trigger) : 'rule inactive (restore/disengage path)')) + '.');
      lines.push('Rule: ' + o.ruleId + ' ' + r.name + ' — trigger "' + r.trigger + '", clear "' + r.clear + '".');
      lines.push('Priority: ' + o.priority + ' (state ' + d.priorityState + '). Conflicts resolved by priority, then severity, then rule order, then rule id.');
      lines.push('Lever: ' + leverLabel(o.leverKey, cfg) + ' ' + o.from + ' → ' + o.to + (o.note ? ' (' + o.note + ')' : '') + '. Result: ' + o.result + (o.reason ? ' — ' + o.reason : '') + '.');
      if (entry && entry.expected) {
        lines.push('Expected (model, +' + entry.expected.horizonSec + ' s): ' + entry.expected.tracked.map(e => e.label + ' ' + fmtDelta(e.predictedDelta, e.unit)).join(', ') +
          (entry.expected.analytic && entry.expected.analytic.formula ? ' | analytic: ' + analyticText(entry.expected.analytic) : '') + '.');
        if (entry.actual) {
          lines.push('Actual (measured at t = ' + entry.actual.measuredAtT + ' s): ' + entry.actual.tracked.map((a, i) => entry.expected.tracked[i].label + ' ' + fmtDelta(a.actualDelta, entry.expected.tracked[i].unit) + ' (discrepancy ' + fmtDelta(a.discrepancy, entry.expected.tracked[i].unit) + ')').join(', ') + '.');
        } else lines.push('Actual: pending until t = ' + (entry.t + entry.expected.horizonSec) + ' s.');
      }
      return { t: d.t, ruleId: o.ruleId, leverKey: o.leverKey, result: o.result, lines };
    });
  }

  function fmtDelta(v, unit) {
    if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
    const s = (v >= 0 ? '+' : '') + (Math.abs(v) < 0.01 && v !== 0 ? v.toExponential(2) : v.toFixed(3));
    return s + (unit ? ' ' + unit : '');
  }

  function analyticText(a) {
    const parts = [];
    if (a.dPfanKw !== undefined) parts.push('ΔP_fan ' + fmtDelta(a.dPfanKw, 'kW'));
    if (a.dPchillerKw !== undefined) parts.push('ΔP_ch ' + fmtDelta(a.dPchillerKw, 'kW') + ' (COP ' + a.copOld.toFixed(2) + '→' + a.copNew.toFixed(2) + ')');
    if (a.dPpumpsKw !== undefined) parts.push('ΔP_pumps ' + fmtDelta(a.dPpumpsKw, 'kW'));
    if (a.dPUE !== undefined) parts.push('ΔPUE ' + fmtDelta(a.dPUE, ''));
    if (!parts.length) parts.push(a.formula);
    return parts.join(', ');
  }

  const api = {
    LEVER_KEYS, parseKey, getLever, getLeverTarget, applyLever, formatLever, leverLabel,
    createBrainState, evaluate, logManual, computeAlarms, explainDecision, analyticText, fmtDelta,
    predictHall, predictInletSpread, balancedBias, trackValue, trackLabel, setUnitCount, healthyStandby, countTrue
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ExordeBrain = api;
})(typeof window !== 'undefined' ? window : globalThis);
