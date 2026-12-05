# EXORDE BRAIN v2.0 — Data-Center Thermal Simulator with Rule-Based Control

A deterministic, physics-based, reduced-order simulator of a dual-hall air-cooled
data centre (CRACs, chilled-water plant, waterside economizer) with an integrated
rule-based supervisory controller (“the brain”). Everything runs in the browser;
there is no backend, build step, framework, random number generator or external
data source.

> **Status:** educational / engineering-exploration model. It is **not** a
> validated digital twin of any real facility. See *Limitations*.

---

## 1. How to run

| Mode | How |
|---|---|
| Local file | Open `index.html` directly (`file://` works — classic scripts, no modules). |
| Local server | `python3 -m http.server 8765` in the project folder, then open `http://127.0.0.1:8765/`. |
| GitHub Pages | Push the folder as-is; serve from the repository root. |

Chart.js 4.4.1 is loaded from jsDelivr. If the CDN is unreachable (offline), the UI
falls back to a built-in canvas line/area renderer; all values and the rack map
remain fully functional.

**Tests** (Node ≥ 14, no dependencies):

```bash
node tests/run-all.js          # all suites, exit code 1 on any failure
node tests/test-acceptance.js  # just the 14 mandatory acceptance tests
```

---

## 2. Project structure

```
index.html            three tabs: CONTROL ROOM · BRAIN ACTIVITY · METRIC REFERENCE
css/style.css         dark industrial theme, responsive layout
js/config.js          single source of truth: every constant, range, band, rule, tooltip
js/physics.js         weather, lags, racks, airflow, CRAC/coil, hall + CHW energy balances, power
js/metrics.js         the 20 metrics and status-band evaluation
js/brain.js           9 levers, 12 rules, priority/conflict resolution, logging, effect tracking, alarms
js/sim.js             fixed-step simulator, rate limiters, history, controls/events, diagnostics, scheduler
js/ui.js              DOM/Chart.js rendering (controls, cards, charts, rack map, brain tab, reference, drawer)
js/main.js            wiring + auto-start
tests/harness.js      tiny assertion/test runner
tests/scenario.js     shared replay script + tolerance-aware deep compare
tests/test-*.js       physics, metrics, brain, determinism, acceptance (14)
tests/run-all.js      runs everything
```

Script load order: `config → physics → metrics → brain → sim → ui → main`. Each
engine file works both as a browser global (`window.Exorde*`) and as a Node module.

---

## 3. Architecture

```
            ┌──────────── Scheduler (wall clock: 1 tick / 1000 ms, pause/resume) ───────────┐
            │  tick = interval / 1 s internal steps   (interval ∈ 1 s … 30 min)              │
            ▼                                                                                │
  stepOnce(t):  1. brain.evaluate()  if enabled and t mod 5 s = 0, t > 0                     │
                2. rateLimit()       slew continuous lever commands toward brain targets     │
                3. out = computeOutputs(state)   (algebraic: airflow, coils, plant, power)   │
                4. integrate(state, out, 1 s)    (energy balances + exact first-order lags)  │
  after tick:   metrics = computeMetrics(state, out); alarms; diagnostics; bounded history ──┘
```

* **Fixed internal step 1 s.** The visible interval only chooses how many steps run
  per tick, so the physical trajectory is identical for every interval (verified to
  1e-9 by acceptance test 13; in practice bit-identical).
* **Determinism.** No `Math.random`, no wall-clock dependence inside the engine,
  deterministic rule ordering. Replays are bit-identical (test 8).
* **Brain evaluates every 5 simulated seconds**, regardless of display interval.
* **Forward prediction.** Before applying an action, the brain clones the state, applies
  the action and simulates 60 s (12 evaluations) of physics without further brain
  actions. That predicted change is logged as the *expected effect*; 60 s later the
  *actual effect* is measured and the discrepancy recorded.

---

## 4. Units

SI internally: temperature °C (differences K), power kW, energy kJ / kWh, airflow m³/s,
water flow kg/s, time s, thermal capacitance J/K. ρc_p of air is held in kJ/(m³·K)
(= kW per m³/s·K) so `Q[kW] = ρc_p · V[m³/s] · ΔT[K]`. Only the fan-only EER uses
Btu/Wh (×3.412), and only CUE uses kgCO₂e/kWh.

