/**
 * EXORDE BRAIN — Economics, savings and annualisation
 *
 * All money figures are derived from physical accumulators and operator tariffs.
 * No currency value enters the physics model.
 *
 *   C_elec  = E_facility [kWh] · tariff_e [$/kWh]
 *   C_water = V_water [m³] · tariff_w [$/m³]
 *   C_maint = Σ (equipment running hours) · rate [$/h]
 *   OPEX    = C_elec + C_water + C_maint
 *
 * Savings vs baseline (frozen initial controls, same IT/weather path):
 *   ΔE = E_baseline − E_actual
 *   Δ$ = OPEX_baseline − OPEX_actual
 *
 * Annualisation from a short run of duration t_h hours:
 *   X_annual = (X_sim / t_h) · 8760 · seasonalUtilFactor
 */
(function (root) {
  'use strict';

  function computeEconomics(state, out, cfg) {
    const e = state.energy;
    const tH = state.t / 3600;
    const hoursYear = cfg.economics.hoursPerYear;
    const suf = cfg.economics.seasonalUtilFactor;
    const tarE = state.controls.electricityTariffUsdPerKWh;
    const tarW = state.controls.waterTariffUsdPerM3;

    const opex = e.opexUsd || 0;
    const baseOpex = e.baselineOpexUsd || 0;
    const savingsUsd = baseOpex - opex;
    const savingsKWh = (e.baselineFacilityKWh || 0) - (e.facilityKWh || 0);
    const savingsWaterL = (e.baselineWaterL || 0) - (e.waterL || 0);

    const annualise = (x) => (tH > 1e-9 ? (x / tH) * hoursYear * suf : null);

    return {
      currency: cfg.economics.currency,
      tariffElec: tarE,
      tariffWater: tarW,
      elecCostUsd: e.elecCostUsd || 0,
      waterCostUsd: e.waterCostUsd || 0,
      maintCostUsd: e.maintCostUsd || 0,
      opexUsd: opex,
      carbonKg: e.carbonKg || 0,
      waterL: e.waterL || 0,
      facilityKWh: e.facilityKWh || 0,
      itKWh: e.itKWh || 0,
      baseline: {
        facilityKWh: e.baselineFacilityKWh || 0,
        opexUsd: baseOpex,
        waterL: e.baselineWaterL || 0,
        powerKw: state.baseline ? state.baseline.powerKw : null
      },
      savings: {
        kWh: savingsKWh,
        waterL: savingsWaterL,
        usd: savingsUsd,
        pctOpex: baseOpex > 1e-9 ? 100 * savingsUsd / baseOpex : null
      },
      annual: {
        facilityKWh: annualise(e.facilityKWh),
        elecCostUsd: annualise(e.elecCostUsd || 0),
        waterM3: annualise((e.waterL || 0) / 1000),
        waterCostUsd: annualise(e.waterCostUsd || 0),
        opexUsd: annualise(opex),
        carbonKg: annualise(e.carbonKg || 0),
        savingsUsd: annualise(savingsUsd)
      },
      instantaneous: {
        elecUsdPerH: out.power.facilityKw * tarE,
        waterUsdPerH: (out.plant.water ? out.plant.water.totalLps : 0) * 3.6 * tarW
      }
    };
  }

  /**
   * Recompute facility power under frozen baseline controls with the current
   * exogenous state (rack loads, ambient, failures kept as-is).
   */
  function refreshBaseline(state, cfg) {
    if (!state.baseline || !state.baseline.controls) return;
    const P = root.ExordePhysics;
    const s = P.deepClone(state);
    // Restore operator setpoints from the frozen baseline, keep live loads/weather equipment health.
    const bc = state.baseline.controls;
    s.controls.season = bc.season;
    s.controls.overrideActive = bc.overrideActive;
    s.controls.overrideC = bc.overrideC;
    s.controls.rhOverrideActive = bc.rhOverrideActive;
    s.controls.overrideRhPct = bc.overrideRhPct;
    s.controls.plant = P.deepClone(bc.plant);
    for (const id of P.HALL_IDS) {
      const h = s.controls.halls[id], bh = bc.halls[id];
      h.supplySetC = bh.supplySetC; h.fanPct = bh.fanPct; h.cracEnabled = bh.cracEnabled.slice();
      h.damperPct = bh.damperPct; h.biasPct = bh.biasPct; h.containmentClosed = bh.containmentClosed;
      // util/skew/overrides stay as live IT demand path (same workload)
    }
    const out = P.computeOutputs(s, cfg);
    state.baseline.powerKw = out.power.facilityKw;
    state.baseline.waterLps = out.plant.water ? out.plant.water.totalLps : 0;
    let runEq = out.plant.nRunning;
    for (const id of P.HALL_IDS) runEq += out.halls[id].units.filter(u => u.running).length;
    state.baseline.runEq = runEq;
  }

  const api = { computeEconomics, refreshBaseline };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ExordeEconomics = api;
})(typeof window !== 'undefined' ? window : globalThis);
