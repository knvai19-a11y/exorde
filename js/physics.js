/**
 * EXORDE BRAIN — Physics engine (reduced-order, deterministic)
 *
 * Structure
 *   computeOutputs(state)  -> every algebraic quantity at the current state
 *                             (airflows, coil duties, rack temperatures,
 *                             plant duties, electrical power). Pure.
 *   integrate(state, out)  -> advances dynamic states by dt (= 1 s) using the
 *                             fluxes in `out` (explicit, energy-conserving).
 *
 * Dynamic states
 *   hall bulk/return air temperature T_h      (energy balance, C_hall)
 *   rack inlet temperature T_in,i             (first-order lag, tau = 180 s)
 *   CRAC fan speed N_j                        (lag, tau = 45 s)
 *   CRAC coil discharge temperature T_dis,j   (lag, tau = 60 s)
 *   rack IT power Q_i                         (lag, tau = 120 s)
 *   chilled-water supply temperature T_chw    (energy balance, C_w)
 *   chiller electrical power P_k              (lag, tau = 90 s)
 *   weather spike dT_spike                    (exponential decay, tau = 1800 s)
 *
 * No randomness; no clamping of temperatures into "nice" ranges.
 */
(function (root) {
  'use strict';
  if (!root.EXORDE_CONFIG && typeof require === 'function') require('./config.js');

  const HALL_IDS = ['A', 'B'];

  // ---------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------

  /**
   * Exact discrete solution of a first-order lag over dt with constant target:
   *   dx/dt = (x_target - x)/tau
   *   x(t+dt) = x + (x_target - x)(1 - e^{-dt/tau})
   */
  function firstOrderLag(x, target, dt, tau) {
    if (!(tau > 0)) return target;
    return x + (target - x) * (1 - Math.exp(-dt / tau));
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function deepClone(o) { return JSON.parse(JSON.stringify(o)); }

  // ---------------------------------------------------------------------
  // Weather
  // ---------------------------------------------------------------------

  /** Simulated hour of day: t_h = (h_start + t/3600) mod 24 */
  function hourOfDay(tSec, cfg) {
    const h = cfg.simulation.startHourOfDay + tSec / 3600;
    return ((h % 24) + 24) % 24;
  }

  /** Seasonal ambient: T = mean + A sin(2*pi*(t_h - phase)/24) */
  function seasonalAmbientC(season, hour, cfg) {
    const s = cfg.weather.seasons[season];
    if (!s) throw new Error('Unknown season ' + season);
    return s.meanC + s.amplitudeK * Math.sin(2 * Math.PI * (hour - s.phaseHours) / 24);
  }

  /** Seasonal RH [%]: RH = meanRH + A_rh sin(2*pi*(t_h - rhPhase)/24), clamped 5..100 */
  function seasonalRhPct(season, hour, cfg) {
    const s = cfg.weather.seasons[season];
    if (!s) throw new Error('Unknown season ' + season);
    const rh = s.meanRhPct + s.rhAmplitudePct * Math.sin(2 * Math.PI * (hour - s.rhPhaseHours) / 24);
    return clamp(rh, 5, 100);
  }

  /**
   * Wet-bulb temperature [°C] from dry-bulb and RH using Stull (2011):
   *   T_wb = T atan(0.151977 (RH+8.313659)^{1/2})
   *        + atan(T+RH) − atan(RH−1.676331)
   *        + 0.00391838 RH^{3/2} atan(0.023101 RH) − 4.686035
   * Valid approximately for RH 5–99 % and T −20…50 °C.
   */
  function wetBulbC(dryBulbC, rhPct) {
    const T = dryBulbC, RH = clamp(rhPct, 5, 99);
    const r = Math.sqrt(RH + 8.313659);
    return T * Math.atan(0.151977 * r)
      + Math.atan(T + RH) - Math.atan(RH - 1.676331)
      + 0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH)
      - 4.686035;
  }

  /** Outdoor state: dry-bulb, RH, wet-bulb, spike. */
  function ambient(state, cfg) {
    const c = state.controls;
    const hour = hourOfDay(state.t, cfg);
    const seasonalC = seasonalAmbientC(c.season, hour, cfg);
    const seasonalRh = seasonalRhPct(c.season, hour, cfg);
    const baseC = c.overrideActive ? c.overrideC : seasonalC;
    const rhPct = c.rhOverrideActive ? c.overrideRhPct : seasonalRh;
    const actualC = baseC + state.weather.spikeK;
    const wbC = wetBulbC(actualC, rhPct);
    return {
      hour, seasonalC, seasonalRhPct: seasonalRh, baseC, rhPct,
      spikeK: state.weather.spikeK, actualC, wetBulbC: wbC
    };
  }

  // ---------------------------------------------------------------------
  // Rack workload
  // ---------------------------------------------------------------------

  /** Normalised rack position x_i = 2i/(n-1) - 1  in [-1, 1] */
  function rackPositions(n) {
    const x = new Array(n);
    for (let i = 0; i < n; i++) x[i] = n > 1 ? (2 * i) / (n - 1) - 1 : 0;
    return x;
  }

  /**
   * Skewed demand distribution with total preserved:
   *   w_i = e^{s x_i},  Q_i = Q_total w_i / sum_j w_j
   * Racks above the rating are capped at Q_max and the excess is re-spread
   * over uncapped racks in proportion to w_i (water-filling), so
   * sum Q_i = Q_total whenever Q_total <= n Q_max and 0 <= Q_i <= Q_max.
   */
  function rackDemandDistribution(n, utilPct, skew, maxKw) {
    const total = n * maxKw * clamp(utilPct, 0, 100) / 100;
    const x = rackPositions(n);
    const w = x.map(xi => Math.exp(skew * xi));
    const q = new Array(n).fill(0);
    const capped = new Array(n).fill(false);
    let remaining = total;
    for (let iter = 0; iter <= n; iter++) {
      let sw = 0;
      for (let i = 0; i < n; i++) if (!capped[i]) sw += w[i];
      if (sw <= 0) break;
      let newlyCapped = false;
      for (let i = 0; i < n; i++) if (!capped[i]) q[i] = remaining * w[i] / sw;
      for (let i = 0; i < n; i++) {
        if (!capped[i] && q[i] > maxKw) { q[i] = maxKw; capped[i] = true; remaining -= maxKw; newlyCapped = true; }
      }
      if (!newlyCapped) break;
    }
    return q;
  }

  /**
   * Rack demand targets including critical/deferrable split and workload cap:
   *   Q_crit,i = c Q_dem,i ; Q_def,i = (1 - c) Q_dem,i
   *   Q_target,i = Q_crit,i + Q_def,i * cap/100
   * A forced rack has Q_dem,i = Q_max.
   */
  function rackTargets(hallId, state, cfg) {
    const hc = state.controls.halls[hallId];
    const n = cfg.halls[hallId].rackCount;
    const maxKw = cfg.equipment.rack.maxLoadKw;
    const c = cfg.equipment.rack.criticalFraction;
    const capFrac = state.controls.plant.workloadCapPct / 100;
    const dem = rackDemandDistribution(n, hc.utilPct, hc.skew, maxKw);
    const forced = state.controls.forcedRacks[hallId];
    const overrides = state.controls.rackLoadOverrides[hallId] || [];
    const demand = [], critical = [], deferrable = [], target = [];
    for (let i = 0; i < n; i++) {
      let d = dem[i];
      if (overrides[i] !== null && overrides[i] !== undefined && Number.isFinite(overrides[i])) {
        d = clamp(overrides[i], 0, maxKw);
      }
      if (forced[i]) d = maxKw;
      demand.push(d);
      critical.push(c * d);
      deferrable.push((1 - c) * d);
      target.push(c * d + (1 - c) * d * capFrac);
    }
    return { demand, critical, deferrable, target };
  }

  // ---------------------------------------------------------------------
  // CRAC fans and coils
  // ---------------------------------------------------------------------

  /** Fan affinity law: P = P_rated (N/100)^3  [kW] */
  function fanPowerKw(speedPct, cfg) {
    const r = speedPct / 100;
    return cfg.equipment.crac.ratedFanPowerKw * r * r * r;
  }

  /** Airflow proportional to speed: V = V_max N/100  [m^3/s] */
  function cracAirflow(speedPct, cfg) {
    return cfg.equipment.crac.maxAirflowM3s * speedPct / 100;
  }

  /**
   * Maximum air-side temperature drop a running CRAC can produce:
   *   dT_max = min( 13 K,                        (specified air-side limit)
   *                 eps (T_return - T_chw),      (coil effectiveness / CHW temp)
   *                 Q_rated / (rho c_p V) )      (rated sensible capacity)
   * Returns the binding constraint as well.
   */
  function coilMaxDeltaT(V, returnC, chwC, cfg) {
    const crac = cfg.equipment.crac;
    const rhoCp = cfg.properties.air.rhoCpKw;
    const eps = cfg.simulation.epsilonAirflowM3s;
    if (V <= eps) return { dT: 0, limit: 'NO_AIRFLOW' };
    const dtAir = crac.maxAirDeltaTK;
    const dtChw = Math.max(0, crac.coilEffectiveness * (returnC - chwC));
    const dtRated = crac.ratedSensibleKw / (rhoCp * V);
    let dT = dtAir, limit = 'AIR_DT';
    if (dtChw < dT) { dT = dtChw; limit = 'CHW'; }
    if (dtRated < dT) { dT = dtRated; limit = 'RATED'; }
    return { dT, limit };
  }

  /**
   * Condenser leaving-water / condensing temperature [°C]:
   *   T_cond = T_wb + approach + range · PLR
   * For air-side economizer drive we still use dry-bulb; for chiller COP we use T_cond.
   */
  function condenserTempC(wetBulbC, plr, cfg) {
    const c = cfg.equipment.plant.condenser;
    return wetBulbC + c.towerApproachK + c.towerRangeK * clamp(plr, 0, 1);
  }

  /**
   * Full-load COP at present condenser and CHW setpoints (illustrative):
   *   COP_fl = COP_r [1 − k_a max(0, T_cond − 25)] [1 + k_w (T_chw,set − 7)]
   */
  function chillerCopFull(condenserC, chwSetC, cfg) {
    const p = cfg.equipment.plant;
    const cop = p.chillerRatedCop *
      (1 - p.copAmbientCoeff * Math.max(0, condenserC - p.copAmbientRefC)) *
      (1 + p.copChwCoeff * (chwSetC - p.copChwRefC));
    return clamp(cop, p.copMin, p.copMax);
  }

  /**
   * Part-load COP via DOE-2 EIR-fPLR:
   *   PLR = Q / Q_avail
   *   EIR_fPLR = a + b PLR + c PLR²
   *   COP = COP_full / EIR_fPLR
   * Below minPlr the machine is treated as cycling at minPlr (penalty applied).
   */
  function chillerCopPartLoad(copFull, plr, cfg) {
    const e = cfg.equipment.plant.partLoadEir;
    const p = Math.max(plr, e.minPlr);
    const eir = e.a + e.b * p + e.c * p * p;
    if (!(eir > 0)) return cfg.equipment.plant.copMin;
    return clamp(copFull / eir, cfg.equipment.plant.copMin, cfg.equipment.plant.copMax);
  }

  /** Back-compat helper: full-load COP using dry-bulb as condenser proxy. */
  function chillerCop(ambientC, chwSetC, cfg) {
    return chillerCopFull(ambientC, chwSetC, cfg);
  }

  /**
   * Cooling-tower water use [L/s] for heat rejected to the atmosphere:
   *   Q_reject [kW] = Q_chiller + P_chiller          (condenser heat)
   *   m_evap [kg/s] = Q_reject / h_fg
   *   m_blow [kg/s] = m_evap / (CoC − 1)
   *   m_drift ≈ driftFraction · m_circ ; m_circ ≈ Q_reject / (c_p · range)
   *   W_total = m_evap + m_blow + m_drift
   */
  function coolingTowerWaterLps(qRejectKw, cfg) {
    if (!(qRejectKw > 0)) return { evapLps: 0, blowLps: 0, driftLps: 0, totalLps: 0 };
    const hfg = cfg.properties.hfgWaterKjPerKg;
    const c = cfg.equipment.plant.condenser;
    const evap = qRejectKw / hfg;                          // kg/s = L/s
    const blow = evap / Math.max(c.cyclesOfConcentration - 1, 0.1);
    const mcpRange = cfg.properties.water.cpKw * Math.max(c.towerRangeK, 1);
    const mCirc = qRejectKw / mcpRange;
    const drift = c.driftFraction * mCirc;
    return { evapLps: evap, blowLps: blow, driftLps: drift, totalLps: evap + blow + drift };
  }

  // ---------------------------------------------------------------------
  // Air distribution inside a hall
  // ---------------------------------------------------------------------

  /**
   * Supply-air allocation to rack faces (conserves airflow):
   *   V_avail = d V_supply                          (d = damper opening)
   *   u_i = (1 - k) mean(V_req) + k V_req,i          (k = demand weight)
   *   w_i = u_i (1 + b x_i)                           (b = balance bias, |b|<=0.15)
   *   V_alloc,i = V_avail w_i / sum_j w_j             -> sum V_alloc = V_avail
   */
  function allocateAirflow(Vavail, Vreq, biasFrac, cfg) {
    const n = Vreq.length;
    const k = cfg.equipment.airDistribution.demandAllocationWeight;
    const x = rackPositions(n);
    let sumReq = 0;
    for (let i = 0; i < n; i++) sumReq += Vreq[i];
    const meanReq = sumReq / n;
    const w = new Array(n);
    let sw = 0;
    for (let i = 0; i < n; i++) {
      const u = sumReq > 0 ? (1 - k) * meanReq + k * Vreq[i] : 1;
      w[i] = u * (1 + biasFrac * x[i]);
      sw += w[i];
    }
    const alloc = new Array(n);
    for (let i = 0; i < n; i++) alloc[i] = sw > 0 ? Vavail * w[i] / sw : 0;
    return alloc;
  }

  /**
   * Rack airflow / recirculation / temperature model.
   *   V_req   = Q / (rho c_p dT_design)
   *   V_rack  = max(0, V_req + phi (V_alloc - V_req))        (phi = compliance)
   *   f_struct = clamp(0.02 + (1 - eta) 0.18 + f_hotspot)
   *   f        = max(f_struct, 1 - V_alloc / V_rack)          (starvation draws hot air)
   *   V_ingested = V_rack (1 - f)  <= V_alloc                  (supply air used)
   *   T_in,target = T_supply + f (T_return - T_supply)
   *   T_out       = T_in + Q / (rho c_p V_rack)
   */
  function rackAirModel(Q, Valloc, blocked, hotspot, containmentClosed, cfg) {
    const rhoCp = cfg.properties.air.rhoCpKw;
    const eps = cfg.simulation.epsilonAirflowM3s;
    const rc = cfg.equipment.recirculation;
    const phi = cfg.equipment.airDistribution.rackFlowCompliance;
    const Vreq = Q / (rhoCp * cfg.equipment.rack.designDeltaTK);
    const eta = containmentClosed ? rc.etaClosed : rc.etaOpen;
    const fStruct = clamp(rc.baseFraction + (1 - eta) * rc.containmentFactor + (hotspot ? rc.hotspotPenalty : 0),
      rc.minFraction, rc.maxFraction);
    const Vrack = blocked ? 0 : Math.max(0, Vreq + phi * (Valloc - Vreq));
    let f, ingested, recirc;
    const hasFlow = Vrack > eps;
    if (hasFlow) {
      f = clamp(Math.max(fStruct, 1 - Valloc / Vrack), 0, 1);
      ingested = Vrack * (1 - f);
      recirc = Vrack * f;
    } else {
      // No air passes through the rack; inlet sensor sees local aisle air.
      f = fStruct; ingested = 0; recirc = 0;
    }
    return { Vreq, Vrack, fStruct, f, ingested, recirc, hasFlow, unusedSupply: Math.max(0, Valloc - ingested) };
  }

  // ---------------------------------------------------------------------
  // Outputs (algebraic) at the current state
  // ---------------------------------------------------------------------

  function computeOutputs(state, cfg) {
    const rhoCp = cfg.properties.air.rhoCpKw;
    const eps = cfg.simulation.epsilonAirflowM3s;
    const plantCfg = cfg.equipment.plant;
    const amb = ambient(state, cfg);
    const chwC = state.plant.T;
    const out = { t: state.t, ambient: amb, halls: {}, plant: null, power: null, warnings: [] };

    // ---- Pass 1: CRAC airflow and unconstrained coil duty per unit -------
    let coilPreTotal = 0;
    for (const id of HALL_IDS) {
      const hcfg = cfg.halls[id];
      const hc = state.controls.halls[id];
      const hs = state.halls[id];
      const Th = hs.T;
      const units = [];
      for (let j = 0; j < hcfg.cracInstalled; j++) {
        const u = hs.cracs[j];
        const enabled = !!hc.cracEnabled[j];
        const speed = u.failed ? 0 : u.speedPct;
        const V = cracAirflow(speed, cfg);
        const health = u.health !== undefined ? u.health : 1;
        const lim = coilMaxDeltaT(V, Th, chwC, cfg);
        const lowerC = Th - lim.dT * health;                        // health derates max ΔT / capacity
        const effC = V > eps ? Math.min(Th, Math.max(u.dischargeC, lowerC)) : Th;
        const Qpre = V > eps ? rhoCp * V * (Th - effC) : 0;          // Q = rho c_p V (T_ret - T_dis)
        const capKw = rhoCp * V * lim.dT * health;                   // available sensible capacity
        const targetC = V > eps ? Math.min(Th, Math.max(hc.supplySetC, lowerC)) : Th;
        const setpointLimited = V > eps && hc.supplySetC < lowerC - 1e-9;
        units.push({
          index: j, enabled, failed: u.failed, running: enabled && !u.failed,
          speedPct: speed, airflow: V, fanKw: u.failed ? 0 : fanPowerKw(speed, cfg),
          maxDeltaTK: lim.dT, limit: setpointLimited ? lim.limit : 'NONE',
          capacityKw: capKw, coilPreKw: Qpre, dischargeEffC: effC, dischargeTargetC: targetC
        });
        coilPreTotal += Qpre;
      }
      out.halls[id] = { units };
    }

    // ---- Water-side transport constraint: sum Q_coil <= m_dot c_p dT_max --
    const flowFrac = (state.controls.plant.pumpSpeedPct !== undefined
      ? state.controls.plant.pumpSpeedPct : state.controls.plant.chwFlowPct) / 100;
    const mdot = plantCfg.nominalChwFlowKgs * flowFrac;
    const mcp = mdot * cfg.properties.water.cpKw;                    // kW/K
    const transportCapKw = mcp * plantCfg.nominalWaterDeltaTK;
    const waterScale = coilPreTotal > transportCapKw && coilPreTotal > 0 ? transportCapKw / coilPreTotal : 1;

    // ---- Pass 2: per hall air distribution, racks, heat balance ----------
    let coilTotal = 0, fansTotal = 0, itTotal = 0;
    for (const id of HALL_IDS) {
      const hcfg = cfg.halls[id];
      const hc = state.controls.halls[id];
      const hs = state.halls[id];
      const ho = out.halls[id];
      const Th = hs.T;
      let Vsup = 0, sumVT = 0, coilKw = 0, fanKw = 0, capKw = 0;
      for (const u of ho.units) {
        u.coilKw = u.coilPreKw * waterScale;
        if (u.airflow > eps) {
          u.dischargeC = Th - u.coilKw / (rhoCp * u.airflow);       // consistent with delivered duty
          if (waterScale < 1 && u.coilPreKw > 0) u.limit = 'WATER_FLOW';
        } else {
          u.dischargeC = null;
        }
        u.capacityKw *= waterScale;
        Vsup += u.airflow;
        if (u.airflow > eps) sumVT += u.airflow * u.dischargeC;
        coilKw += u.coilKw; fanKw += u.fanKw; capKw += u.capacityKw;
      }
      // Mixed supply air: T_s = sum(V_j T_dis,j) / V_supply ; no flow -> no supply stream
      const hasSupply = Vsup > eps;
      const supplyC = hasSupply ? sumVT / Vsup : Th;
      const d = hc.damperPct / 100;
      const Vavail = d * Vsup;
      const Vleak = (1 - d) * Vsup;

      const tg = rackTargets(id, state, cfg);
      const n = hcfg.rackCount;
      const Q = hs.racks.map(r => r.loadKw);
      const VreqArr = Q.map(q => q / (rhoCp * cfg.equipment.rack.designDeltaTK));
      const alloc = allocateAirflow(Vavail, VreqArr, hc.biasPct / 100, cfg);
      const racks = [];
      let itKw = 0, ingestedTotal = 0, unusedTotal = 0;
      for (let i = 0; i < n; i++) {
        const rs = hs.racks[i];
        const blocked = !!state.controls.blockedRacks[id][i];
        const m = rackAirModel(Q[i], alloc[i], blocked, rs.hotspot, hc.containmentClosed, cfg);
        const inletTargetC = supplyC + m.f * (Th - supplyC);
        const exhaustC = m.hasFlow ? rs.inletC + Q[i] / (rhoCp * m.Vrack) : null;
        let coolingStatus = 'OK';
        if (!m.hasFlow) coolingStatus = Q[i] > 0 ? 'NO_AIRFLOW' : 'IDLE_NO_FLOW';
        else if (alloc[i] < m.Vreq * 0.95) coolingStatus = 'STARVED';
        racks.push({
          id: id + '-' + String(i + 1).padStart(2, '0'), index: i,
          loadKw: Q[i], targetKw: tg.target[i], demandKw: tg.demand[i], criticalKw: tg.critical[i],
          forced: !!state.controls.forcedRacks[id][i], blocked,
          reqAirflow: m.Vreq, supplyAirflow: alloc[i], rackAirflow: m.Vrack,
          ingestedAirflow: m.ingested, recircAirflow: m.recirc,
          fStruct: m.fStruct, fRecirc: m.f, hotspot: rs.hotspot,
          inletC: rs.inletC, inletTargetC, exhaustC,
          deltaTK: exhaustC === null ? null : exhaustC - rs.inletC,
          coolingStatus
        });
        itKw += Q[i];
        ingestedTotal += m.ingested;
        unusedTotal += m.unusedSupply;
      }
      const bypassAirflow = Vleak + unusedTotal;
      const envKw = hcfg.envelopeUAKwPerK * (amb.actualC - Th);     // + = heat into hall
      const fanHeatKw = cfg.equipment.energyAccounting.fanHeatToAir ? fanKw : 0;
      const heatInKw = itKw + fanHeatKw + envKw;
      Object.assign(ho, {
        returnC: Th, supplyC, hasSupply, supplyAirflow: Vsup, availableAirflow: Vavail, leakAirflow: Vleak,
        bypassAirflow, ingestedAirflow: ingestedTotal,
        airflowResidual: Vsup - (ingestedTotal + bypassAirflow),
        racks, itKw, fanKw, fanHeatKw, envKw, coilKw, capacityKw: capKw, heatInKw,
        unmetKw: Math.max(0, heatInKw - capKw),
        criticalKw: tg.critical.reduce((a, b) => a + b, 0),
        demandKw: tg.demand.reduce((a, b) => a + b, 0),
        coilLimit: ho.units.reduce((acc, u) => (u.running && u.limit !== 'NONE' ? u.limit : acc), 'NONE')
      });
      coilTotal += coilKw; fansTotal += fanKw; itTotal += itKw;
    }

    // ---- Chilled-water plant ---------------------------------------------
    const pc = state.controls.plant;
    // Pump speed ≡ flow fraction (L10). Prefer pumpSpeedPct; fall back to chwFlowPct.
    const pumpPct = pc.pumpSpeedPct !== undefined ? pc.pumpSpeedPct : pc.chwFlowPct;
    const flowFracPump = pumpPct / 100;
    // Recompute transport with the authoritative pump speed (flowFrac above used
    // the same field when synced; keep local shadow for clarity).
    const mdotP = plantCfg.nominalChwFlowKgs * flowFracPump;
    const mcpP = mdotP * cfg.properties.water.cpKw;
    const transportCapKwP = mcpP * plantCfg.nominalWaterDeltaTK;
    // If pump speed differs from the Pass-1 flowFrac, rescale coils already computed.
    if (Math.abs(flowFracPump - flowFrac) > 1e-12 && coilPreTotal > 0) {
      const newScale = coilPreTotal > transportCapKwP ? transportCapKwP / coilPreTotal : 1;
      const rescale = (waterScale > 0 ? newScale / waterScale : newScale);
      coilTotal = 0;
      for (const id of HALL_IDS) {
        const ho = out.halls[id];
        let ck = 0, ckCap = 0;
        for (const u of ho.units) {
          u.coilKw *= rescale; u.capacityKw *= rescale;
          if (u.airflow > eps) {
            u.dischargeC = ho.returnC - u.coilKw / (cfg.properties.air.rhoCpKw * u.airflow);
            if (newScale < 1 && u.coilPreKw > 0) u.limit = 'WATER_FLOW';
          }
          ck += u.coilKw; ckCap += u.capacityKw;
        }
        ho.coilKw = ck; ho.capacityKw = ckCap;
        ho.unmetKw = Math.max(0, ho.heatInKw - ckCap);
        coilTotal += ck;
      }
    }
    const mdotUse = mdotP, mcpUse = mcpP, transportUse = transportCapKwP, flowUse = flowFracPump;

    const nStaged = pc.chillerEnabled.filter(Boolean).length;
    const pumpsKw = plantCfg.pumpKwPerStage * nStaged * (plantCfg.pumpFixedFraction + plantCfg.pumpVariableFraction * flowUse);
    const pumpHeatKw = cfg.equipment.energyAccounting.pumpHeatToWater ? pumpsKw : 0;
    const returnWaterC = mcpUse > 0 ? chwC + coilTotal / mcpUse : chwC;
    const loadKw = coilTotal + pumpHeatKw;
    const pullKw = plantCfg.loopCapacitanceJK * (chwC - pc.chwSetC) / cfg.timeConstants.chwLoop / 1000;
    const requiredKw = Math.max(0, loadKw + pullKw);

    const ec = cfg.equipment.economizer;
    const econEnabled = pc.economizerMode === 'FORCE' || (pc.economizerMode === 'AUTO' && state.plant.econAuto);
    const driveK = returnWaterC - amb.actualC;
    let econAvailKw = 0;
    if (driveK > ec.minApproachK && mcpUse > 0) {
      econAvailKw = Math.min(ec.ratedCapacityKw, ec.hxEffectiveness * mcpUse * driveK, mcpUse * (driveK - ec.minApproachK), transportUse);
    }
    const econKw = econEnabled ? Math.min(econAvailKw, requiredKw) : 0;
    const econPowerKw = econEnabled ? ec.parasiticEnabledKw + (ec.parasiticMaxKw - ec.parasiticEnabledKw) * econKw / ec.ratedCapacityKw : 0;

    // Healthy running chillers (failed excluded); capacity scaled by health.
    const chillers = [];
    let nRun = 0, healthCapKw = 0;
    for (let k = 0; k < plantCfg.chillersInstalled; k++) {
      const st = state.plant.chillers[k];
      const running = !!pc.chillerEnabled[k] && !st.failed;
      const health = st.health !== undefined ? st.health : 1;
      if (running) { nRun++; healthCapKw += plantCfg.chillerRatedKw * health; }
      chillers.push({
        index: k, enabled: !!pc.chillerEnabled[k], failed: st.failed, running,
        health, runSec: st.runSec || 0, offSec: st.offSec || 0,
        canStart: !st.failed && (st.offSec || 0) >= plantCfg.minOffSec,
        canStop: (st.runSec || 0) >= plantCfg.minRunSec
      });
    }
    const chillerCapKw = healthCapKw;
    const chillerAvailKw = Math.min(chillerCapKw, Math.max(0, transportUse - econKw));
    const chillerKw = Math.min(chillerAvailKw, Math.max(0, requiredKw - econKw));
    const plr = chillerAvailKw > 0 ? chillerKw / chillerAvailKw : 0;
    const tCond = condenserTempC(amb.wetBulbC, plr, cfg);
    const copFull = chillerCopFull(tCond, pc.chwSetC, cfg);
    // Health-weighted COP: each running machine's COP *= (copFloor + (1-copFloor)*health)
    let copWeighted = copFull, healthSum = 0;
    if (nRun > 0) {
      let num = 0;
      for (const ch of chillers) if (ch.running) {
        const f = plantCfg.copHealthFloor + (1 - plantCfg.copHealthFloor) * ch.health;
        num += chillerCopPartLoad(copFull * f, plr, cfg); healthSum += ch.health;
      }
      copWeighted = num / nRun;
    } else {
      copWeighted = chillerCopPartLoad(copFull, Math.max(plr, plantCfg.partLoadEir.minPlr), cfg);
    }
    const cop = copWeighted;

    let chillerPowerKw = 0;
    for (const ch of chillers) {
      ch.loadKw = ch.running ? chillerKw / nRun : 0;
      ch.powerTargetKw = ch.running && cop > 0 ? ch.loadKw / cop : 0;
      ch.powerKw = ch.failed ? 0 : state.plant.chillers[ch.index].powerKw;
      chillerPowerKw += ch.powerKw;
      ch.ratedAvailKw = ch.running ? plantCfg.chillerRatedKw * ch.health : 0;
    }
    // Condenser heat rejection and tower water
    const qRejectKw = chillerKw + chillerPowerKw;
    const water = coolingTowerWaterLps(qRejectKw, cfg);

    // N+1: capacity with the largest healthy running unit offline
    let largest = 0;
    for (const ch of chillers) if (ch.running) largest = Math.max(largest, plantCfg.chillerRatedKw * ch.health);
    const nPlusOneCapKw = Math.max(0, chillerCapKw - largest);
    const designLoad = plantCfg.nPlusOneDesignLoadKw;
    const nPlusOneMargin = designLoad > 0 ? nPlusOneCapKw / designLoad : null;

    const netToWaterKw = loadKw - econKw - chillerKw;
    out.plant = {
      chwC, chwSetC: pc.chwSetC, flowKgs: mdotUse, mcp: mcpUse, returnWaterC, coilLoadKw: coilTotal, pumpHeatKw, loadKw,
      pullKw, requiredKw, transportCapKw: transportUse, waterScale, pumpSpeedPct: pumpPct,
      condenserC: tCond, wetBulbC: amb.wetBulbC, plr, copFull,
      econ: { mode: pc.economizerMode, enabled: econEnabled, autoEngaged: state.plant.econAuto, driveK, availableKw: econAvailKw, deliveredKw: econKw, powerKw: econPowerKw },
      chillers, nStaged, nRunning: nRun, chillerCapKw, chillerAvailKw, chillerKw, chillerPowerKw, cop,
      unmetKw: Math.max(0, requiredKw - econKw - chillerKw),
      saturated: chillerAvailKw <= 0 || chillerKw >= chillerAvailKw - 1e-9,
      overloaded: requiredKw - econKw - chillerKw > 1e-6,
      netToWaterKw,
      water, qRejectKw,
      nPlusOne: { capKw: nPlusOneCapKw, designLoadKw: designLoad, margin: nPlusOneMargin, ok: nPlusOneMargin !== null && nPlusOneMargin >= 1.0 }
    };

    // ---- Electrical power ------------------------------------------------
    // P_ups = P_IT (1/η − 1); remaining proportional overhead + fixed
    const upsEta = cfg.equipment.electrical.upsEfficiency;
    const upsKw = itTotal * (1 / upsEta - 1);
    const otherOverheadKw = cfg.equipment.electrical.itProportionalOverhead * itTotal + pc.fixedOverheadKw;
    const overheadKw = upsKw + otherOverheadKw;
    const coolingKw = fansTotal + chillerPowerKw + pumpsKw + econPowerKw;
    out.power = {
      itKw: itTotal, fansKw: fansTotal, chillerKw: chillerPowerKw, pumpsKw, econKw: econPowerKw,
      coolingKw, upsKw, otherOverheadKw, overheadKw,
      facilityKw: itTotal + coolingKw + overheadKw
    };
    validateOutputs(out, cfg);
    return out;
  }

  /** Finite-number and plausibility checks. Values are never altered. */
  function validateOutputs(out, cfg) {
    const pr = cfg.simulation.plausibleTempC;
    const check = (label, v) => {
      if (v === null) return;
      if (!Number.isFinite(v)) out.warnings.push({ level: 'error', msg: label + ' is not finite (' + v + ')' });
      else if (v < pr.min || v > pr.max) out.warnings.push({ level: 'warn', msg: label + ' = ' + v.toFixed(2) + ' °C outside plausible range' });
    };
    for (const id of HALL_IDS) {
      const h = out.halls[id];
      check('Hall ' + id + ' return', h.returnC);
      check('Hall ' + id + ' supply', h.supplyC);
      for (const r of h.racks) { check(r.id + ' inlet', r.inletC); check(r.id + ' exhaust', r.exhaustC); }
    }
    check('CHW supply', out.plant.chwC);
    for (const k of Object.keys(out.power)) {
      if (!Number.isFinite(out.power[k])) out.warnings.push({ level: 'error', msg: 'Power ' + k + ' not finite' });
    }
  }

  // ---------------------------------------------------------------------
  // Integration (one fixed step)
  // ---------------------------------------------------------------------

  function integrate(state, out, cfg, dt) {
    const tc = cfg.timeConstants;
    const rc = cfg.equipment.recirculation;
    const diag = { t: state.t, halls: {}, plant: null };

    // Weather spike: dT_spike(t+dt) = dT_spike(t) e^{-dt/tau}
    state.weather.spikeK *= Math.exp(-dt / tc.weatherSpikeDecay);

    for (const id of HALL_IDS) {
      const hs = state.halls[id];
      const ho = out.halls[id];
      const hc = state.controls.halls[id];
      const hcfg = cfg.halls[id];

      // Rack power -> target (tau = 120 s)
      for (let i = 0; i < hs.racks.length; i++) {
        hs.racks[i].loadKw = firstOrderLag(hs.racks[i].loadKw, ho.racks[i].targetKw, dt, tc.workloadChanges);
      }
      // CRAC fans and coils
      for (let j = 0; j < hs.cracs.length; j++) {
        const u = hs.cracs[j];
        const uo = ho.units[j];
        if (u.failed) {
          u.speedPct = 0;                                           // instantaneous failure
        } else {
          const cmd = hc.cracEnabled[j] ? hc.fanPct : 0;
          u.speedPct = firstOrderLag(u.speedPct, cmd, dt, tc.cracFanAirflow);
        }
        const base = uo.dischargeC === null ? hs.T : uo.dischargeC;
        u.dischargeC = firstOrderLag(base, uo.dischargeTargetC, dt, tc.coilDischargeTemp);
      }
      // Rack inlet (local aisle air) -> mixing target (tau = 180 s), hotspot latch
      for (let i = 0; i < hs.racks.length; i++) {
        const r = hs.racks[i];
        r.inletC = firstOrderLag(r.inletC, ho.racks[i].inletTargetC, dt, tc.hallAir);
        if (!r.hotspot && r.inletC > rc.hotspotOnC) r.hotspot = true;
        else if (r.hotspot && r.inletC < rc.hotspotOffC) r.hotspot = false;
      }
      // Hall energy balance: C dT/dt = 1000 (Q_IT + Q_fan + Q_env - Q_coil)   [W]
      const C = hcfg.thermalCapacitanceJK;
      const netKw = ho.heatInKw - ho.coilKw;
      const Told = hs.T;
      hs.T = Told + dt * 1000 * netKw / C;
      const storedKw = C * (hs.T - Told) / (1000 * dt);
      const residualKw = ho.itKw + ho.fanHeatKw + ho.envKw - ho.coilKw - storedKw;
      const scale = Math.max(Math.abs(ho.itKw) + Math.abs(ho.fanHeatKw) + Math.abs(ho.envKw) + Math.abs(ho.coilKw), 1e-12);
      diag.halls[id] = { itKw: ho.itKw, fanPowerKw: ho.fanKw, fanHeatKw: ho.fanHeatKw, envKw: ho.envKw, coilKw: ho.coilKw, netKw, storedKw, residualKw, normalizedResidual: residualKw / scale };
      const ea = state.energy.halls[id];
      ea.inKJ += ho.heatInKw * dt;
      ea.outKJ += ho.coilKw * dt;
    }

    // CHW loop: C_w dT/dt = 1000 (Q_coils + Q_pump - Q_econ - Q_chiller)
    const p = out.plant;
    const Cw = cfg.equipment.plant.loopCapacitanceJK;
    const Twold = state.plant.T;
    state.plant.T = Twold + dt * 1000 * p.netToWaterKw / Cw;
    const storedW = Cw * (state.plant.T - Twold) / (1000 * dt);
    const resW = p.coilLoadKw + p.pumpHeatKw - p.econ.deliveredKw - p.chillerKw - storedW;
    diag.plant = {
      coilLoadKw: p.coilLoadKw, pumpPowerKw: out.power.pumpsKw, pumpHeatKw: p.pumpHeatKw, econKw: p.econ.deliveredKw, chillerKw: p.chillerKw,
      storedKw: storedW, residualKw: resW, normalizedResidual: resW / Math.max(p.loadKw + p.econ.deliveredKw + p.chillerKw, 1e-12)
    };
    state.energy.plant.inKJ += p.loadKw * dt;
    state.energy.plant.outKJ += (p.econ.deliveredKw + p.chillerKw) * dt;

    const plantCfg = cfg.equipment.plant;
    for (const ch of p.chillers) {
      const cs = state.plant.chillers[ch.index];
      cs.powerKw = cs.failed ? 0 : firstOrderLag(cs.powerKw, ch.powerTargetKw, dt, tc.chillerPower);
      // Short-cycle timers and degradation while commanded running and healthy
      if (cs.failed || !ch.enabled) {
        cs.runSec = 0;
        cs.offSec = (cs.offSec || 0) + dt;
      } else if (ch.running) {
        cs.runSec = (cs.runSec || 0) + dt;
        cs.offSec = 0;
        // d(health)/dt = −k / 3600   [1/s]
        const k = plantCfg.degradationPerRunningHour / 3600;
        cs.health = Math.max(plantCfg.healthFloor, (cs.health !== undefined ? cs.health : 1) - k * dt);
      } else {
        // Enabled but not running (waiting min-off or staged off)
        cs.runSec = 0;
        cs.offSec = (cs.offSec || 0) + dt;
      }
    }
    // CRAC degradation while running
    for (const id of HALL_IDS) {
      const ho = out.halls[id];
      state.halls[id].cracs.forEach((u, j) => {
        const uo = ho.units[j];
        if (u.failed) { u.runSec = 0; u.offSec = (u.offSec || 0) + dt; return; }
        if (uo.running) {
          u.runSec = (u.runSec || 0) + dt; u.offSec = 0;
          const k = plantCfg.degradationPerRunningHour / 3600;
          u.health = Math.max(plantCfg.healthFloor, (u.health !== undefined ? u.health : 1) - k * dt);
        } else {
          u.runSec = 0; u.offSec = (u.offSec || 0) + dt;
        }
      });
    }

    // Energy / water / carbon / cost accumulators
    const e = state.energy;
    const pw = out.power;
    const h = dt / 3600;
    e.itKWh += pw.itKw * h;
    e.facilityKWh += pw.facilityKw * h;
    e.coolingKWh += pw.coolingKw * h;
    e.fansKWh += pw.fansKw * h;
    e.chillerKWh += pw.chillerKw * h;
    e.pumpsKWh += pw.pumpsKw * h;
    e.econKWh += pw.econKw * h;
    e.overheadKWh += pw.overheadKw * h;
    e.upsKWh = (e.upsKWh || 0) + (pw.upsKw || 0) * h;
    e.carbonKg += pw.facilityKw * h * state.controls.gridIntensity;
    // Water: cooling tower [L] = totalLps * dt
    const dWater = (p.water ? p.water.totalLps : 0) * dt;
    e.waterL += dWater;
    e.waterEvapL = (e.waterEvapL || 0) + (p.water ? p.water.evapLps : 0) * dt;
    e.waterBlowL = (e.waterBlowL || 0) + (p.water ? p.water.blowLps : 0) * dt;
    // Costs [$]
    const tarE = state.controls.electricityTariffUsdPerKWh;
    const tarW = state.controls.waterTariffUsdPerM3;
    e.elecCostUsd = (e.elecCostUsd || 0) + pw.facilityKw * h * tarE;
    e.waterCostUsd = (e.waterCostUsd || 0) + (dWater / 1000) * tarW;
    // Maintenance: running CRAC + chiller hours
    let runEq = 0;
    for (const ch of p.chillers) if (ch.running) runEq++;
    for (const id of HALL_IDS) for (const u of out.halls[id].units) if (u.running) runEq++;
    e.maintCostUsd = (e.maintCostUsd || 0) + runEq * h * cfg.equipment.electrical.maintenanceUsdPerRunningHour;
    e.opexUsd = e.elecCostUsd + e.waterCostUsd + e.maintCostUsd;
    e.coolingDeliveredKWh += (out.halls.A.coilKw + out.halls.B.coilKw) * h;
    // Baseline twin: same exogenous weather/IT demand path under frozen baseline controls
    if (state.baseline && state.baseline.powerKw != null) {
      e.baselineFacilityKWh = (e.baselineFacilityKWh || 0) + state.baseline.powerKw * h;
      e.baselineElecCostUsd = (e.baselineElecCostUsd || 0) + state.baseline.powerKw * h * tarE;
      e.baselineWaterL = (e.baselineWaterL || 0) + (state.baseline.waterLps || 0) * dt;
      e.baselineWaterCostUsd = (e.baselineWaterCostUsd || 0) + ((state.baseline.waterLps || 0) * dt / 1000) * tarW;
      e.baselineMaintCostUsd = (e.baselineMaintCostUsd || 0) + (state.baseline.runEq || 0) * h * cfg.equipment.electrical.maintenanceUsdPerRunningHour;
      e.baselineOpexUsd = e.baselineElecCostUsd + e.baselineWaterCostUsd + e.baselineMaintCostUsd;
    }

    state.t += dt;
    state.lastStepDiag = diag;
    return diag;
  }

  // ---------------------------------------------------------------------
  // Initial state
  // ---------------------------------------------------------------------

  function createInitialState(cfg) {
    const d = cfg.controls.defaults;
    const state = {
      t: 0,
      weather: { spikeK: 0 },
      controls: {
        season: d.season,
        overrideActive: cfg.weather.defaultOverrideActive,
        overrideC: cfg.weather.defaultOverrideC,
        rhOverrideActive: cfg.weather.defaultRhOverrideActive,
        overrideRhPct: cfg.weather.defaultOverrideRhPct,
        gridIntensity: d.gridIntensity,
        electricityTariffUsdPerKWh: d.electricityTariffUsdPerKWh,
        waterTariffUsdPerM3: d.waterTariffUsdPerM3,
        densityProfile: d.densityProfile,
        halls: {},
        plant: {
          chwSetC: d.chwSetpointC,
          chillerEnabled: Array.from({ length: cfg.equipment.plant.chillersInstalled }, (_, k) => k < d.chillersRunning),
          economizerMode: d.economizerMode,
          pumpSpeedPct: d.pumpSpeedPct,
          chwFlowPct: d.pumpSpeedPct,   // kept in sync with pump speed
          fixedOverheadKw: d.fixedOverheadKw,
          workloadCapPct: d.workloadCapPct
        },
        forcedRacks: {},
        blockedRacks: {},
        rackLoadOverrides: {}
      },
      targets: { halls: {}, plant: { chwSetC: d.chwSetpointC, workloadCapPct: d.workloadCapPct, pumpSpeedPct: d.pumpSpeedPct } },
      halls: {},
      plant: {
        T: cfg.equipment.plant.initialChwC,
        econAuto: false,
        chillers: Array.from({ length: cfg.equipment.plant.chillersInstalled }, () => ({
          failed: false, powerKw: 0, health: 1, runSec: 0, offSec: cfg.equipment.plant.minOffSec
        }))
      },
      energy: {
        itKWh: 0, facilityKWh: 0, coolingKWh: 0, fansKWh: 0, chillerKWh: 0, pumpsKWh: 0, econKWh: 0,
        overheadKWh: 0, upsKWh: 0, carbonKg: 0, waterL: 0, waterEvapL: 0, waterBlowL: 0,
        coolingDeliveredKWh: 0,
        elecCostUsd: 0, waterCostUsd: 0, maintCostUsd: 0, opexUsd: 0,
        baselineFacilityKWh: 0, baselineElecCostUsd: 0, baselineWaterL: 0, baselineWaterCostUsd: 0, baselineMaintCostUsd: 0, baselineOpexUsd: 0,
        halls: {}, plant: { inKJ: 0, outKJ: 0 }
      },
      baseline: { controls: null, powerKw: null, waterLps: 0 },
      lastStepDiag: null
    };
    for (const id of HALL_IDS) {
      const h = cfg.halls[id];
      const hd = h.defaults;
      state.controls.halls[id] = {
        supplySetC: hd.supplySetpointC,
        fanPct: hd.fanSpeedPct,
        cracEnabled: Array.from({ length: h.cracInstalled }, (_, j) => j < hd.cracRunning),
        damperPct: hd.damperOpeningPct,
        biasPct: hd.damperBiasPct,
        containmentClosed: hd.containmentClosed,
        utilPct: hd.utilizationPct,
        skew: hd.skew
      };
      state.targets.halls[id] = { supplySetC: hd.supplySetpointC, fanPct: hd.fanSpeedPct, biasPct: hd.damperBiasPct };
      state.controls.forcedRacks[id] = new Array(h.rackCount).fill(false);
      state.controls.blockedRacks[id] = new Array(h.rackCount).fill(false);
      state.controls.rackLoadOverrides[id] = new Array(h.rackCount).fill(null);
      state.halls[id] = {
        T: h.initialHallTempC,
        T0: h.initialHallTempC,
        cracs: Array.from({ length: h.cracInstalled }, (_, j) => ({
          failed: false, speedPct: j < hd.cracRunning ? hd.fanSpeedPct : 0, dischargeC: hd.supplySetpointC,
          health: 1, runSec: j < hd.cracRunning ? cfg.equipment.plant.minRunSec : 0,
          offSec: j < hd.cracRunning ? 0 : cfg.equipment.plant.minOffSec
        })),
        racks: Array.from({ length: h.rackCount }, () => ({ loadKw: 0, inletC: hd.supplySetpointC, hotspot: false }))
      };
      state.energy.halls[id] = { inKJ: 0, outKJ: 0 };
    }
    state.plant.T0 = state.plant.T;
    // Consistent initialisation: equipment lag states start at the targets
    // implied by the initial temperatures and commands.
    let out = computeOutputs(state, cfg);
    for (const id of HALL_IDS) {
      state.halls[id].racks.forEach((r, i) => { r.loadKw = out.halls[id].racks[i].targetKw; });
    }
    out = computeOutputs(state, cfg);
    for (const id of HALL_IDS) {
      state.halls[id].cracs.forEach((u, j) => { u.dischargeC = out.halls[id].units[j].dischargeTargetC; });
    }
    out = computeOutputs(state, cfg);
    for (const id of HALL_IDS) {
      state.halls[id].racks.forEach((r, i) => { r.inletC = out.halls[id].racks[i].inletTargetC; });
    }
    out = computeOutputs(state, cfg);
    out.plant.chillers.forEach(ch => { state.plant.chillers[ch.index].powerKw = ch.powerTargetKw; });
    // Freeze baseline controls (brain-OFF initial operating point) for savings.
    state.baseline.controls = deepClone(state.controls);
    state.baseline.powerKw = out.power.facilityKw;
    state.baseline.waterLps = out.plant.water ? out.plant.water.totalLps : 0;
    let runEq0 = out.plant.nRunning;
    for (const id of HALL_IDS) runEq0 += out.halls[id].units.filter(u => u.running).length;
    state.baseline.runEq = runEq0;
    return state;
  }

  /** Apply a density profile → utilPct for a hall. */
  function applyDensityProfile(state, hallId, profileId, cfg) {
    const prof = cfg.equipment.rack.densityProfiles[profileId];
    if (!prof) throw new Error('Unknown density profile ' + profileId);
    state.controls.densityProfile = profileId;
    if (prof.kwPerRack != null) {
      state.controls.halls[hallId].utilPct = 100 * prof.kwPerRack / cfg.equipment.rack.maxLoadKw;
    }
  }

  /** Reset health of all equipment to 1.0 (maintenance event). */
  function performMaintenance(state) {
    for (const id of HALL_IDS) state.halls[id].cracs.forEach(u => { u.health = 1; });
    state.plant.chillers.forEach(c => { c.health = 1; });
  }

  const api = {
    HALL_IDS, firstOrderLag, clamp, deepClone, hourOfDay, seasonalAmbientC, seasonalRhPct, wetBulbC, ambient,
    rackPositions, rackDemandDistribution, rackTargets, fanPowerKw, cracAirflow, coilMaxDeltaT,
    condenserTempC, chillerCopFull, chillerCopPartLoad, chillerCop, coolingTowerWaterLps,
    allocateAirflow, rackAirModel, computeOutputs, integrate, createInitialState,
    applyDensityProfile, performMaintenance
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ExordePhysics = api;
})(typeof window !== 'undefined' ? window : globalThis);