---

## 5. Physical model and equations

All constants are in `js/config.js`; each equation is commented in the code where it is
implemented.

### 5.1 Facility

| | Hall A | Hall B |
|---|---|---|
| Racks (8 kW max) | 12 | 8 |
| Volume | 22 × 11 × 3.5 = 847 m³ | 16 × 9 × 3.5 = 504 m³ |
| C = ρVc_p | 1.0215 × 10⁶ J/K | 6.078 × 10⁵ J/K |
| CRACs installed / running | 4 / 2 | 3 / 2 |
| Envelope UA | 0.35 kW/K | 0.35 kW/K |

### 5.2 Weather

```
t_h          = (10 h + t/3600) mod 24
T_seasonal   = mean + A sin(2π (t_h − 9)/24)        summer 34±6, monsoon 29±4, winter 18±7 °C
T_amb        = (override ? T_override : T_seasonal) + ΔT_spike
ΔT_spike(t+dt) = ΔT_spike(t) · e^(−dt/1800)          spikes +5/+10/+20/+40 K are additive
```

### 5.3 First-order lags (exact discretisation)

```
x(t+dt) = x + (x_target − x)(1 − e^(−dt/τ))
τ: rack inlet air 180 s · CRAC fan/airflow 45 s · coil discharge 60 s · chiller power 90 s
   workload (rack power) 120 s · CHW loop 600 s (defines C_w, see 5.8) · spike decay 1800 s
```

### 5.4 Rack workload

```
Q_total      = n · 8 kW · util/100
w_i          = e^(s x_i),  x_i = 2i/(n−1) − 1 ∈ [−1, 1]       (s = skew)
Q_dem,i      = Q_total w_i / Σw  with water-filling cap at 8 kW (Σ preserved)
forced rack  → Q_dem,i = 8 kW
Q_target,i   = c Q_dem,i + (1 − c) Q_dem,i · cap/100          c = 0.5 critical fraction
Q_i          lags Q_target,i with τ = 120 s
```

### 5.5 CRAC units

```
V_j      = 2.17 m³/s · N/100                                  (2.17 = 34 kW / (1.206 · 13 K))
P_fan,j  = 3.2 kW · (N/100)³                                  (affinity law; failed → 0)
ε_coil   = 34 / (1.206 · 2.17 · (31 − 7)) = 0.5413            (rated 34 kW at return 31 °C, CHW 7 °C)
ΔT_max   = min(13 K, ε_coil (T_return − T_chw), 34 kW/(ρc_p V))
Q_cap,j  = ρc_p V_j ΔT_max
T_dis,target = clamp(T_supply,set, T_return − ΔT_max, T_return)  → lagged τ = 60 s
Q_coil,j = ρc_p V_j (T_return − T_dis)
Water transport cap: ΣQ_coil ≤ ṁ c_p 12 K (1103.5 kW at 100 % flow); if exceeded,
all coil duties scale down and units report WATER_FLOW.
```

Binding constraint per unit is reported (`AIR_DT`, `CHW`, `RATED`, `WATER_FLOW`) when the
setpoint cannot be reached.

### 5.6 Air distribution, recirculation, bypass (per hall)

```
V_sup     = Σ V_j ;  T_s = Σ V_j T_dis,j / V_sup                (mixed supply)
V_avail   = d V_sup ;  V_leak = (1 − d) V_sup                    (d = damper opening)
V_req,i   = Q_i / (ρc_p · 12 K)
u_i       = (1 − k) mean(V_req) + k V_req,i ,  k = 0.5           (tile/damper vs demand share)
V_alloc,i = V_avail · u_i(1 + b x_i) / Σ u(1 + b x)              (b = balance bias, ±15 %)
V_rack,i  = max(0, V_req,i + φ (V_alloc,i − V_req,i)),  φ = 0.5  (rack flow compliance)
f_struct  = 0.02 + (1 − η) 0.18 + 0.10·hotspot                   (η = 1 closed, 0.45 open)
f_i       = max(f_struct, 1 − V_alloc,i / V_rack,i)              (starved racks draw hot air)
V_ing,i   = V_rack,i (1 − f_i)   ≤ V_alloc,i
bypass    = V_leak + Σ (V_alloc,i − V_ing,i)
Airflow conservation: V_sup = Σ V_ing + bypass  (residual reported; ≈ 1e-16)
T_in,target,i = T_s + f_i (T_return − T_s)  → lagged τ = 180 s
T_out,i   = T_in,i + Q_i / (ρc_p V_rack,i)       (null + NO_AIRFLOW if V_rack = 0)
Hotspot latch per rack: on > 27 °C, off < 26.5 °C
```

