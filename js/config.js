/**
 * EXORDE BRAIN v2.0 — Central Configuration (single source of truth)
 *
 * Every physical constant, equipment rating, time constant, control limit,
 * rate limit, safety threshold, metric definition, status band, brain rule,
 * weather parameter, initial condition and simulation setting lives here.
 * No other module may define a numeric engineering constant.
 *
 * Internal units (SI): power/heat kW, energy kWh, temperature °C,
 * temperature difference K, airflow m^3/s, mass flow kg/s, density kg/m^3,
 * heat capacity J/(kg·K), thermal capacitance J/K, conductance kW/K, time s.
 *
 * Entries tagged ASSUMPTION are engineering assumptions that were not given
 * in the facility specification. They are documented in README.md
 * ("Engineering assumptions") together with their effect on results.
 */
(function (root) {
  'use strict';

  // --- Base properties (used to derive dependent constants below) -------
  const AIR_DENSITY = 1.2;      // rho_air [kg/m^3]
  const AIR_CP = 1005;          // c_p,air [J/(kg·K)]
  const WATER_DENSITY = 1000;   // rho_w [kg/m^3]
  const WATER_CP = 4180;        // c_p,w [J/(kg·K)]

  const CRAC_RATED_KW = 34.0;
  const CRAC_DESIGN_DT_K = 13.0;
  // V = Q / (rho c_p dT) = 34000 / (1.2 * 1005 * 13) = 2.1686 m^3/s -> 2.17 m^3/s
  const CRAC_MAX_AIRFLOW = 2.17;

  // ASSUMPTION: design coil entering temperature difference (return air minus
  // entering chilled water) at which the rated 34 kW / 13 K is achieved.
  // Return air 31 °C (= 18 °C supply + 13 K), CHW 7 °C  -> ITD = 24 K.
  const COIL_DESIGN_RETURN_C = 31.0;
  const COIL_DESIGN_CHW_C = 7.0;
  // Air-side coil effectiveness derived so that the coil delivers exactly the
  // rated capacity at design: eps = Q_rated / (rho c_p V_max ITD)
  //   = 34 / (1.206 * 2.17 * 24) = 0.5413
  const COIL_EFFECTIVENESS = CRAC_RATED_KW /
    ((AIR_DENSITY * AIR_CP / 1000) * CRAC_MAX_AIRFLOW * (COIL_DESIGN_RETURN_C - COIL_DESIGN_CHW_C));

  const CHW_NOMINAL_FLOW = 22.0;   // [kg/s]
  const CHW_LOOP_TAU = 600;        // [s]

  const CONFIG = {
    meta: {
      name: 'EXORDE BRAIN',
      version: '2.1.0',
      facilityName: 'EXORDE DC-01 · Dual-hall facility with evaporative heat rejection'
    },

    properties: {
      air: {
        density: AIR_DENSITY,
        cp: AIR_CP,
        // rho * c_p expressed in kJ/(m^3·K) = kW per (m^3/s · K)
        rhoCpKw: AIR_DENSITY * AIR_CP / 1000
      },
      water: {
        density: WATER_DENSITY,
        cp: WATER_CP,
        cpKw: WATER_CP / 1000        // kJ/(kg·K) = kW per (kg/s · K)
      },
      // Conversion used only by the fan-only EER metric: 1 W = 3.412 Btu/h
      btuPerWh: 3.412,
      // Latent heat of vaporisation of water at ~30 °C [kJ/kg]
      // Used for cooling-tower evaporation: m_dot_evap = Q_reject / h_fg
      hfgWaterKjPerKg: 2430.0
    },

    simulation: {
      internalStepSec: 1,            // fixed internal integration step
      brainIntervalSec: 5,           // brain evaluation interval (simulated s)
      // Effect of every brain action is measured this many brain evaluations
      // after the action (12 x 5 s = 60 simulated s).
      effectHorizonEvaluations: 12,
      startHourOfDay: 10.0,
      tickIntervalsSec: [1, 5, 15, 30, 60, 300, 600, 1800],
      defaultTickIntervalSec: 5,
      realtimeTickMs: 1000,          // wall-clock period between visible ticks
      maxChartHistoryPoints: 720,
      maxSparklinePoints: 60,
      maxActionLogEntries: 5000,
      maxDecisionRecords: 60,
      // Division guards. They only prevent a crash; any quantity whose
      // denominator falls below these is reported as N/A / fault.
      epsilonAirflowM3s: 1e-9,
      epsilonPowerKw: 1e-9,
      epsilonTempK: 1e-9,
      // Physically plausible range for any air/water temperature. Leaving it
      // raises a diagnostic warning; values are never clamped into it.
      plausibleTempC: { min: -60, max: 200 },
      // Relative energy residual above which a hall/plant balance is flagged.
      energyResidualWarnFraction: 1e-6,
      determinismToleranceAbs: 1e-9,
      intervalInvarianceToleranceAbs: 1e-9
    },

    // First-order time constants [s] for x_new = x + (x_tgt - x)(1 - e^{-dt/tau})
    timeConstants: {
      // Applied to rack-inlet (local cold-aisle) air. The hall bulk/return
      // temperature is governed by its own energy balance C dT/dt = sum(Q).
      hallAir: 180,
      cracFanAirflow: 45,
      coilDischargeTemp: 60,
      // Defines the effective CHW loop thermal capacitance (see plant below).
      chwLoop: CHW_LOOP_TAU,
      chillerPower: 90,
      workloadChanges: 120,
      weatherSpikeDecay: 1800
    },

    weather: {
      defaultSeason: 'summer',
      // T_amb = mean + amplitude * sin(2*pi*(t_h - phase)/24)
      // RH_amb = meanRH + rhAmp * sin(2*pi*(t_h - rhPhase)/24)  [%]
      // Wet-bulb from Stull (2011) empirical formula (see physics.wetBulbC).
      seasons: {
        summer:  { label: 'Summer',  meanC: 34.0, amplitudeK: 6.0, phaseHours: 9.0, meanRhPct: 45.0, rhAmplitudePct: 15.0, rhPhaseHours: 21.0 },
        monsoon: { label: 'Monsoon', meanC: 29.0, amplitudeK: 4.0, phaseHours: 9.0, meanRhPct: 75.0, rhAmplitudePct: 10.0, rhPhaseHours: 21.0 },
        winter:  { label: 'Winter',  meanC: 18.0, amplitudeK: 7.0, phaseHours: 9.0, meanRhPct: 40.0, rhAmplitudePct: 12.0, rhPhaseHours: 21.0 }
      },
      overrideRangeC: { min: -10.0, max: 50.0 },
      overrideRhRangePct: { min: 5.0, max: 100.0 },
      defaultOverrideActive: false,
      defaultOverrideC: 30.0,
      defaultOverrideRhPct: 50.0,
      defaultRhOverrideActive: false,
      spikeOptionsK: [5, 10, 20, 40]
    },

    halls: {
      A: {
        id: 'A', name: 'Hall A',
        rackCount: 12,
        lengthM: 22.0, widthM: 11.0, heightM: 3.5,
        volumeM3: 22.0 * 11.0 * 3.5,                         // 847 m^3
        // C_hall = rho V c_p = 1.2 * 847 * 1005 = 1.0215e6 J/K
        thermalCapacitanceJK: AIR_DENSITY * (22.0 * 11.0 * 3.5) * AIR_CP,
        envelopeUAKwPerK: 0.35,
        cracInstalled: 4,
        defaults: {
          cracRunning: 2,
          utilizationPct: 56.25,            // 4.5 kW of 8 kW per rack
          skew: 0.0,
          supplySetpointC: 18.0,            // ASSUMPTION (not specified)
          fanSpeedPct: 100.0,               // ASSUMPTION (not specified)
          damperOpeningPct: 90.0,           // ASSUMPTION (not specified)
          damperBiasPct: 0.0,
          containmentClosed: true
        },
        // ASSUMPTION: initial bulk/return air temperature at t = 0.
        initialHallTempC: 29.5
      },
      B: {
        id: 'B', name: 'Hall B',
        rackCount: 8,
        lengthM: 16.0, widthM: 9.0, heightM: 3.5,
        volumeM3: 16.0 * 9.0 * 3.5,                          // 504 m^3
        thermalCapacitanceJK: AIR_DENSITY * (16.0 * 9.0 * 3.5) * AIR_CP, // 6.078e5 J/K
        envelopeUAKwPerK: 0.35,
        cracInstalled: 3,
        defaults: {
          cracRunning: 2,
          utilizationPct: 56.25,
          skew: 0.0,
          supplySetpointC: 18.0,
          fanSpeedPct: 100.0,
          damperOpeningPct: 90.0,
          damperBiasPct: 0.0,
          containmentClosed: true
        },
        initialHallTempC: 26.5
      }
    },

    equipment: {
      rack: {
        maxLoadKw: 8.0,
        designDeltaTK: 12.0,                 // V_req = Q / (rho c_p dT_design)
        // ASSUMPTION: fraction of each rack's demand that is critical and may
        // never be shed. The remainder is deferrable.
        criticalFraction: 0.5,
        // Configurable density profiles (target kW/rack at 100 % of profile).
        // utilPct = 100 * profileKw / maxLoadKw when a profile is selected.
        densityProfiles: {
          low:    { label: 'Low (3.0 kW/rack)',    kwPerRack: 3.0 },
          medium: { label: 'Medium (4.5 kW/rack)', kwPerRack: 4.5 },
          high:   { label: 'High (6.0 kW/rack)',   kwPerRack: 6.0 },
          ultra:  { label: 'Ultra (8.0 kW/rack)',  kwPerRack: 8.0 },
          custom: { label: 'Custom (util %)',      kwPerRack: null }
        },
        defaultDensityProfile: 'medium'
      },
      crac: {
        ratedSensibleKw: CRAC_RATED_KW,
        maxAirDeltaTK: CRAC_DESIGN_DT_K,     // T_return - T_supply <= 13 K
        maxAirflowM3s: CRAC_MAX_AIRFLOW,     // corrected from 0.62 m^3/s
        ratedFanPowerKw: 3.2,                // P = 3.2 (N/100)^3
        minRunningFanPct: 30.0,
        coilDesignReturnC: COIL_DESIGN_RETURN_C,
        coilDesignChwC: COIL_DESIGN_CHW_C,
        coilEffectiveness: COIL_EFFECTIVENESS
      },
      airDistribution: {
        // ASSUMPTION (reduced-order airflow model, README §Air distribution):
        // fraction of over-/under-supply that changes the air actually moved
        // through a rack. 0 = server fans fully fix rack airflow, 1 = rack
        // airflow equals delivered supply air.
        rackFlowCompliance: 0.5,
        // ASSUMPTION: share of rack airflow allocation that follows rack heat
        // demand (rest is uniform tile/damper distribution).
        demandAllocationWeight: 0.5
      },
      recirculation: {
        // f = base + (1 - eta) * containmentFactor + f_hotspot
        baseFraction: 0.02,
        containmentFactor: 0.18,
        etaClosed: 1.0,
        etaOpen: 0.45,
        hotspotPenalty: 0.10,
        hotspotOnC: 27.0,
        // ASSUMPTION: hysteresis applied per rack so the hotspot term cannot
        // chatter at the threshold.
        hotspotOffC: 26.5,
        minFraction: 0.0,
        maxFraction: 1.0
      },
      plant: {
        chillersInstalled: 2,
        chillerRatedKw: 350.0,
        // Design IT heat A+B at 100 % util: 20*8 = 160 kW. Peak with fans/env
        // ~200 kW. One 350 kW chiller provides N+1 margin = 350/200 − 1 ≈ 75 %.
        nPlusOneDesignLoadKw: 200.0,
        chillerRatedCop: 5.8,
        // Full-load COP at reference: 5.8 [1 - 0.012 max(0, T_cond - 25)] [1 + 0.022 (T_chw,set - 7)]
        // T_cond = T_wb + towerApproachK + towerRangeK * PLR   (evaporative condenser)
        copAmbientCoeff: 0.012,
        copAmbientRefC: 25.0,
        copChwCoeff: 0.022,
        copChwRefC: 7.0,
        copMin: 2.4,
        copMax: 7.5,
        // DOE-2 EIR-fPLR: EIR_fPLR = a + b PLR + c PLR^2
        // COP_part = COP_full / EIR_fPLR. Coefficients from EnergyPlus reference.
        partLoadEir: { a: 0.22291, b: 0.313081, c: 0.463964, minPlr: 0.10 },
        // Condenser / cooling tower (ASSUMPTION: evaporative heat rejection)
        condenser: {
          towerApproachK: 4.0,          // T_cws − T_wb at design
          towerRangeK: 5.0,             // T_cwr − T_cws at design load
          cyclesOfConcentration: 3.0,   // blowdown = evap / (CoC − 1)
          // Drift ≈ 0.02 % of circulating condenser water; small vs evaporation
          driftFraction: 0.0002
        },
        // Short-cycling constraints per chiller [s]
        minRunSec: 300,
        minOffSec: 180,
        // Degradation: health ∈ [floor, 1]; while running:
        // d(health)/dt = −degradationPerRunningHour / 3600
        // Q_avail = Q_rated * health; COP *= (copFloor + (1−copFloor)*health)
        degradationPerRunningHour: 0.00015,  // ~0.13 %/month continuous
        healthFloor: 0.70,
        copHealthFloor: 0.85,
        nominalChwFlowKgs: CHW_NOMINAL_FLOW,
        nominalWaterDeltaTK: 12.0,          // max transport dT -> 1103.5 kW at 100 % flow
        // ASSUMPTION: loop water capacitance chosen so the loop's free response
        // time constant equals the specified 600 s at nominal flow:
        // C_w = m_dot_nom * c_p * tau = 22 * 4180 * 600 = 5.518e7 J/K (13.2 m^3).
        loopCapacitanceJK: CHW_NOMINAL_FLOW * WATER_CP * CHW_LOOP_TAU,
        // P_pumps = 9 N_staged (0.3 + 0.7 f_flow); f_flow = pumpSpeedPct/100
        // Affinity: variable portion ∝ N^3 is absorbed into the linear blend as
        // an engineering fit to a VFD pump curve (ASSUMPTION per original spec).
        pumpKwPerStage: 9.0,
        pumpFixedFraction: 0.3,
        pumpVariableFraction: 0.7,
        initialChwC: 7.0
      },
      // ASSUMPTION (no datasheet supplied): waterside economizer = dry cooler
      // + plate heat exchanger installed upstream of the chillers.
      economizer: {
        ratedCapacityKw: 220.0,
        hxEffectiveness: 0.72,
        minApproachK: 3.0,                   // leaving water >= T_amb + 3 K
        parasiticEnabledKw: 1.0,             // pump/valve power when enabled
        parasiticMaxKw: 6.5,                 // at rated heat rejection
        minUsefulKw: 5.0                     // AUTO engages only above this
      },
      electrical: {
        // UPS conversion loss: P_ups = P_IT * (1/eta − 1)
        upsEfficiency: 0.97,
        // Remaining proportional overhead (PDU, lighting share of IT): after UPS
        itProportionalOverhead: 0.02,
        // Maintenance cost rate [$ / equipment-running-hour] (ASSUMPTION)
        maintenanceUsdPerRunningHour: 0.35
      },
      energyAccounting: {
        // CRAC fan electrical power is dissipated into the hall air stream.
        fanHeatToAir: true,
        // CHW pump power is dissipated into the chilled water.
        pumpHeatToWater: true
      }
    },

    // User control ranges and defaults (global + plant)
    controls: {
      supplySetpointC: { min: 14.0, max: 26.0, step: 0.5 },
      fanSpeedPct: { min: 30.0, max: 100.0, step: 1 },
      damperOpeningPct: { min: 20.0, max: 100.0, step: 1 },
      damperBiasPct: { min: -15.0, max: 15.0, step: 0.5 },
      utilizationPct: { min: 0.0, max: 100.0, step: 0.25 },
      skew: { min: -1.5, max: 1.5, step: 0.05 },
      chwSetpointC: { min: 7.0, max: 16.0, step: 0.5 },
      // Pump speed ≡ CHW flow fraction (affinity-law power; transport cap scales)
      pumpSpeedPct: { min: 50.0, max: 100.0, step: 1 },
      chwFlowPct: { min: 50.0, max: 100.0, step: 1 },
      fixedOverheadKw: { min: 0.0, max: 30.0, step: 0.5 },
      workloadCapPct: { min: 40.0, max: 100.0, step: 1 },
      gridIntensity: { min: 0.05, max: 0.90, step: 0.01 },
      // Economics (operator-configurable)
      electricityTariffUsdPerKWh: { min: 0.02, max: 0.50, step: 0.001 },
      waterTariffUsdPerM3: { min: 0.10, max: 10.0, step: 0.01 },
      defaults: {
        season: 'summer',
        gridIntensity: 0.45,
        chwSetpointC: 7.0,
        chillersRunning: 1,
        economizerMode: 'AUTO',
        pumpSpeedPct: 100.0,
        chwFlowPct: 100.0,
        fixedOverheadKw: 12.0,
        workloadCapPct: 100.0,
        brainEnabled: true,
        electricityTariffUsdPerKWh: 0.12,
        waterTariffUsdPerM3: 1.50,
        densityProfile: 'medium'
      }
    },

    economics: {
      // Annualization: annual_X = (X_sim / t_sim_hours) * hoursPerYear * seasonalUtilFactor
      hoursPerYear: 8760,
      // ASSUMPTION: seasonal utilisation factor applied when extrapolating a short run
      seasonalUtilFactor: 1.0,
      currency: 'USD'
    },

    // Nine brain levers. Rates are per simulated minute.
    levers: {
      L1: { name: 'Supply air setpoint', scope: 'hall', unit: '°C', min: 14.0, max: 26.0, ratePerMin: 0.5 },
      L2: { name: 'CRAC fan speed', scope: 'hall', unit: '%', min: 30.0, max: 100.0, ratePerMin: 8.0 },
      L3: { name: 'CRAC staging', scope: 'hall', unit: 'units', min: 1, stagingIntervalSec: 600 },
      L4: { name: 'CHW setpoint', scope: 'plant', unit: '°C', min: 7.0, max: 16.0, ratePerMin: 0.5 },
      L5: { name: 'Chiller staging', scope: 'plant', unit: 'units', min: 1, max: 2, stagingIntervalSec: 600 },
      L6: { name: 'Economizer', scope: 'plant', unit: 'mode', options: ['OFF', 'AUTO', 'FORCE'], minIntervalSec: 60 },
      L7: { name: 'Damper balance bias', scope: 'hall', unit: '%', min: -15.0, max: 15.0, ratePerMin: 5.0 },
      L8: { name: 'Workload cap (deferrable)', scope: 'plant', unit: '%', min: 40.0, max: 100.0, shedRatePerMin: 5.0, restoreRatePerMin: 2.0 },
      L9: { name: 'Containment', scope: 'hall', unit: 'state', options: ['OPEN', 'CLOSED'], minIntervalSec: 300 },
      L10: { name: 'Pump speed (CHW flow)', scope: 'plant', unit: '%', min: 50.0, max: 100.0, ratePerMin: 10.0 }
    },

    brain: {
      priorities: { SAFETY: 1, STABILITY: 2, EFFICIENCY: 3 },
      // A manual user change holds that lever out of brain control for this
      // long (simulated s), or until the user releases it.
      manualHoldSec: 600,
      // Equipment-protection rule: a SAFETY rule may stage equipment UP
      // without waiting the ordinary 600 s interval, but never sooner than
      // this anti-short-cycle interval after the previous change.
      safetyStageUpMinIntervalSec: 120,
      // Safety checks used before any cooling-reducing action:
      reductionCapacityMargin: 0.05,       // capacity >= (1 + margin) x heat load
      reductionMinAdequacyPct: 95.0,       // predicted airflow adequacy
      chillerDestageMargin: 1.2,           // remaining chiller capacity >= 1.2 x load
      rules: [
        {
          id: 'R1', order: 1, name: 'High inlet temperature', priority: 'SAFETY', scope: 'hall',
          trigger: 'T_in,max > 26.0 °C', clear: 'T_in,max < 25.4 °C',
          action: 'L1 −0.5 °C (floor 15 °C); L2 +8 pp; L3 +1 CRAC if T_in,max > 27 °C and a healthy standby exists; L4 −0.5 °C if the coil is limited by chilled-water temperature (documented extension)',
          triggerC: 26.0, clearC: 25.4, stageCracAboveC: 27.0,
          supplyStepC: -0.5, supplyFloorC: 15.0, fanStepPct: 8.0, chwStepC: -0.5,
          cooldownSec: 30
        },
        {
          id: 'R2', order: 2, name: 'Critical inlet temperature', priority: 'SAFETY', scope: 'hall',
          trigger: 'T_in,max > 27.5 °C', clear: 'T_in,max < 26.9 °C',
          action: 'L8 −5 pp deferrable workload (critical load protected); L2 +8 pp; L1 −0.5 °C (floor 14 °C). Restores L8 toward 100 % at 2 pp/min once every hall is below 25.4 °C.',
          triggerC: 27.5, clearC: 26.9, restoreBelowC: 25.4,
          shedStepPct: -5.0, fanStepPct: 8.0, supplyStepC: -0.5, supplyFloorC: 14.0,
          cooldownSec: 25
        },
        {
          id: 'R3', order: 3, name: 'Chilled-water overload', priority: 'SAFETY', scope: 'plant',
          trigger: 'T_CHW > T_CHW,set + 2 K while chillers ≥ 95 % loaded; OR no running chiller capacity while the plant load exceeds available economizer capacity (documented extension)', clear: 'T_CHW ≤ T_CHW,set AND running chiller capacity > 0',
          action: 'L5 +1 chiller if a healthy standby exists; L6 OFF → AUTO',
          overloadK: 2.0, clearK: 0.0, saturationFraction: 0.95,
          cooldownSec: 30
        },
        {
          id: 'R4', order: 4, name: 'Insufficient rack ΔT', priority: 'STABILITY', scope: 'hall',
          trigger: 'ΔT_avg < 6 K', clear: 'ΔT_avg > 7 K',
          action: 'L2 −5 pp (only if predicted airflow adequacy and capacity stay safe); L7 move up to 5 pp toward the balanced bias',
          triggerK: 6.0, clearK: 7.0, fanStepPct: -5.0, biasStepPct: 5.0,
          cooldownSec: 45
        },
        {
          id: 'R5', order: 5, name: 'Excessive rack ΔT', priority: 'STABILITY', scope: 'hall',
          trigger: 'ΔT_avg > 16 K', clear: 'ΔT_avg < 15 K',
          action: 'L2 +6 pp; L9 CLOSE if Recirc > 15 %',
          triggerK: 16.0, clearK: 15.0, fanStepPct: 6.0, recircCloseAbovePct: 15.0,
          cooldownSec: 45
        },
        {
          id: 'R6', order: 6, name: 'Excessive recirculation', priority: 'STABILITY', scope: 'hall',
          trigger: 'Recirc > 15 %', clear: 'Recirc < 12 %',
          action: 'L9 CLOSE; L2 +5 pp',
          triggerPct: 15.0, clearPct: 12.0, fanStepPct: 5.0,
          cooldownSec: 45
        },
        {
          id: 'R7', order: 7, name: 'Excessive cooling', priority: 'EFFICIENCY', scope: 'hall',
          trigger: 'T_in,avg < 20 °C AND T_in,max < 24 °C', clear: 'T_in,avg > 21 °C',
          action: 'L1 +0.5 °C (max 24 °C); L2 −6 pp (min 40 %, safety-checked)',
          avgTriggerC: 20.0, maxTriggerC: 24.0, avgClearC: 21.0,
          supplyStepC: 0.5, supplyMaxC: 24.0, fanStepPct: -6.0, fanMinPct: 40.0,
          cooldownSec: 60
        },
        {
          id: 'R8', order: 8, name: 'CHW setpoint optimisation', priority: 'EFFICIENCY', scope: 'plant',
          trigger: 'T_in,max < 26.5 °C for 5 consecutive evaluations, plant not overloaded, coils not CHW-limited after the change',
          clear: 'Condition false',
          action: 'L4 +0.5 °C (max 15 °C)',
          maxInletC: 26.5, stableEvaluations: 5, chwStepC: 0.5, chwMaxC: 15.0,
          cooldownSec: 90
        },
        {
          id: 'R9', order: 9, name: 'Excess chiller staging', priority: 'EFFICIENCY', scope: 'plant',
          trigger: 'Chiller load < 35 % of one chiller (122.5 kW) for 10 min with 2 staged', clear: 'Load > 55 % of one chiller (192.5 kW)',
          action: 'L5 → 1 chiller if the remaining healthy chiller has ≥ 1.2 × load',
          triggerFraction: 0.35, clearFraction: 0.55, dwellSec: 600,
          cooldownSec: 600
        },
        {
          id: 'R10', order: 10, name: 'High chiller loading', priority: 'EFFICIENCY', scope: 'plant',
          trigger: 'Plant heat load > 75 % of one chiller (262.5 kW) for 5 min', clear: 'Load < 65 % of one chiller (227.5 kW)',
          action: 'L5 +1 chiller if a healthy standby exists',
          triggerFraction: 0.75, clearFraction: 0.65, dwellSec: 300,
          cooldownSec: 600
        },
        {
          id: 'R11', order: 11, name: 'Economizer opportunity', priority: 'EFFICIENCY', scope: 'plant',
          trigger: 'Mode AUTO AND T_amb < T_CHW,return − 4 K AND calculated capacity ≥ 5 kW', clear: 'T_amb ≥ T_CHW,return − 3 K OR capacity < 5 kW OR mode ≠ AUTO',
          action: 'L6 engage/disengage the economizer within AUTO',
          marginTriggerK: 4.0, marginClearK: 3.0,
          cooldownSec: 30
        },
        {
          id: 'R12', order: 12, name: 'Airflow balancing', priority: 'EFFICIENCY', scope: 'hall',
          trigger: 'Rack inlet spread (hottest − coldest) > 0.5 K', clear: 'Spread < 0.3 K',
          action: 'L7 move up to 2 pp toward the bias that minimises predicted inlet spread (recomputed every evaluation)',
          spreadTriggerK: 0.5, spreadClearK: 0.3, maxShiftPct: 2.0,
          searchStepPct: 0.5, deadbandPct: 0.25,
          cooldownSec: 15
        }
      ]
    },

    // Status band evaluation: bands are checked in order; the first band whose
    // [min, max] contains the value wins (minExclusive / maxExclusive make an
    // end open). No match -> `otherwise`.
    metrics: [
      {
        id: 'pue', n: 1, name: 'PUE', fullName: 'Power Usage Effectiveness', unit: '', decimals: 3,
        formula: 'PUE = P_facility / P_IT',
        explanation: 'Total facility electrical power divided by IT power. Values below 1.20 are flagged for model review rather than treated as ideal.',
        limitations: 'Instantaneous ratio, not annualised energy PUE.',
        bands: [
          { status: 'review', max: 1.20, maxExclusive: true },
          { status: 'green', min: 1.20, max: 1.40 },
          { status: 'amber', min: 1.40, max: 1.70, minExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '1.20 – 1.40', amber: '1.40 – 1.70', red: '> 1.70 (below 1.20: model review)' }
      },
      {
        id: 'eerFan', n: 2, name: 'EER (fan-only)', fullName: 'Fan-only EER equivalent', unit: 'Btu/Wh', decimals: 1,
        formula: 'EER_fan = 3.412 · Q_air,removed / P_fans',
        explanation: 'Sensible heat removed by the CRAC coils per unit of CRAC fan power. This is NOT the nameplate EER of a packaged DX unit; compressor power is reported by the chiller COP.',
        limitations: 'Excludes chiller and pump power. Band limits are project assumptions.',
        bands: [
          { status: 'green', min: 35.0 },
          { status: 'amber', min: 20.0, max: 35.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≥ 35', amber: '20 – 35', red: '< 20' }
      },
      {
        id: 'cop', n: 3, name: 'System COP', fullName: 'Cooling system COP', unit: 'kW/kW', decimals: 2,
        formula: 'COP_sys = Q_cooling,delivered / P_cooling   (Q = Σ coil sensible heat removed; P = fans + chillers + pumps + economizer)',
        explanation: 'Sensible cooling delivered to the halls per unit of total cooling-system electricity.',
        limitations: 'Sensible only (no latent load). Band limits are project assumptions.',
        bands: [
          { status: 'green', min: 3.0 },
          { status: 'amber', min: 2.0, max: 3.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≥ 3.0', amber: '2.0 – 3.0', red: '< 2.0' }
      },
      {
        id: 'chillerCop', n: 4, name: 'Chiller COP', fullName: 'Chiller COP (actual)', unit: 'kW/kW', decimals: 2,
        formula: 'COP_ch = Q_chiller,delivered / P_chiller,ss ;  P_chiller,ss = Q / COP(T_amb, T_CHW,set)',
        explanation: 'Actual calculated chiller COP at present ambient and CHW setpoint. Electrical power follows P_ss with τ = 90 s; the instantaneous Q / P_lagged ratio is shown separately because during load transients it is not a COP.',
        limitations: 'Illustrative COP curve, not a manufacturer map; no part-load curve. N/A when no chiller carries load.',
        bands: [
          { status: 'green', min: 5.0 },
          { status: 'amber', min: 3.8, max: 5.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≥ 5.0', amber: '3.8 – 5.0', red: '< 3.8' }
      },
      {
        id: 'avgDeltaT', n: 5, name: 'Average rack ΔT', fullName: 'Mean rack air temperature rise', unit: 'K', decimals: 2,
        formula: 'ΔT_avg = (1/n) Σ (T_out,i − T_in,i)',
        explanation: 'Mean air temperature rise across all racks with airflow.',
        limitations: 'Racks with no airflow have undefined ΔT and are excluded (and reported as faults).',
        bands: [
          { status: 'green', min: 7.0, max: 15.0 },
          { status: 'amber', min: 5.0, max: 7.0, maxExclusive: true },
          { status: 'amber', min: 15.0, max: 18.0, minExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '7 – 15 K', amber: '5 – 7 K or 15 – 18 K', red: '< 5 K or > 18 K' }
      },
      {
        id: 'avgInlet', n: 6, name: 'Average inlet', fullName: 'Mean rack inlet temperature', unit: '°C', decimals: 2,
        formula: 'T_in,avg = (1/n) Σ T_in,i',
        explanation: 'Mean air temperature entering all 20 racks.',
        limitations: 'Hides single-rack hotspots; read with T_in,max and hotspot spread. Below 18 °C is shown amber (overcooled, outside the project envelope).',
        bands: [
          { status: 'amber', max: 18.0, maxExclusive: true },
          { status: 'green', min: 18.0, max: 24.0 },
          { status: 'amber', min: 24.0, max: 27.0, minExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '18 – 24 °C', amber: '24 – 27 °C (or < 18 °C)', red: '> 27 °C' }
      },
      {
        id: 'maxInlet', n: 7, name: 'Maximum inlet', fullName: 'Peak rack inlet temperature', unit: '°C', decimals: 2,
        formula: 'T_in,max = max_i T_in,i',
        explanation: 'Hottest rack inlet in the facility. Primary trigger for safety rules R1/R2.',
        limitations: 'Reduced-order mixing model, no CFD.',
        bands: [
          { status: 'green', max: 27.0 },
          { status: 'amber', min: 27.0, max: 30.0, minExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≤ 27 °C', amber: '27 – 30 °C', red: '> 30 °C' }
      },
      {
        id: 'rci', n: 8, name: 'RCI (high-side, simplified)', fullName: 'Simplified high-side Rack Cooling Index', unit: '%', decimals: 1,
        params: { recommendedMaxC: 27.0, allowableMaxC: 32.0 },
        formula: 'RCI_HI = 100 [1 − Σ max(0, T_in,i − 27) / (n (32 − 27))], clamped 0–100',
        explanation: 'Share of the 27–32 °C over-temperature allowance not used by racks.',
        limitations: 'Simplified high-side form only; not a full standardised RCI evaluation (no RCI_LO).',
        bands: [
          { status: 'green', min: 95.0 },
          { status: 'amber', min: 80.0, max: 95.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≥ 95 %', amber: '80 – 95 %', red: '< 80 %' }
      },
      {
        id: 'rti', n: 9, name: 'RTI', fullName: 'Return Temperature Index (project form)', unit: '%', decimals: 1,
        formula: 'RTI = 100 · ΔT_avg / 12 K',
        explanation: 'Mean rack ΔT relative to the 12 K design rise. Below 100 % indicates excess (bypass) airflow through racks; above 100 % indicates airflow starvation.',
        limitations: 'Uses the specified project definition, not the standard (T_return − T_supply)/ΔT_rack form.',
        bands: [
          { status: 'green', min: 90.0, max: 110.0 },
          { status: 'amber', min: 75.0, max: 90.0, maxExclusive: true },
          { status: 'amber', min: 110.0, max: 125.0, minExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '90 – 110 %', amber: '75 – 90 % or 110 – 125 %', red: 'otherwise' }
      },
      {
        id: 'ccf', n: 10, name: 'CCF', fullName: 'Cooling Capacity Factor', unit: '', decimals: 2,
        formula: 'CCF = Q_available,sensible / Q_IT ;  Q_available = min(Σ running CRAC actual capacity, chiller + economizer available capacity)',
        explanation: 'Actual available sensible capacity of operating equipment relative to IT heat. Above 2.0 is flagged as excessive running capacity.',
        limitations: 'Capacity depends on present airflow and CHW temperature, so it moves with operating point.',
        bands: [
          { status: 'red', max: 1.0, maxExclusive: true },
          { status: 'amber', min: 1.0, max: 1.10, maxExclusive: true },
          { status: 'green', min: 1.10, max: 1.50 },
          { status: 'amber', min: 1.50, max: 2.00, minExclusive: true }
        ], otherwise: 'review',
        bandText: { green: '1.10 – 1.50', amber: '1.00 – 1.10 or 1.50 – 2.00', red: '< 1.00 (> 2.00: excessive capacity diagnostic)' }
      },
      {
        id: 'cue', n: 11, name: 'CUE', fullName: 'Carbon Usage Effectiveness', unit: 'kgCO₂e/kWh', decimals: 3,
        formula: 'CUE = PUE · I_grid',
        explanation: 'Operational carbon per kWh of IT energy at the configured grid intensity.',
        limitations: 'Bands are configurable model thresholds, not universal environmental standards. Scope 2 only.',
        bands: [
          { status: 'green', max: 0.55, maxExclusive: true },
          { status: 'amber', min: 0.55, max: 0.70 }
        ], otherwise: 'red',
        bandText: { green: '< 0.55', amber: '0.55 – 0.70', red: '> 0.70' }
      },
      {
        id: 'shi', n: 12, name: 'SHI', fullName: 'Supply Heat Index (airflow-weighted)', unit: '', decimals: 3,
        formula: 'SHI = Σ V_i (T_in,i − T_supply) / Σ V_i (T_out,i − T_supply)   (T_return,i ≡ rack exhaust T_out,i)',
        explanation: 'Fraction of the rack enthalpy rise that is picked up before the air reaches the rack inlet (hot-air recirculation).',
        limitations: 'Mixing-model approximation with a lumped hall return node. Band limits are project assumptions.',
        bands: [
          { status: 'green', max: 0.10, maxExclusive: true },
          { status: 'amber', min: 0.10, max: 0.25 }
        ], otherwise: 'red',
        bandText: { green: '< 0.10', amber: '0.10 – 0.25', red: '> 0.25' }
      },
      {
        id: 'recirc', n: 13, name: 'Recirculation', fullName: 'Mean rack recirculation fraction', unit: '%', decimals: 1,
        formula: 'Recirc% = 100 · mean_i f_recirc,i ;  f_i = max(f_struct,i , 1 − V_supply,i / V_rack,i)',
        explanation: 'Share of air entering racks that comes from the hot side: structural leakage (containment) plus starvation draw-through.',
        limitations: 'Containment represented by an efficiency factor, not geometry.',
        bands: [
          { status: 'green', max: 5.0, maxExclusive: true },
          { status: 'amber', min: 5.0, max: 15.0 }
        ], otherwise: 'red',
        bandText: { green: '< 5 %', amber: '5 – 15 %', red: '> 15 %' }
      },
      {
        id: 'bypass', n: 14, name: 'Bypass', fullName: 'Cold-air bypass fraction', unit: '%', decimals: 1,
        formula: 'Bypass% = 100 · max(0, 1 − Σ V_ingested,i / V_supply)',
        explanation: 'Share of CRAC supply air that returns without passing through a rack (damper leakage + supply not ingested).',
        limitations: 'Lumped per hall; no pressure-network solver.',
        bands: [
          { status: 'green', max: 10.0, maxExclusive: true },
          { status: 'amber', min: 10.0, max: 25.0 }
        ], otherwise: 'red',
        bandText: { green: '< 10 %', amber: '10 – 25 %', red: '> 25 %' }
      },
      {
        id: 'itLoad', n: 15, name: 'IT load', fullName: 'Total IT power', unit: 'kW', decimals: 2,
        formula: 'P_IT = Σ Q_i',
        explanation: 'Sum of actual rack electrical power (all converted to sensible heat). Informational.',
        limitations: 'Unity power factor, 100 % electrical-to-heat conversion.',
        informational: true, bands: [], otherwise: 'info',
        bandText: { green: 'informational', amber: '—', red: '—' }
      },
      {
        id: 'coolingPower', n: 16, name: 'Cooling power', fullName: 'Cooling system electrical power', unit: 'kW', decimals: 2,
        formula: 'P_cooling = P_fans + P_chiller + P_pumps + P_economizer ; status on 100 · P_cooling / P_facility',
        explanation: 'Electricity used by all modelled cooling equipment. The status band evaluates its share of facility power.',
        limitations: 'Switched-off equipment draws zero power.',
        statusOn: 'coolingSharePct',
        bands: [
          { status: 'green', max: 55.0, maxExclusive: true },
          { status: 'amber', min: 55.0, max: 70.0 }
        ], otherwise: 'red',
        bandText: { green: '< 55 % of facility', amber: '55 – 70 %', red: '> 70 %' }
      },
      {
        id: 'compliance', n: 17, name: 'Envelope compliance', fullName: 'Inlet compliance with project envelope 18–27 °C', unit: '%', decimals: 1,
        params: { minC: 18.0, maxC: 27.0 },
        formula: 'Compliance% = 100 · N(18 ≤ T_in,i ≤ 27) / N_total',
        explanation: 'Share of racks whose inlet lies inside the selected project operating envelope (ASHRAE-recommended dry-bulb range).',
        limitations: 'Compliance with the selected project envelope only; dry-bulb, no humidity/dew point. Not a certification.',
        bands: [
          { status: 'green', min: 100.0 },
          { status: 'amber', min: 90.0, max: 100.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '100 %', amber: '90 – 99 %', red: '< 90 %' }
      },
      {
        id: 'wue', n: 18, name: 'WUE', fullName: 'Water Usage Effectiveness', unit: 'L/kWh', decimals: 3,
        formula: 'WUE = direct cooling water consumed (L) / IT energy (kWh)',
        explanation: 'Cooling-tower water (evaporation + blowdown + drift) per kWh of IT energy. WUE = water_L / IT_kWh.',
        limitations: 'Evaporative condenser model; closed CHW loop makeup neglected. Band limits are project assumptions.',
        bands: [
          { status: 'green', max: 0.5, maxExclusive: true },
          { status: 'amber', min: 0.5, max: 1.8 }
        ], otherwise: 'red',
        bandText: { green: '< 0.5', amber: '0.5 – 1.8', red: '> 1.8' }
      },
      {
        id: 'adequacy', n: 19, name: 'Airflow adequacy', fullName: 'Rack supply airflow adequacy', unit: '%', decimals: 1,
        formula: 'Adequacy = 100 · Σ min(V_supply,i , V_req,i) / Σ V_req,i',
        explanation: 'Share of the rack design airflow requirement met by supply air delivered to the rack face. Per-rack capping stops oversupply at one rack masking starvation at another.',
        limitations: 'Design requirement uses ΔT_design = 12 K.',
        bands: [
          { status: 'green', min: 95.0 },
          { status: 'amber', min: 85.0, max: 95.0, maxExclusive: true }
        ], otherwise: 'red',
        bandText: { green: '≥ 95 %', amber: '85 – 95 %', red: '< 85 %' }
      },
      {
        id: 'hotspot', n: 20, name: 'Hotspot spread', fullName: 'Max minus mean rack inlet', unit: 'K', decimals: 2,
        formula: 'Spread = T_in,max − T_in,avg',
        explanation: 'How far the hottest rack sits above the mean; an acceptable average can conceal one overheating rack.',
        limitations: 'Facility-wide; per-hall values appear in diagnostics.',
        bands: [
          { status: 'green', max: 3.0, maxExclusive: true },
          { status: 'amber', min: 3.0, max: 6.0 }
        ], otherwise: 'red',
        bandText: { green: '< 3 K', amber: '3 – 6 K', red: '> 6 K' }
      }
    ],

    // Rack map colours by inlet temperature [°C]
    rackMap: { coldBelowC: 18.0, normalBelowC: 25.0, elevatedBelowC: 27.0 },

    // Equipment / safety thresholds used for alarms and diagnostics
    alarms: {
      inletCriticalC: 28.0,
      exhaustWarnC: 45.0
    },

    tooltips: {
      season: 'Selects the deterministic seasonal ambient curve (mean ± amplitude sine, peak at 15:00). Ambient affects envelope heat, chiller COP and economizer capacity; halls respond through their thermal capacitance.',
      ambientOverride: 'Replaces the seasonal curve with a fixed outdoor temperature (−10 to 50 °C). Any active weather spike is still added on top.',
      gridIntensity: 'Grid carbon intensity [kgCO₂e/kWh] used by CUE and cumulative emissions. Changes carbon metrics immediately; no effect on temperatures or power.',
      rhOverride: 'Outdoor relative humidity override [%]. Affects wet-bulb temperature, cooling-tower approach and evaporative water use. Hall air remains sensible-dominated (no indoor humidity control).',
      electricityTariff: 'Electricity tariff [$/kWh]. Used only for OPEX, savings and annualised cost — never changes physics.',
      waterTariff: 'Water tariff [$/m³]. Applied to cooling-tower evaporation + blowdown + drift. Does not change physics.',
      densityProfile: 'Rack density profile sets the hall utilisation target (kW/rack ÷ 8 kW). Individual racks still follow skew and per-rack overrides.',
      spike: 'Adds an outdoor temperature disturbance that decays with τ = 1800 s. It changes ambient only; hall and rack temperatures respond through the envelope and plant dynamics, never instantly.',
      spikeClear: 'Removes the remaining spike from ambient immediately. Hall and water temperatures recover gradually at their own time constants.',
      supplySetpoint: 'Supply (discharge) air setpoint, lever L1. Actual discharge follows with τ = 60 s and cannot go below what the coil can achieve (13 K max air ΔT, rated capacity, CHW temperature).',
      fanSpeed: 'Fan speed of the running CRAC units, lever L2. Airflow follows with τ = 45 s; airflow scales linearly and fan power with the cube of speed.',
      cracStaging: 'Number of CRAC units commanded to run, lever L3. New units spin up with τ = 45 s; a failed unit counts as commanded but contributes nothing. Short-cycle: min run 300 s / min off 180 s.',
      damper: 'Damper opening sets how much supply air reaches the rack faces (the rest leaks to bypass). Balance bias (lever L7, ±15 %) tilts the allocation along the row without creating airflow.',
      containment: 'Aisle containment, lever L9. CLOSED (η = 1.0) or OPEN (η = 0.45) changes the structural recirculation fraction and therefore rack inlet temperatures (τ = 180 s).',
      utilization: 'Hall IT utilisation as a share of 8 kW per rack (or density profile). Rack power follows with τ = 120 s. Per-rack overrides available on the rack map.',
      skew: 'Exponential workload skew s. Rack weights w_i = e^{s·x_i} redistribute load along the row while keeping the hall total constant (each rack capped at 8 kW).',
      chwSetpoint: 'Chilled-water supply setpoint, lever L4. The loop moves toward it with τ ≈ 600 s if chillers have capacity. Higher setpoint raises chiller COP but reduces coil capacity.',
      chillerStaging: 'Number of chillers commanded to run (350 kW each × health), lever L5. Lead/lag prefers lowest index. Min run 300 s / min off 180 s. Pumps stage with chillers.',
      economizerMode: 'Waterside economizer, lever L6. OFF: never runs. AUTO: brain rule R11 engages it when ambient is cold enough. FORCE: always enabled, but it still only delivers what the dry-cooler physics allows.',
      pumpSpeed: 'CHW pump speed / flow fraction, lever L10. Sets ṁ = 22 kg/s × N/100, pump power P = 9 N_staged (0.3 + 0.7 N/100), and water-side transport capacity immediately.',
      chwFlow: 'Alias of pump speed: chilled-water flow as a share of 22 kg/s.',
      fixedOverhead: 'Fixed facility overhead (lighting, security, BMS) outside UPS. UPS loss is modelled separately as P_IT·(1/η−1).',
      workloadCap: 'Workload cap, lever L8: share of deferrable load allowed to run. Critical load (50 % of demand) is never capped. Rack power follows with τ = 120 s.',
      failCrac: 'Fails the selected CRAC instantly: its airflow, cooling and fan power drop to zero. Temperatures then respond through the hall dynamics.',
      restoreCrac: 'Clears the failure. If the unit is still commanded on, its fan spins back up with τ = 45 s.',
      failChiller: 'Fails the selected chiller instantly: its capacity and power drop to zero. The CHW loop warms with τ ≈ 600 s if remaining capacity is short.',
      restoreChiller: 'Clears a chiller failure. If it is still staged and past min-off, it resumes carrying load and its power ramps with τ = 90 s.',
      forceRack: 'Forces the selected rack demand to its 8 kW rating (deferrable part still subject to the workload cap). Power ramps with τ = 120 s.',
      maintain: 'Resets equipment health to 100 % (maintenance). Degradation otherwise accumulates while units run.',
      rackLoad: 'Per-rack demand override [kW]. Leave empty to use hall util/skew distribution. Capped at 8 kW; power lags with τ = 120 s.'
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;
  root.EXORDE_CONFIG = CONFIG;
})(typeof window !== 'undefined' ? window : globalThis);
