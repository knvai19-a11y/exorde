/**
 * EXORDE BRAIN — Simulation core and scheduler
 *
 * Internal integration step is always cfg.simulation.internalStepSec (1 s).
 * A visible "tick" advances N = interval / 1 s internal steps. The brain is
 * evaluated whenever simulated time is a multiple of the brain interval, so
 * the physical trajectory does not depend on the display interval.
 *
 * Order inside one internal step at time t:
 *   1. brain evaluation (if enabled and t % 5 s == 0, t > 0)
 *   2. rate limiters slew continuous lever commands toward targets
 *   3. outputs = f(state) ; integrate state from t to t + dt
 */
(function (root) {
  'use strict';
  if (typeof require === 'function') {
    if (!root.EXORDE_CONFIG) require('./config.js');
    if (!root.ExordePhysics) require('./physics.js');
    if (!root.ExordeMetrics) require('./metrics.js');
    if (!root.ExordeBrain) require('./brain.js');
    if (!root.ExordeEconomics) require('./economics.js');
  }
  const P = root.ExordePhysics;
  const M = root.ExordeMetrics;
  const B = root.ExordeBrain;
  const HALL_IDS = ['A', 'B'];

  /** Move x toward target by at most maxStep. */
  function slew(x, target, maxStep) {
    const d = target - x;
    if (Math.abs(d) <= maxStep) return target;
    return x + Math.sign(d) * maxStep;
  }

  /**
   * Time-based rate limiting of continuous levers:
   *   |dx| <= rate_per_min * dt / 60
   * L8 uses the shed rate when decreasing and the slower restore rate when
   * increasing.
   */
  function rateLimit(state, cfg, dt) {
    const L = cfg.levers;
    for (const h of HALL_IDS) {
      const c = state.controls.halls[h], tg = state.targets.halls[h];
      c.supplySetC = slew(c.supplySetC, tg.supplySetC, L.L1.ratePerMin * dt / 60);
      c.fanPct = slew(c.fanPct, tg.fanPct, L.L2.ratePerMin * dt / 60);
      c.biasPct = slew(c.biasPct, tg.biasPct, L.L7.ratePerMin * dt / 60);
    }
    const pc = state.controls.plant, pt = state.targets.plant;
    pc.chwSetC = slew(pc.chwSetC, pt.chwSetC, L.L4.ratePerMin * dt / 60);
    const capRate = pt.workloadCapPct < pc.workloadCapPct ? L.L8.shedRatePerMin : L.L8.restoreRatePerMin;
    pc.workloadCapPct = slew(pc.workloadCapPct, pt.workloadCapPct, capRate * dt / 60);
    if (pt.pumpSpeedPct !== undefined && L.L10) {
      pc.pumpSpeedPct = slew(pc.pumpSpeedPct, pt.pumpSpeedPct, L.L10.ratePerMin * dt / 60);
      pc.chwFlowPct = pc.pumpSpeedPct;
    }
  }

  function pushBounded(arr, v, max) {
    arr.push(v);
    while (arr.length > max) arr.shift();
  }

  // ---------------------------------------------------------------------

  class Simulator {
    constructor(cfg) {
      this.cfg = cfg || P.deepClone(root.EXORDE_CONFIG);
      this.intervalSec = this.cfg.simulation.defaultTickIntervalSec;
      this.reset();
    }

    reset() {
      const brainWas = this.bs ? this.bs.enabled : this.cfg.controls.defaults.brainEnabled;
      this.state = P.createInitialState(this.cfg);
      this.bs = B.createBrainState(this.cfg);
      this.bs.enabled = this.cfg.controls.defaults.brainEnabled;
      if (this._keepBrainOnReset) this.bs.enabled = brainWas;
      this.history = [];
      this.sparks = {};
      for (const d of this.cfg.metrics) this.sparks[d.id] = [];
      this.fault = null;
      this.diagLog = [];
      this.refresh();
      this.recordHistory();
    }

    // ---- stepping -------------------------------------------------------

    stepOnce() {
      const cfg = this.cfg, s = this.state, dt = cfg.simulation.internalStepSec;
      if (this.bs.enabled && s.t > 0 && s.t % cfg.simulation.brainIntervalSec === 0) {
        const out = P.computeOutputs(s, cfg);
        const m = M.computeMetrics(s, out, cfg);
        B.evaluate({ state: s, cfg, bs: this.bs, out, m, predict: (k, v) => this.predict(k, v) });
      }
      rateLimit(s, cfg, dt);
      if (root.ExordeEconomics) root.ExordeEconomics.refreshBaseline(s, cfg);
      const out = P.computeOutputs(s, cfg);
      const errs = out.warnings.filter(w => w.level === 'error');
      if (errs.length) {
        this.fault = { t: s.t, errors: errs.map(e => e.msg) };
        return false;
      }
      P.integrate(s, out, cfg, dt);
      this.lastStepOut = out;                        // outputs the last integration used
      const d = s.lastStepDiag;
      const lim = cfg.simulation.energyResidualWarnFraction;
      for (const h of HALL_IDS) if (Math.abs(d.halls[h].normalizedResidual) > lim) this._diag('warn', 'Hall ' + h + ' energy residual ' + d.halls[h].residualKw.toExponential(3) + ' kW at t = ' + d.t);
      if (Math.abs(d.plant.normalizedResidual) > lim) this._diag('warn', 'CHW energy residual ' + d.plant.residualKw.toExponential(3) + ' kW at t = ' + d.t);
      return true;
    }

    /** Advance by a number of simulated seconds (integer number of internal steps). */
    advance(seconds) {
      const n = Math.round(seconds / this.cfg.simulation.internalStepSec);
      for (let k = 0; k < n; k++) {
        if (this.fault) break;
        if (!this.stepOnce()) break;
      }
      this.refresh();
    }

    /** One visible tick at the selected interval. */
    tick() {
      this.advance(this.intervalSec);
      this.recordHistory();
    }

    setIntervalSec(sec) {
      if (!this.cfg.simulation.tickIntervalsSec.includes(sec)) throw new Error('Unsupported interval ' + sec);
      this.intervalSec = sec;
    }

    refresh() {
      const E = root.ExordeEconomics;
      if (E) E.refreshBaseline(this.state, this.cfg);
      this.out = P.computeOutputs(this.state, this.cfg);
      this.m = M.computeMetrics(this.state, this.out, this.cfg);
      this.econ = E ? E.computeEconomics(this.state, this.out, this.cfg) : null;
      this.alarms = B.computeAlarms(this.state, this.out, this.m, this.cfg, this.bs);
      this.diagnostics = this.computeDiagnostics();
    }

    _diag(level, msg) {
      pushBounded(this.diagLog, { t: this.state.t, level, msg }, 200);
    }

    /** Forward model prediction used by the brain (no brain actions inside). */
    predict(leverKey, value) {
      const cfg = this.cfg;
      const s = P.deepClone(this.state);
      B.applyLever(s, leverKey, value, false, cfg);
      const H = cfg.simulation.effectHorizonEvaluations * cfg.simulation.brainIntervalSec;
      const dt = cfg.simulation.internalStepSec;
      for (let k = 0; k < H; k += dt) {
        rateLimit(s, cfg, dt);
        P.integrate(s, P.computeOutputs(s, cfg), cfg, dt);
      }
      const out = P.computeOutputs(s, cfg);
      return { out, m: M.computeMetrics(s, out, cfg) };
    }

    // ---- history ---------------------------------------------------------

    recordHistory() {
      const o = this.out, m = this.m, cfg = this.cfg;
      const max = cfg.simulation.maxChartHistoryPoints;
      const met = {};
      for (const d of cfg.metrics) met[d.id] = m.values[d.id].value;
      pushBounded(this.history, {
        t: this.state.t,
        ambientC: o.ambient.actualC, ambientBaseC: o.ambient.baseC,
        supplyC: { A: o.halls.A.supplyC, B: o.halls.B.supplyC },
        returnC: { A: o.halls.A.returnC, B: o.halls.B.returnC },
        supplySetC: { A: this.state.controls.halls.A.supplySetC, B: this.state.controls.halls.B.supplySetC },
        inlets: { A: o.halls.A.racks.map(r => r.inletC), B: o.halls.B.racks.map(r => r.inletC) },
        power: Object.assign({}, o.power),
        heatLoadKw: o.halls.A.heatInKw + o.halls.B.heatInKw,
        airCapacityKw: m.aggregates.airCapacityKw,
        coilKw: m.aggregates.qAirKw,
        plantCapacityKw: m.aggregates.plantCapacityKw,
        plantLoadKw: o.plant.loadKw,
        chwC: o.plant.chwC, chwSetC: o.plant.chwSetC, chwReturnC: o.plant.returnWaterC,
        metrics: met
      }, max);
      for (const d of cfg.metrics) pushBounded(this.sparks[d.id], met[d.id], cfg.simulation.maxSparklinePoints);
    }

    // ---- brain mode ------------------------------------------------------

    setBrainEnabled(on) {
      const was = this.bs.enabled;
      this.bs.enabled = !!on;
      if (was !== this.bs.enabled) {
        B.logManual(this.bs, this.cfg, this.state, null, 'BRAIN ' + (was ? 'ON' : 'OFF'), 'BRAIN ' + (on ? 'ON' : 'OFF'));
        // Dwell / stability counters restart when the brain is re-enabled.
        for (const k of Object.keys(this.bs.rules)) { this.bs.rules[k].stableCount = 0; this.bs.rules[k].dwellStartT = null; }
        if (!on) this.bs.blocked = [];
      }
      this.refresh();
    }

    releaseManual(leverKey) {
      const keys = leverKey ? [leverKey] : B.LEVER_KEYS;
      for (const k of keys) this.bs.levers[k].manualUntil = null;
      this.refresh();
    }

    // ---- manual controls -------------------------------------------------

    /**
     * Operator control change. `path` examples:
     *   season | overrideActive | overrideC | gridIntensity
     *   hall.A.supplySetC | hall.A.fanPct | hall.A.cracCount | hall.A.damperPct | hall.A.biasPct
     *   hall.A.containment | hall.A.utilPct | hall.A.skew
     *   plant.chwSetC | plant.chillerCount | plant.economizerMode | plant.chwFlowPct
     *   plant.fixedOverheadKw | plant.workloadCapPct
     */
    setControl(path, value) {
      const cfg = this.cfg, s = this.state, C = cfg.controls;
      const parts = path.split('.');
      const num = v => { const x = Number(v); if (!Number.isFinite(x)) throw new Error('Invalid value for ' + path + ': ' + v); return x; };
      const lever = (key, v) => {
        const prev = B.formatLever(key, B.getLever(s, key));
        B.applyLever(s, key, v, true, cfg);
        B.logManual(this.bs, cfg, s, key, prev, B.formatLever(key, B.getLever(s, key)));
      };
      const plain = (label, obj, field, v) => {
        const prev = obj[field];
        obj[field] = v;
        B.logManual(this.bs, cfg, s, null, label + ' ' + prev, label + ' ' + v);
      };
      if (parts[0] === 'hall') {
        const h = parts[1], f = parts[2], hc = s.controls.halls[h];
        if (!hc) throw new Error('Unknown hall ' + h);
        switch (f) {
          case 'supplySetC': return lever('L1:' + h, P.clamp(num(value), C.supplySetpointC.min, C.supplySetpointC.max));
          case 'fanPct': return lever('L2:' + h, P.clamp(num(value), C.fanSpeedPct.min, C.fanSpeedPct.max));
          case 'cracCount': return lever('L3:' + h, P.clamp(Math.round(num(value)), 1, cfg.halls[h].cracInstalled));
          case 'biasPct': return lever('L7:' + h, P.clamp(num(value), C.damperBiasPct.min, C.damperBiasPct.max));
          case 'containment': return lever('L9:' + h, value === 'CLOSED' || value === true ? 'CLOSED' : 'OPEN');
          case 'damperPct': return plain('Hall ' + h + ' damper %', hc, 'damperPct', P.clamp(num(value), C.damperOpeningPct.min, C.damperOpeningPct.max));
          case 'utilPct': return plain('Hall ' + h + ' utilisation %', hc, 'utilPct', P.clamp(num(value), C.utilizationPct.min, C.utilizationPct.max));
          case 'skew': return plain('Hall ' + h + ' skew', hc, 'skew', P.clamp(num(value), C.skew.min, C.skew.max));
        }
      } else if (parts[0] === 'plant') {
        const pc = s.controls.plant;
        switch (parts[1]) {
          case 'chwSetC': return lever('L4', P.clamp(num(value), C.chwSetpointC.min, C.chwSetpointC.max));
          case 'chillerCount': return lever('L5', P.clamp(Math.round(num(value)), cfg.levers.L5.min, cfg.levers.L5.max));
          case 'economizerMode':
            if (!cfg.levers.L6.options.includes(value)) throw new Error('Invalid economizer mode ' + value);
            return lever('L6', { mode: value });
          case 'workloadCapPct': return lever('L8', P.clamp(num(value), C.workloadCapPct.min, C.workloadCapPct.max));
          case 'chwFlowPct':
          case 'pumpSpeedPct': {
            const v = P.clamp(num(value), C.pumpSpeedPct.min, C.pumpSpeedPct.max);
            return lever('L10', v);
          }
          case 'fixedOverheadKw': return plain('Fixed overhead kW', pc, 'fixedOverheadKw', P.clamp(num(value), C.fixedOverheadKw.min, C.fixedOverheadKw.max));
        }
      } else if (parts[0] === 'rack') {
        // rack.A.3.loadKw  → per-rack override
        const h = parts[1], i = Math.round(num(parts[2]));
        if (!s.controls.rackLoadOverrides[h]) throw new Error('Unknown hall ' + h);
        if (parts[3] === 'loadKw') {
          const prev = s.controls.rackLoadOverrides[h][i];
          const v = value === null || value === '' ? null : P.clamp(num(value), 0, cfg.equipment.rack.maxLoadKw);
          s.controls.rackLoadOverrides[h][i] = v;
          B.logManual(this.bs, cfg, s, null, 'Rack ' + h + '-' + String(i + 1).padStart(2, '0') + ' load ' + prev, 'load ' + v);
          return;
        }
      } else {
        const c = s.controls;
        switch (path) {
          case 'season':
            if (!cfg.weather.seasons[value]) throw new Error('Unknown season ' + value);
            return plain('Season', c, 'season', value);
          case 'overrideActive': return plain('Ambient override', c, 'overrideActive', !!value);
          case 'overrideC': return plain('Ambient override °C', c, 'overrideC', P.clamp(num(value), cfg.weather.overrideRangeC.min, cfg.weather.overrideRangeC.max));
          case 'rhOverrideActive': return plain('RH override', c, 'rhOverrideActive', !!value);
          case 'overrideRhPct': return plain('RH override %', c, 'overrideRhPct', P.clamp(num(value), cfg.weather.overrideRhRangePct.min, cfg.weather.overrideRhRangePct.max));
          case 'gridIntensity': return plain('Grid intensity', c, 'gridIntensity', P.clamp(num(value), C.gridIntensity.min, C.gridIntensity.max));
          case 'electricityTariff': return plain('Elec tariff', c, 'electricityTariffUsdPerKWh', P.clamp(num(value), C.electricityTariffUsdPerKWh.min, C.electricityTariffUsdPerKWh.max));
          case 'waterTariff': return plain('Water tariff', c, 'waterTariffUsdPerM3', P.clamp(num(value), C.waterTariffUsdPerM3.min, C.waterTariffUsdPerM3.max));
          case 'densityProfile': {
            for (const h of HALL_IDS) P.applyDensityProfile(s, h, value, cfg);
            B.logManual(this.bs, cfg, s, null, 'density', 'density ' + value);
            return;
          }
        }
      }
      throw new Error('Unknown control ' + path);
    }

    /** Apply a control and refresh derived outputs (no time advance). */
    control(path, value) { this.setControl(path, value); this.refresh(); }

    // ---- events ----------------------------------------------------------

    _event(msg) { B.logManual(this.bs, this.cfg, this.state, null, '—', msg); this.refresh(); }

    injectSpike(k) {
      if (!this.cfg.weather.spikeOptionsK.includes(k)) throw new Error('Unsupported spike ' + k);
      this.state.weather.spikeK += k;
      this._event('Weather spike +' + k + ' K (now ' + this.state.weather.spikeK.toFixed(2) + ' K)');
    }
    clearSpike() { this.state.weather.spikeK = 0; this._event('Weather spike cleared'); }

    failCrac(h, j) {
      const u = this.state.halls[h].cracs[j];
      if (!u || u.failed) return;
      u.failed = true; u.speedPct = 0;              // instantaneous equipment state change
      this._event('CRAC ' + h + (j + 1) + ' FAILED');
    }
    restoreCrac(h, j) {
      const u = this.state.halls[h].cracs[j];
      if (!u || !u.failed) return;
      u.failed = false;                             // fan restarts from 0 through tau = 45 s
      this._event('CRAC ' + h + (j + 1) + ' restored');
    }
    failChiller(k) {
      const c = this.state.plant.chillers[k];
      if (!c || c.failed) return;
      c.failed = true; c.powerKw = 0;
      this._event('Chiller ' + (k + 1) + ' FAILED');
    }
    restoreChiller(k) {
      const c = this.state.plant.chillers[k];
      if (!c || !c.failed) return;
      c.failed = false;
      this._event('Chiller ' + (k + 1) + ' restored');
    }
    forceRack(h, i, on) {
      this.state.controls.forcedRacks[h][i] = !!on;
      this._event('Rack ' + h + '-' + String(i + 1).padStart(2, '0') + (on ? ' forced to 8 kW rated load' : ' force cleared'));
    }
    maintainEquipment() {
      P.performMaintenance(this.state);
      this._event('Maintenance: all equipment health reset to 100 %');
    }
    /** Test fixture / controlled fault: block all air through a rack. */
    blockRackAirflow(h, i, on) {
      this.state.controls.blockedRacks[h][i] = !!on;
      this._event('Rack ' + h + '-' + String(i + 1).padStart(2, '0') + (on ? ' airflow BLOCKED (fault fixture)' : ' airflow unblocked'));
    }

    // ---- diagnostics -----------------------------------------------------

    computeDiagnostics() {
      const cfg = this.cfg, s = this.state, o = this.out, d = s.lastStepDiag;
      const halls = {};
      for (const h of HALL_IDS) {
        const ho = o.halls[h], ea = s.energy.halls[h];
        // Cumulative audit: sum(Q_in dt) - sum(Q_coil dt) - C (T - T0) / 1000   [kJ]
        const storedKJ = cfg.halls[h].thermalCapacitanceJK * (s.halls[h].T - s.halls[h].T0) / 1000;
        const cumResKJ = ea.inKJ - ea.outKJ - storedKJ;
        halls[h] = {
          stepResidualKw: d ? d.halls[h].residualKw : null,
          stepNormalized: d ? d.halls[h].normalizedResidual : null,
          cumulativeResidualKJ: cumResKJ,
          cumulativeNormalized: cumResKJ / Math.max(ea.inKJ + ea.outKJ, 1e-12),
          airflowResidual: ho.airflowResidual,
          supplyAirflow: ho.supplyAirflow, bypassAirflow: ho.bypassAirflow, ingestedAirflow: ho.ingestedAirflow,
          heatLoadKw: ho.heatInKw, itKw: ho.itKw, fanHeatKw: ho.fanHeatKw, envKw: ho.envKw,
          deliveredKw: ho.coilKw, capacityKw: ho.capacityKw, unmetKw: ho.unmetKw,
          installedKw: cfg.halls[h].cracInstalled * cfg.equipment.crac.ratedSensibleKw,
          cracLoadingPct: ho.capacityKw > 0 ? 100 * ho.coilKw / ho.capacityKw : null,
          coilLimit: ho.coilLimit,
          units: ho.units.map(u => ({ id: h + (u.index + 1), enabled: u.enabled, failed: u.failed, speedPct: u.speedPct, airflow: u.airflow, coilKw: u.coilKw, capacityKw: u.capacityKw, fanKw: u.fanKw, limit: u.limit }))
        };
      }
      const p = o.plant, ep = s.energy.plant;
      const storedW = cfg.equipment.plant.loopCapacitanceJK * (s.plant.T - s.plant.T0) / 1000;
      const cumW = ep.inKJ - ep.outKJ - storedW;
      return {
        t: s.t,
        solverStatus: this.fault ? 'FAULT' : 'OK',
        fault: this.fault,
        internalStepSec: cfg.simulation.internalStepSec,
        halls,
        plant: {
          stepResidualKw: d ? d.plant.residualKw : null,
          stepNormalized: d ? d.plant.normalizedResidual : null,
          cumulativeResidualKJ: cumW, cumulativeNormalized: cumW / Math.max(ep.inKJ + ep.outKJ, 1e-12),
          loadKw: p.loadKw, requiredKw: p.requiredKw, chillerKw: p.chillerKw, econKw: p.econ.deliveredKw, unmetKw: p.unmetKw,
          installedKw: cfg.equipment.plant.chillersInstalled * cfg.equipment.plant.chillerRatedKw,
          activeKw: p.chillerCapKw, transportCapKw: p.transportCapKw, econAvailableKw: p.econ.availableKw,
          chillerLoadingPct: p.chillerCapKw > 0 ? 100 * p.chillerKw / p.chillerCapKw : null,
          // Air side -> water side over the last internal step (all terms from that step):
          // coil heat + pump heat = chiller + economizer + loop storage
          airToWaterBalanceKw: d ? (d.plant.coilLoadKw + d.plant.pumpHeatKw) - (d.plant.chillerKw + d.plant.econKw + d.plant.storedKw) : null,
          airCoilsToWaterKw: d ? (d.halls.A.coilKw + d.halls.B.coilKw) - d.plant.coilLoadKw : null,
          chillers: p.chillers.map(c => ({ id: c.index + 1, enabled: c.enabled, failed: c.failed, running: c.running, loadKw: c.loadKw, powerKw: c.powerKw, powerTargetKw: c.powerTargetKw })),
          cop: p.cop,
          condenserC: p.condenserC, wetBulbC: p.wetBulbC, plr: p.plr,
          waterLps: p.water ? p.water.totalLps : 0,
          nPlusOne: p.nPlusOne,
          upsKw: o.power.upsKw
        },
        warnings: o.warnings,
        log: this.diagLog.slice(-30)
      };
    }

    // ---- serialisation ---------------------------------------------------

    snapshot() {
      return P.deepClone({ state: this.state, brain: this.bs, history: this.history, sparks: this.sparks, metrics: this.m.values });
    }
  }

  // ---------------------------------------------------------------------
  // Scheduler: owns pause/resume. Timer functions are injectable for tests.
  // ---------------------------------------------------------------------

  class Scheduler {
    constructor(sim, onTick, timers) {
      this.sim = sim;
      this.onTick = onTick || (() => {});
      this.timers = timers || { set: (f, ms) => setInterval(f, ms), clear: id => clearInterval(id) };
      this.running = false;
      this.handle = null;
    }
    start() {
      if (this.running) return;
      this.running = true;
      this.handle = this.timers.set(() => this.onTimer(), this.sim.cfg.simulation.realtimeTickMs);
    }
    pause() {
      this.running = false;
      if (this.handle !== null) { this.timers.clear(this.handle); this.handle = null; }
    }
    onTimer() {
      if (!this.running) return;                     // paused: no state may change
      this.sim.tick();
      if (this.sim.fault) this.pause();
      this.onTick();
    }
  }

  const api = { Simulator, Scheduler, rateLimit, slew };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ExordeSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