### 5.7 Hall energy balance

```
C dT_h/dt = 1000 (Q_IT + Q_fan + Q_env − Q_coil)     [W]
Q_env     = UA (T_amb − T_h)
Q_fan     = P_fan   (fan electricity dissipates into the air stream)
T_h is the bulk / return-air temperature.  Explicit Euler, dt = 1 s.
```

There is no temperature clamp. Values outside −60…200 °C raise a diagnostic warning
only; non-finite values stop the solver with a FAULT.

### 5.8 Chilled-water loop and plant

```
C_w = ṁ_nom c_p τ_loop = 22 · 4180 · 600 = 5.518 × 10⁷ J/K
C_w dT_chw/dt = 1000 (ΣQ_coil + Q_pump − Q_econ − Q_chiller)
T_ret,w   = T_chw + ΣQ_coil / (ṁ c_p)
Q_req     = Q_load + C_w (T_chw − T_set)/τ_loop / 1000          (chillers pull loop to setpoint)
Q_econ    = min(Q_econ,avail, Q_req)  when enabled
Q_econ,avail = min(220 kW, 0.72 ṁc_p (T_ret,w − T_amb), ṁc_p (T_ret,w − T_amb − 3 K))
Q_chiller = min(N_run · 350 kW, ṁc_p·12 K − Q_econ, Q_req − Q_econ)
unmet     = max(0, Q_req − Q_econ − Q_chiller)                    (capacity shortfall only)
COP       = 5.8 [1 − 0.012 max(0, T_amb − 25)] [1 + 0.022 (T_set − 7)],  clamped 2.4 … 7.5
P_chiller,target = Q_chiller,i / COP  → lagged τ = 90 s
P_pumps   = 9 kW · N_staged (0.3 + 0.7 f_flow)    (pump heat enters the water)
P_econ    = 1 kW + 5.5 kW · Q_econ / 220 kW       (when enabled)
```

### 5.9 Electrical

```
P_cooling  = P_fans + P_chillers + P_pumps + P_econ
P_overhead = 0.05 P_IT + P_fixed (12 kW default)
P_facility = P_IT + P_cooling + P_overhead
```

---

## 6. Engineering assumptions and their effect

| Assumption | Value | Effect |
|---|---|---|
| CRAC airflow corrected 0.62 → 2.17 m³/s | consistent with 34 kW @ 13 K | otherwise one CRAC could not carry its rating |
| Coil design point (return 31 °C, CHW 7 °C) | ε = 0.5413 | warm CHW setpoints limit coil capacity (realistic trade-off for R8) |
| Fan heat enters hall air | `fanHeatToAir: true` | ≈ 6–13 kW extra hall load; no unaccounted heat |
| Pump heat enters the water | `pumpHeatToWater: true` | adds to plant load |
| Critical fraction of rack load | 50 % | R2 can shed at most half of IT power |
| Rack flow compliance φ | 0.5 | over/under-supply partially changes rack airflow |
| Demand allocation weight k | 0.5 | half of air follows rack heat, half is uniform |
| Recirculation | 2 % base, +18 %·(1−η), +10 % hotspot | open containment ≈ 12 % structural recirc |
| CHW loop capacitance | from τ = 600 s | setpoint changes take tens of minutes to settle |
| Economizer | dry cooler + plate HX, 220 kW, 3 K approach | free cooling only when T_amb < T_ret,w − 3 K |
| Initial conditions | T_h,A 29.5 °C, T_h,B 26.5 °C, CHW 7 °C, lag states at their targets | short initial transient during the first ~30 min |
| Supply 18 °C, fan 100 %, damper 90 %, 1 chiller staged | defaults (not specified) | brain-OFF baseline PUE ≈ 1.69 |
| Hotspot hysteresis 27 / 26.5 °C | prevents chatter | — |

---

## 7. Controls (29)

| Group | Controls |
|---|---|
| Global (5) | season preset · ambient override (on/off + °C) · grid carbon intensity · weather spike injector (+5/+10/+20/+40 K) · spike clear |
| Hall A / Hall B (7 each) | supply air setpoint (L1) · CRAC fan speed (L2) · CRAC staging (L3) · damper opening + balance bias (L7) · containment (L9) · utilisation · workload skew |
| Plant (6) | CHW setpoint (L4) · chiller staging (L5) · economizer mode OFF/AUTO/FORCE (L6) · CHW flow % · fixed overhead kW · workload cap for deferrable load (L8) |
| Events (4) | fail selected CRAC · restore selected CRAC · fail selected chiller (+ restore) · force selected rack to 8 kW |

Every control has a tooltip stating what it changes, which physical variables it affects
and whether the effect is immediate or lagged. Changing a control never resets the
simulation. A manual change to a brain lever sets the command immediately and holds the
lever out of brain control for **600 s** (badge **MANUAL**); click the badge or *Release
all manual holds* to hand it back. The rack modal also offers *block airflow* (a test
fixture for zero-airflow faults).

---

## 8. Metrics (20)

| # | Metric | Formula | Green / Amber / Red |
|---|---|---|---|
| 1 | PUE | P_facility / P_IT | 1.20–1.40 / 1.40–1.70 / > 1.70 (< 1.20: review) |
| 2 | EER (fan-only) | 3.412 Q_air / P_fans | ≥ 35 / 20–35 / < 20 |
| 3 | System COP | Q_coils / P_cooling | ≥ 3 / 2–3 / < 2 |
| 4 | Chiller COP | Q_ch / P_ch,ss (curve COP at current conditions) | ≥ 5 / 3.8–5 / < 3.8 |
| 5 | Avg rack ΔT | mean(T_out − T_in) | 7–15 / 5–7, 15–18 / else |
| 6 | Avg inlet | mean T_in | 18–24 / 24–27 (or < 18) / > 27 |
| 7 | Max inlet | max T_in | ≤ 27 / 27–30 / > 30 |
| 8 | RCI_HI (simplified) | 100[1 − Σmax(0, T_in − 27)/(n·5)] | ≥ 95 / 80–95 / < 80 |
| 9 | RTI (project form) | 100 ΔT_avg / 12 K | 90–110 / 75–90, 110–125 / else |
| 10 | CCF | min(Σ CRAC cap, plant cap) / P_IT | 1.10–1.50 / 1.0–1.1, 1.5–2.0 / < 1 (> 2 review) |
| 11 | CUE | PUE · I_grid | < 0.55 / 0.55–0.70 / > 0.70 |
| 12 | SHI | ΣV(T_in − T_s) / ΣV(T_out − T_s) | < 0.10 / 0.10–0.25 / > 0.25 |
| 13 | Recirculation | 100 mean f_i | < 5 / 5–15 / > 15 % |
| 14 | Bypass | 100 (1 − ΣV_ing / V_sup) | < 10 / 10–25 / > 25 % |
| 15 | IT load | Σ Q_i | informational |
| 16 | Cooling power | P_fans + P_ch + P_pumps + P_econ | status on share of facility: < 55 / 55–70 / > 70 % |
| 17 | Envelope compliance | 100 N(18 ≤ T_in ≤ 27)/N | 100 / 90–99 / < 90 % |
| 18 | WUE | water L / IT kWh | < 0.5 / 0.5–1.8 / > 1.8 (always 0: no water process modelled) |
| 19 | Airflow adequacy | 100 Σmin(V_alloc, V_req)/ΣV_req | ≥ 95 / 85–95 / < 85 % |
| 20 | Hotspot spread | T_in,max − T_in,avg | < 3 / 3–6 / > 6 K |

Any metric whose denominator is zero or undefined shows **N/A** with the reason; no
number is fabricated. The METRIC REFERENCE tab lists the exact formula strings from
`config.js`, which are the ones implemented in `metrics.js` (checked by `test-metrics`).

---

## 9. The brain

### 9.1 Levers

| Lever | Scope | Range | Rate / interval |
|---|---|---|---|
| L1 supply setpoint | hall | 14–26 °C | 0.5 °C/min |
| L2 CRAC fan speed | hall | 30–100 % | 8 %/min |
| L3 CRAC staging | hall | 1…installed | 600 s (safety stage-up: 120 s) |
| L4 CHW setpoint | plant | 7–16 °C | 0.5 °C/min |
| L5 chiller staging | plant | 1–2 | 600 s (safety stage-up: 120 s) |
| L6 economizer | plant | OFF / AUTO / FORCE | 60 s |
| L7 damper balance bias | hall | ±15 % | 5 %/min |
| L8 workload cap (deferrable only) | plant | 40–100 % | shed 5 %/min, restore 2 %/min |
| L9 containment | hall | OPEN / CLOSED | 300 s |

For continuous levers the brain sets a target and the rate limiter moves the actual
command; discrete levers change immediately, subject to their minimum interval.

### 9.2 Rules

| Rule | Priority | Trigger → clear | Action |
|---|---|---|---|
| R1 High inlet | SAFETY | T_in,max > 26.0 → < 25.4 °C | L1 −0.5 (floor 15); L2 +8; L3 +1 if > 27 °C and a healthy standby exists; L4 −0.5 if coils are CHW-limited* |
| R2 Critical inlet | SAFETY | > 27.5 → < 26.9 °C | L8 −5 pp; L2 +8; L1 −0.5 (floor 14). Restores L8 at 2 pp/min once all halls < 25.4 °C |
| R3 CHW overload | SAFETY | T_chw > T_set + 2 K with chillers ≥ 95 % loaded, **or** no running chiller capacity while plant load exceeds economizer capacity* → T_chw ≤ T_set and capacity > 0 | L5 +1 healthy standby; L6 OFF → AUTO |
| R4 Low rack ΔT | STABILITY | ΔT_avg < 6 → > 7 K | L2 −5 (safety-checked); L7 toward balanced bias |
| R5 High rack ΔT | STABILITY | > 16 → < 15 K | L2 +6; L9 CLOSE if recirc > 15 % |
| R6 Recirculation | STABILITY | > 15 → < 12 % | L9 CLOSE; L2 +5 |
| R7 Overcooling | EFFICIENCY | T_in,avg < 20 and T_in,max < 24 → T_in,avg > 21 °C | L1 +0.5 (max 24); L2 −6 (min 40, safety-checked) |
| R8 CHW reset | EFFICIENCY | T_in,max < 26.5 °C for 5 evaluations, no overload, coils not CHW-limited after change | L4 +0.5 (max 15) |
| R9 Excess chillers | EFFICIENCY | load < 122.5 kW for 10 min with 2 running → > 192.5 kW | L5 → 1 if survivor ≥ 1.2 × load |
| R10 High chiller load | EFFICIENCY | load > 262.5 kW for 5 min → < 227.5 kW | L5 +1 |
| R11 Economizer | EFFICIENCY | AUTO, T_amb < T_ret,w − 4 K, capacity ≥ 5 kW → T_amb ≥ T_ret,w − 3 K | engage / disengage within AUTO |
| R12 Balancing | EFFICIENCY | inlet spread > 0.5 → < 0.3 K | L7 up to 2 pp toward the bias minimising predicted spread |

\* Documented extensions beyond the original rule text:

* **R1 → L4.** When the coil is CHW-limited, lowering the supply setpoint alone cannot help, so R1 also lowers the CHW setpoint.
* **R3 total chiller loss.** R3 triggers immediately on total loss of running chiller capacity. The specified trigger would otherwise wait about 18 minutes for the loop to drift 2 K.

Efficiency rules (and R4's fan reduction) are inhibited while any SAFETY rule is active.
Every cooling-reducing action is safety-checked first:

* the forward-predicted capacity must stay at least 1.05 × the heat load;
* predicted airflow adequacy must stay at or above 95 %;
* R8 runs an explicit coil-limit check.

### 9.3 Conflict resolution

Each evaluation follows these steps:

1. Update every rule's active state with hysteresis.
2. Collect proposals from rules that are not in cooldown.
3. Sort the proposals by priority (SAFETY < STABILITY < EFFICIENCY), then severity (descending), then rule order, then rule id.
4. Grant each lever to the first proposal that passes its checks. At most **one action per lever per evaluation** is applied; later claimants are recorded as `SUPPRESSED`.
5. Record manual holds as `BLOCKED_MANUAL`. When the blocked rule is a safety rule, this also raises an alarm.

A SAFETY rule that is active but can no longer act raises `SAFETY_UNRESOLVED` (for example, levers at their limits or no healthy standby). The brain never claims to fix what physics cannot.

### 9.4 Action log and explanations

Each applied action logs:

* time, rule, priority, lever, previous and new value;
* the observed trigger values and the safety checks;
* the expected effect, both forward-simulated and analytic: \(\Delta P_{fan} = n \cdot 3.2[(N_1/100)^3 - (N_0/100)^3]\), \(\Delta P_{ch} = Q/COP_1 - Q/COP_0\), \(\Delta PUE = \Delta P / P_{IT}\);
* the measured actual effect after 60 s, with the discrepancy.

Manual interventions are logged too. The log can be filtered by rule, lever and time, and exported to CSV. Decision explanations are assembled only from these recorded fields.

---

## 10. Diagnostics

The *Diagnostics* drawer shows:

* **Solver:** status and integration scheme.
* **Hall balances:** per-hall step and cumulative energy residual, absolute and normalised (about 1e-15).
* **Air side:** airflow residual, supply / ingested / bypass airflow, cooling demand vs delivered, unmet, installed vs active capacity, CRAC loading, coil limit.
* **Equipment:** per-CRAC state, speed, airflow, coil duty, capacity and fan power.
* **Plant:** load, required, chiller and economizer capacity, water-side transport capacity, chiller loading, and the air-to-water balance for the last step.
* **Numerical:** warnings and the solver log.

---

## 11. Tests

`node tests/run-all.js` runs 50 tests in about 9 s:

| Suite | Tests | Covers |
|---|---|---|
| `test-physics` | 13 | exact lags, affinity law, derived constants, coil rating, COP curve, weather, workload distribution, airflow conservation, recirculation, power identities, economizer limits, no RNG, bounded history |
| `test-metrics` | 6 | 20 definitions, legal statuses, every formula recomputed from outputs, every band boundary, N/A handling |
| `test-brain` | 13 | hysteresis, conflict resolution, efficiency inhibition, cooldown, manual hold + expiry, rate limits, staging intervals, brain-OFF inertness, expected/actual effects, bounded log, explanations |
| `test-determinism` | 4 | replay after reset, independent instances, clean reset, prediction does not mutate state |
| `test-acceptance` | 14 | spec Part XVI tests 1–14 (below) |

Acceptance tests (tolerance 1e-9 absolute unless noted):

1. **+40 K spike, brain OFF and ON.**
   * Ambient jumps by exactly 40 K, while thermal states do not.
   * Rack inlet follows the 180 s lag exactly.
   * Energy residual stays ≤ 1e-9 and capacity is respected every second; PUE equals its electrical definition.
   * The spike decays to \(40/e\) after 1800 s.
   * Brain ON: SAFETY rules act, and each logged action's trigger values satisfy its rule.
2. **CRAC failure.**
   * The failed unit's airflow, cooling and fan power go to 0, and hall capacity falls.
   * Inlets warm without jumping.
   * Brain ON: R1 stages the healthy standby.
3. **Fan affinity.** \(P_{50}/P_{100} = 0.125\) to 1e-15, both from the formula and from a simulated unit.
4. **60-minute convergence.**
   * Maximum normalised residual ≤ 1e-9 and cumulative balances ≤ 1e-9.
   * No warnings and all levers within their limits.
   * Over the final 30 minutes, max inlet varies by < 0.5 K with ≤ 2 direction reversals.
5. **Supply setpoint +2 °C.**
   * Each second, discharge follows the τ = 60 s lag and inlet the τ = 180 s lag to 1e-12.
   * The final rise in supply temperature is physically limited (≤ 2 K).
6. **All 29 controls, each applied mid-run to a twin simulator.**
   * No reset, intact history and accumulators, and finite state.
   * No instantaneous thermal change, and the 1 s response is bounded.
   * Each control's physical input changes immediately, and the effect has propagated into outputs after 15 minutes.
7. **Pause.** With injected fake timers, 200 stray timer callbacks after pause change nothing (byte-identical snapshot, outputs, diagnostics and alarms). Resume continues from the same instant.
8. **Determinism.** Reset-and-replay of a 2-hour script with failures, spikes and edits is bit-identical across state, metrics, decisions, equipment and history.
9. **Energy conservation.** Over 90 minutes, with economizer, failures and spike:
   * hall balance ≤ 1e-9 every step;
   * air-coil heat equals the CHW coil load;
   * pump heat equals pump power;
   * CHW balance (coils + pumps = chiller + economizer + storage) holds to ≤ 1e-6 kW.
10. **Capacity overload.**
    * Delivered ≤ capacity ≤ 34 kW × running units, unmet > 0, and racks deteriorate.
    * Brain ON (standby units unavailable): R1 acts and R2 sheds deferrable load.
11. **Zero airflow.**
    * A blocked rack causes no fault. It is flagged NO_AIRFLOW with exhaust and ΔT = N/A, an alarm is raised, and its heat stays in the hall balance.
    * With all CRACs failed, racks are STARVED with 100 % recirculation, and the hall heats with no clamp.
12. **Chiller failure.**
    * Capacity drops by 350 kW and the survivor carries the load at P = Q/COP.
    * If the only running chiller fails: overload and alarms, and the CHW warms.
    * Brain ON: R3 (SAFETY) stages the standby in the same evaluation.
    * With both chillers failed, SAFETY_UNRESOLVED is raised.
13. **Interval invariance.** 1 s, 60 s and 1800 s ticks give the same state, metrics and brain log at every 30-minute timestamp over 3 hours.
14. **Workload shedding.**
    * R2 sheds; each rack stays ≥ its critical share.
    * The target equals critical + deferrable × cap, and IT power follows the 120 s lag exactly.
    * Shedding runs at 5 pp/min and restoring at 2 pp/min.

---

## 12. Known limitations

* **Model structure:**
  * Hall air is a lumped node: one bulk/return temperature per hall, with a first-order local aisle lag at each rack inlet. There is no CFD and no stratification.
  * Rack airflow distribution is algebraic, with no pressure-network solver. Damper and bias effects are proportional allocations.
  * Containment and recirculation are represented by an efficiency factor plus starvation draw-through, not by geometry.
* **Not modelled:**
  * Humidity, latent load, dew point or condensation.
  * Water consumption; WUE is therefore always 0.
* **Equipment curves:**
  * The chiller COP is an illustrative linear curve with no part-load map. Capacity is the rated 350 kW at all conditions.
  * The economizer is a simplified effectiveness/approach model of an assumed dry-cooler plus plate HX.
  * Chiller power and CRAC fans use first-order lags. There is no compressor staging, start-up surge or minimum-load behaviour.
  * A failed chiller's pump stays staged; it keeps loop flow and draws power until the chiller is de-staged.
* **Brain behaviour:**
  * With the brain ON, efficiency optimisation (supply raised to about 23 °C, CHW to about 12.5–13.75 °C) trades away thermal margin. In the +40 K spike test, the brain-ON peak inlet (about 28 °C) is higher than the brain-OFF peak (about 22 °C at 18 °C supply and 7 °C CHW), and recovery relies on SAFETY rules and the slow CHW loop.
* **Validity:**
  * No manufacturer performance maps and no sensor calibration. Results are only as good as the stated assumptions.
  * This is not a validated digital twin and must not be presented as one without independent real-world validation.

---

## 13. Scope exclusions

Out of scope by design: no currency, tariffs, cost, ROI, payback, financial dashboards,
machine learning, predictive AI, external data APIs, or region-specific assumptions.
