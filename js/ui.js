/**
 * EXORDE BRAIN — User interface (render only)
 *
 * The UI formats values produced by physics.js / metrics.js / brain.js. It
 * never computes its own version of a physical quantity or metric.
 */
(function (root) {
  'use strict';
  const B = root.ExordeBrain;
  const HALLS = ['A', 'B'];
  const $ = id => document.getElementById(id);

  function el(tag, attrs, html) {
    const e = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      if (k === 'class') e.className = attrs[k];
      else if (k === 'tip') e.dataset.tip = attrs[k];
      else e.setAttribute(k, attrs[k]);
    }
    if (html !== undefined) e.innerHTML = html;
    return e;
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function fmt(v, d) { return v === null || v === undefined || !Number.isFinite(v) ? 'N/A' : v.toFixed(d); }

  function clockStr(t, cfg) {
    const tot = cfg.simulation.startHourOfDay * 3600 + t;
    const day = Math.floor(tot / 86400) + 1;
    const s = ((tot % 86400) + 86400) % 86400;
    const hh = String(Math.floor(s / 3600)).padStart(2, '0');
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(Math.floor(s % 60)).padStart(2, '0');
    return 'D' + day + ' ' + hh + ':' + mm + ':' + ss;
  }
  function shortClock(t, cfg) { return clockStr(t, cfg).slice(0, -3); }
  function elapsedStr(t) {
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h + 'h ' + String(m).padStart(2, '0') + 'm ' + String(s).padStart(2, '0') + 's';
  }

  // ---------------------------------------------------------------------
  // Tooltip
  // ---------------------------------------------------------------------
  function initTooltip() {
    const tip = $('tooltip');
    document.addEventListener('mouseover', e => {
      const t = e.target.closest('[data-tip]');
      if (!t) { tip.style.display = 'none'; return; }
      tip.textContent = t.dataset.tip;
      tip.style.display = 'block';
    });
    document.addEventListener('mousemove', e => {
      if (tip.style.display !== 'block') return;
      const w = tip.offsetWidth, h = tip.offsetHeight;
      let x = e.clientX + 14, y = e.clientY + 14;
      if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
      if (y + h > window.innerHeight - 8) y = e.clientY - h - 14;
      tip.style.left = x + 'px'; tip.style.top = y + 'px';
    });
  }

  // ---------------------------------------------------------------------
  // Charts: Chart.js when available, otherwise a minimal canvas fallback.
  // Instances are created once and updated in place.
  // ---------------------------------------------------------------------
  const GRID = '#e4e7ec', TICK = '#6b7785';

  class MiniChart {
    constructor(canvas, spec) { this.c = canvas; this.spec = spec; this.labels = []; this.data = spec.series.map(() => []); }
    update(labels, data) { this.labels = labels; this.data = data; this.draw(); }
    draw() {
      const c = this.c, dpr = window.devicePixelRatio || 1;
      const W = c.clientWidth, H = c.clientHeight;
      if (!W || !H) return;
      c.width = W * dpr; c.height = H * dpr;
      const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
      const series = this.spec.stacked ? this.stack() : this.data;
      let lo = Infinity, hi = -Infinity;
      for (const s of series) for (const v of s) if (v !== null && Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      if (!Number.isFinite(lo)) { g.fillStyle = TICK; g.fillText('No data', 10, 20); return; }
      if (this.spec.stacked) lo = 0;
      if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
      const pad = { l: 40, r: 8, t: 16, b: 18 };
      const n = this.labels.length;
      const X = i => pad.l + (n > 1 ? i / (n - 1) : 0) * (W - pad.l - pad.r);
      const Y = v => H - pad.b - (v - lo) / (hi - lo) * (H - pad.t - pad.b);
      g.strokeStyle = GRID; g.fillStyle = TICK; g.font = '9px ' + getComputedStyle(document.body).fontFamily;
      for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4; const y = Y(v); g.beginPath(); g.moveTo(pad.l, y); g.lineTo(W - pad.r, y); g.stroke(); g.fillText(v.toFixed(1), 2, y + 3); }
      if (n) { g.fillText(this.labels[0], pad.l, H - 4); g.fillText(this.labels[n - 1], W - pad.r - 60, H - 4); }
      series.forEach((s, k) => {
        const sp = this.spec.series[k];
        g.strokeStyle = sp.color; g.lineWidth = 1.3; g.setLineDash(sp.dash || []); g.beginPath();
        let started = false;
        for (let i = 0; i < n; i++) {
          if (s[i] === null || !Number.isFinite(s[i])) { started = false; continue; }
          if (!started) { g.moveTo(X(i), Y(s[i])); started = true; } else g.lineTo(X(i), Y(s[i]));
        }
        g.stroke();
      });
      g.setLineDash([]);
      if (!this.spec.hideLegend) {
        let x = pad.l;
        this.spec.series.forEach(sp => { g.fillStyle = sp.color; g.fillRect(x, 4, 8, 6); g.fillStyle = TICK; g.fillText(sp.label, x + 11, 10); x += g.measureText(sp.label).width + 24; });
      }
    }
    stack() {
      const acc = this.data[0] ? this.data[0].map(() => 0) : [];
      return this.data.map(s => s.map((v, i) => (acc[i] += (v || 0))));
    }
  }

  class ChartWrap {
    constructor(canvas, spec) {
      this.spec = spec;
      if (root.Chart) {
        this.kind = 'chartjs';
        this.chart = new root.Chart(canvas.getContext('2d'), {
          type: 'line',
          data: { labels: [], datasets: spec.series.map(s => ({ label: s.label, data: [], borderColor: s.color, backgroundColor: s.fill ? s.color + '55' : s.color, fill: s.fill ? (spec.stacked ? 'stack' : 'origin') : false, borderDash: s.dash || [], borderWidth: s.width || 1.3, pointRadius: 0, tension: 0, spanGaps: false })) },
          options: {
            animation: false, responsive: true, maintainAspectRatio: false, normalized: true,
            interaction: { mode: 'index', intersect: false },
            plugins: { legend: { display: !spec.hideLegend, labels: { color: '#9aa7b5', boxWidth: 9, boxHeight: 7, font: { size: 10 } } }, tooltip: { enabled: true, bodyFont: { size: 10 }, titleFont: { size: 10 } } },
            scales: {
              x: { ticks: { color: TICK, maxTicksLimit: 7, font: { size: 9 }, maxRotation: 0 }, grid: { color: GRID } },
              y: { stacked: !!spec.stacked, ticks: { color: TICK, font: { size: 9 } }, grid: { color: GRID }, beginAtZero: !!spec.stacked }
            }
          }
        });
      } else {
        this.kind = 'mini';
        this.chart = new MiniChart(canvas, spec);
      }
    }
    update(labels, data) {
      if (this.kind === 'chartjs') {
        this.chart.data.labels = labels;
        data.forEach((d, i) => { this.chart.data.datasets[i].data = d; });
        this.chart.update('none');
      } else this.chart.update(labels, data);
    }
    destroy() { if (this.kind === 'chartjs') this.chart.destroy(); }
  }

  function drawSpark(canvas, values, status) {
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    canvas.width = W * dpr; canvas.height = H * dpr;
    const g = canvas.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const v = values.filter(x => x !== null && Number.isFinite(x));
    if (v.length < 2) return;
    let lo = Math.min(...v), hi = Math.max(...v);
    if (hi - lo < 1e-9) { hi += 1e-6; lo -= 1e-6; }
    const col = { green: '#3ccf7a', amber: '#f0b429', red: '#ff5c5c', review: '#b18cff', info: '#8fa3b8', na: '#56626f' }[status] || '#8fa3b8';
    g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath();
    let started = false;
    values.forEach((x, i) => {
      if (x === null || !Number.isFinite(x)) { started = false; return; }
      const px = i / (values.length - 1) * (W - 2) + 1, py = H - 2 - (x - lo) / (hi - lo) * (H - 4);
      if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
    });
    g.stroke();
  }

  // ---------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------
  class UI {
    constructor(sim, hooks) {
      this.sim = sim;
      this.hooks = hooks;
      this.updaters = [];
      this.cards = {};
      this.charts = {};
      this.tab = 'control';
      this.modalRack = null;
      this.diagOpen = false;
      this.logSig = '';
    }

    get cfg() { return this.sim.cfg; }

    build() {
      initTooltip();
      if ($('appVer')) $('appVer').textContent = this.cfg.meta.version;
      const sel = $('intervalSel');
      for (const s of this.cfg.simulation.tickIntervalsSec) sel.appendChild(el('option', { value: s }, s < 60 ? s + ' s' : (s / 60) + ' min'));
      this.buildControls();
      this.buildCards();
      this.buildCharts();
      this.buildRackMap();
      this.buildRef();
      this.buildLogFilters();
      document.querySelectorAll('.nav-item[data-tab]').forEach(b => b.addEventListener('click', () => this.setTab(b.dataset.tab)));
      const gs = $('globalSearch');
      if (gs) gs.addEventListener('input', () => {
        const q = gs.value.trim().toLowerCase();
        if (!q) return;
        if (q.startsWith('r') || q.includes('rule') || q.includes('brain')) this.setTab('brain');
        else if (q.includes('rack')) this.setTab('racks');
        else if (q.includes('cost') || q.includes('opex') || q.includes('wue') || q.includes('tariff')) this.setTab('econ');
        else if (q.includes('metric') || q.includes('pue') || q.includes('formula')) this.setTab('ref');
        else if (q.includes('diag') || q.includes('balance')) this.setTab('diag');
        else if (q.includes('lever') || q.includes('fan') || q.includes('chw') || q.includes('pump')) this.setTab('ops');
        else this.setTab('control');
        if ($('refSearch') && (this.tab === 'ref')) { $('refSearch').value = gs.value; $('refSearch').dispatchEvent(new Event('input')); }
      });
      $('rackModal').addEventListener('click', e => { if (e.target.id === 'rackModal') this.closeModal(); });
    }

    setTab(t) {
      this.tab = t;
      document.querySelectorAll('.nav-item[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + t));
      this.logSig = '';
      this.render();
    }

    // ---------------- controls ----------------
    leverBadge(key) {
      const b = el('span', { class: 'badge user' }, 'USER');
      this.updaters.push(() => {
        if (!key) return;
        const lv = this.sim.bs.levers[key];
        const t = this.sim.state.t;
        const manual = lv.manualUntil !== null && t < lv.manualUntil;
        if (manual) { b.className = 'badge manual'; b.textContent = 'MANUAL ' + Math.ceil((lv.manualUntil - t) / 60) + 'm'; b.dataset.tip = 'Lever ' + key + ' is held by an operator change. Click to release it back to the brain.'; }
        else if (this.sim.bs.enabled) { b.className = 'badge brain'; b.textContent = 'BRAIN'; b.dataset.tip = 'Lever ' + key + ' is available to the brain. A manual change holds it for ' + this.cfg.brain.manualHoldSec / 60 + ' min.'; }
        else { b.className = 'badge user'; b.textContent = 'MANUAL'; b.dataset.tip = 'Brain is OFF: the operator has full control.'; }
      });
      if (key) { b.style.cursor = 'pointer'; b.addEventListener('click', () => this.hooks.onRelease(key)); }
      return b;
    }

    ctlShell(group, label, tipKey, leverKey) {
      const c = el('div', { class: 'ctl' });
      const top = el('div', { class: 'ctl-top' });
      top.appendChild(el('span', { class: 'ctl-label' }, esc(label)));
      top.appendChild(el('span', { class: 'info-i', tip: this.cfg.tooltips[tipKey] || tipKey }, 'i'));
      if (leverKey !== undefined) top.appendChild(this.leverBadge(leverKey));
      const val = el('span', { class: 'ctl-val' });
      top.appendChild(val);
      c.appendChild(top);
      group.appendChild(c);
      return { c, val };
    }

    range(group, o) {
      const { c, val } = this.ctlShell(group, o.label, o.tip, o.lever);
      const inp = el('input', { type: 'range', min: o.min, max: o.max, step: o.step });
      const sub = el('div', { class: 'ctl-sub' });
      c.appendChild(inp); if (o.sub) c.appendChild(sub);
      inp.addEventListener('input', () => { val.textContent = Number(inp.value).toFixed(o.d) + ' ' + o.unit; });
      inp.addEventListener('change', () => { this.hooks.onControl(o.path, Number(inp.value)); inp.blur(); });
      this.updaters.push(() => {
        const v = o.get();
        if (document.activeElement !== inp) { inp.value = v; val.textContent = v.toFixed(o.d) + ' ' + o.unit; }
        if (o.sub) sub.textContent = o.sub();
      });
    }

    select(group, o) {
      const { c, val } = this.ctlShell(group, o.label, o.tip, o.lever);
      const s = el('select');
      for (const [v, l] of o.options()) s.appendChild(el('option', { value: v }, l));
      const row = el('div', { class: 'ctl-row' }); row.appendChild(s); c.appendChild(row);
      const sub = el('div', { class: 'ctl-sub' }); if (o.sub) c.appendChild(sub);
      s.addEventListener('change', () => { this.hooks.onControl(o.path, o.numeric ? Number(s.value) : s.value); s.blur(); });
      this.updaters.push(() => {
        const v = String(o.get());
        if (document.activeElement !== s) s.value = v;
        val.textContent = '';
        if (o.sub) sub.textContent = o.sub();
      });
    }

    seg(group, o) {
      const { c } = this.ctlShell(group, o.label, o.tip, o.lever);
      const seg = el('div', { class: 'seg' });
      const btns = o.options.map(([v, l]) => { const b = el('button', {}, l); b.addEventListener('click', () => this.hooks.onControl(o.path, v)); seg.appendChild(b); return [v, b]; });
      c.appendChild(seg);
      this.updaters.push(() => { const cur = o.get(); for (const [v, b] of btns) b.classList.toggle('active', v === cur); });
    }

    buildControls() {
      const cfg = this.cfg, sim = this.sim, C = cfg.controls;
      const panel = $('controlPanel');
      const group = (title, note) => {
        const g = el('div', { class: 'ctl-sec' });
        g.appendChild(el('div', { class: 'ctl-sec-h' }, esc(title) + (note ? ' · ' + esc(note) : '')));
        const body = el('div', { class: 'ctl-body' }); g.appendChild(body); panel.appendChild(g); return body;
      };
      const st = () => sim.state;

      // ---- Global (5)
      const g = group('Global', '5');
      this.select(g, { label: 'Season preset', tip: 'season', path: 'season', options: () => Object.entries(cfg.weather.seasons).map(([k, s]) => [k, s.label + ' (' + s.meanC + ' ± ' + s.amplitudeK + ' °C)']), get: () => st().controls.season });
      {
        const { c, val } = this.ctlShell(g, 'Ambient override', 'ambientOverride');
        const row = el('div', { class: 'ctl-row' });
        const cb = el('input', { type: 'checkbox' });
        const inp = el('input', { type: 'range', min: cfg.weather.overrideRangeC.min, max: cfg.weather.overrideRangeC.max, step: 0.5 });
        inp.style.flex = '1';
        row.appendChild(cb); row.appendChild(inp); c.appendChild(row);
        cb.addEventListener('change', () => this.hooks.onControl('overrideActive', cb.checked));
        inp.addEventListener('input', () => { val.textContent = Number(inp.value).toFixed(1) + ' °C'; });
        inp.addEventListener('change', () => { this.hooks.onControl('overrideC', Number(inp.value)); inp.blur(); });
        this.updaters.push(() => { const s = st().controls; cb.checked = s.overrideActive; if (document.activeElement !== inp) inp.value = s.overrideC; val.textContent = (s.overrideActive ? 'ON ' : 'off ') + s.overrideC.toFixed(1) + ' °C'; inp.disabled = false; });
      }
      this.range(g, { label: 'Grid carbon intensity', tip: 'gridIntensity', path: 'gridIntensity', min: C.gridIntensity.min, max: C.gridIntensity.max, step: C.gridIntensity.step, d: 2, unit: 'kg/kWh', get: () => st().controls.gridIntensity });
      {
        const { c, val } = this.ctlShell(g, 'Outdoor RH override', 'rhOverride');
        const row = el('div', { class: 'ctl-row' });
        const cb = el('input', { type: 'checkbox' });
        const inp = el('input', { type: 'range', min: cfg.weather.overrideRhRangePct.min, max: cfg.weather.overrideRhRangePct.max, step: 1 });
        inp.style.flex = '1';
        row.appendChild(cb); row.appendChild(inp); c.appendChild(row);
        cb.addEventListener('change', () => this.hooks.onControl('rhOverrideActive', cb.checked));
        inp.addEventListener('input', () => { val.textContent = Number(inp.value).toFixed(0) + ' %'; });
        inp.addEventListener('change', () => { this.hooks.onControl('overrideRhPct', Number(inp.value)); inp.blur(); });
        this.updaters.push(() => { const s = st().controls; cb.checked = !!s.rhOverrideActive; if (document.activeElement !== inp) inp.value = s.overrideRhPct; val.textContent = (s.rhOverrideActive ? 'ON ' : 'off ') + Number(s.overrideRhPct).toFixed(0) + ' %'; });
      }
      this.range(g, { label: 'Electricity tariff', tip: 'electricityTariff', path: 'electricityTariff', min: C.electricityTariffUsdPerKWh.min, max: C.electricityTariffUsdPerKWh.max, step: C.electricityTariffUsdPerKWh.step, d: 3, unit: '$/kWh', get: () => st().controls.electricityTariffUsdPerKWh });
      this.range(g, { label: 'Water tariff', tip: 'waterTariff', path: 'waterTariff', min: C.waterTariffUsdPerM3.min, max: C.waterTariffUsdPerM3.max, step: C.waterTariffUsdPerM3.step, d: 2, unit: '$/m³', get: () => st().controls.waterTariffUsdPerM3 });
      this.select(g, { label: 'Rack density profile', tip: 'densityProfile', path: 'densityProfile', options: () => Object.entries(cfg.equipment.rack.densityProfiles).map(([k, p]) => [k, p.label]), get: () => st().controls.densityProfile || 'medium' });
      {
        const { c, val } = this.ctlShell(g, 'Weather spike injector', 'spike');
        const row = el('div', { class: 'ctl-row' });
        for (const k of cfg.weather.spikeOptionsK) { const b = el('button', { class: 'btn btn-sm' }, '+' + k + ' °C'); b.addEventListener('click', () => this.hooks.onEvent('injectSpike', [k])); row.appendChild(b); }
        c.appendChild(row);
        this.updaters.push(() => { val.textContent = 'ΔT ' + st().weather.spikeK.toFixed(2) + ' K'; });
      }
      {
        const { c } = this.ctlShell(g, 'Spike clear', 'spikeClear');
        const b = el('button', { class: 'btn btn-sm' }, 'Clear spike'); b.addEventListener('click', () => this.hooks.onEvent('clearSpike', []));
        c.appendChild(b);
      }

      // ---- Halls (7 each)
      for (const h of HALLS) {
        const hg = group(cfg.halls[h].name, cfg.halls[h].rackCount + ' racks · ' + cfg.halls[h].cracInstalled + ' CRAC · 7');
        const hc = () => st().controls.halls[h];
        const ht = () => st().targets.halls[h];
        const tgtSub = (f, d, u) => () => Math.abs(ht()[f] - hc()[f]) > 1e-6 ? 'command ' + hc()[f].toFixed(d) + ' → target ' + ht()[f].toFixed(d) + ' ' + u : '';
        this.range(hg, { label: 'Supply air setpoint', tip: 'supplySetpoint', lever: 'L1:' + h, path: 'hall.' + h + '.supplySetC', min: C.supplySetpointC.min, max: C.supplySetpointC.max, step: C.supplySetpointC.step, d: 2, unit: '°C', get: () => hc().supplySetC,
          sub: () => { const o = sim.out.halls[h]; return 'actual supply ' + fmt(o.hasSupply ? o.supplyC : null, 2) + ' °C' + (o.coilLimit !== 'NONE' ? ' · limited: ' + o.coilLimit : '') + (tgtSub('supplySetC', 2, '°C')() ? ' · ' + tgtSub('supplySetC', 2, '°C')() : ''); } });
        this.range(hg, { label: 'CRAC fan speed', tip: 'fanSpeed', lever: 'L2:' + h, path: 'hall.' + h + '.fanPct', min: C.fanSpeedPct.min, max: C.fanSpeedPct.max, step: C.fanSpeedPct.step, d: 1, unit: '%', get: () => hc().fanPct,
          sub: () => { const o = sim.out.halls[h]; return 'airflow ' + o.supplyAirflow.toFixed(2) + ' m³/s · fans ' + o.fanKw.toFixed(2) + ' kW' + (tgtSub('fanPct', 1, '%')() ? ' · ' + tgtSub('fanPct', 1, '%')() : ''); } });
        this.select(hg, { label: 'CRAC staging', tip: 'cracStaging', lever: 'L3:' + h, path: 'hall.' + h + '.cracCount', numeric: true, options: () => Array.from({ length: cfg.halls[h].cracInstalled }, (_, k) => [k + 1, (k + 1) + ' unit' + (k ? 's' : '')]), get: () => B.countTrue(hc().cracEnabled),
          sub: () => sim.out.halls[h].units.map(u => h + (u.index + 1) + ':' + (u.failed ? 'FAIL' : u.enabled ? u.speedPct.toFixed(0) + '%' : 'stby')).join('  ') });
        {
          const { c, val } = this.ctlShell(hg, 'Damper opening / balance', 'damper', 'L7:' + h);
          const r1 = el('input', { type: 'range', min: C.damperOpeningPct.min, max: C.damperOpeningPct.max, step: C.damperOpeningPct.step });
          const r2 = el('input', { type: 'range', min: C.damperBiasPct.min, max: C.damperBiasPct.max, step: C.damperBiasPct.step });
          const sub = el('div', { class: 'ctl-sub' });
          c.appendChild(el('div', { class: 'ctl-sub' }, 'opening %')); c.appendChild(r1);
          c.appendChild(el('div', { class: 'ctl-sub' }, 'balance bias % (L7)')); c.appendChild(r2); c.appendChild(sub);
          r1.addEventListener('change', () => { this.hooks.onControl('hall.' + h + '.damperPct', Number(r1.value)); r1.blur(); });
          r2.addEventListener('change', () => { this.hooks.onControl('hall.' + h + '.biasPct', Number(r2.value)); r2.blur(); });
          this.updaters.push(() => {
            if (document.activeElement !== r1) r1.value = hc().damperPct;
            if (document.activeElement !== r2) r2.value = hc().biasPct;
            val.textContent = hc().damperPct.toFixed(0) + '% / ' + (hc().biasPct >= 0 ? '+' : '') + hc().biasPct.toFixed(1) + '%';
            const o = sim.out.halls[h];
            sub.textContent = 'to racks ' + o.availableAirflow.toFixed(2) + ' m³/s · leak ' + o.leakAirflow.toFixed(2) + ' m³/s' + (tgtSub('biasPct', 1, '%')() ? ' · bias ' + tgtSub('biasPct', 1, '%')() : '');
          });
        }
        this.seg(hg, { label: 'Containment', tip: 'containment', lever: 'L9:' + h, path: 'hall.' + h + '.containment', options: [['CLOSED', 'CLOSED'], ['OPEN', 'OPEN']], get: () => hc().containmentClosed ? 'CLOSED' : 'OPEN' });
        this.range(hg, { label: 'Utilisation', tip: 'utilization', path: 'hall.' + h + '.utilPct', min: C.utilizationPct.min, max: C.utilizationPct.max, step: C.utilizationPct.step, d: 2, unit: '%', get: () => hc().utilPct,
          sub: () => 'demand ' + sim.out.halls[h].demandKw.toFixed(1) + ' kW · actual ' + sim.out.halls[h].itKw.toFixed(2) + ' kW' });
        this.range(hg, { label: 'Workload skew s', tip: 'skew', path: 'hall.' + h + '.skew', min: C.skew.min, max: C.skew.max, step: C.skew.step, d: 2, unit: '', get: () => hc().skew,
          sub: () => 'rack targets ' + sim.out.halls[h].racks.map(r => r.targetKw.toFixed(1)).join(' ') });
      }

      // ---- Plant (6)
      const pg = group('Plant', '2 × 350 kW chillers · 6');
      const pc = () => st().controls.plant;
      this.range(pg, { label: 'CHW setpoint', tip: 'chwSetpoint', lever: 'L4', path: 'plant.chwSetC', min: C.chwSetpointC.min, max: C.chwSetpointC.max, step: C.chwSetpointC.step, d: 2, unit: '°C', get: () => pc().chwSetC,
        sub: () => 'actual CHW ' + sim.out.plant.chwC.toFixed(2) + ' °C · return ' + sim.out.plant.returnWaterC.toFixed(2) + ' °C' + (Math.abs(st().targets.plant.chwSetC - pc().chwSetC) > 1e-6 ? ' · target ' + st().targets.plant.chwSetC.toFixed(2) : '') });
      this.select(pg, { label: 'Chiller staging', tip: 'chillerStaging', lever: 'L5', path: 'plant.chillerCount', numeric: true, options: () => [[1, '1 chiller'], [2, '2 chillers']], get: () => B.countTrue(pc().chillerEnabled),
        sub: () => sim.out.plant.chillers.map(c => 'CH' + (c.index + 1) + ':' + (c.failed ? 'FAIL' : c.enabled ? c.loadKw.toFixed(0) + 'kW' : 'stby')).join('  ') + ' · COP ' + sim.out.plant.cop.toFixed(2) });
      this.select(pg, { label: 'Economizer mode', tip: 'economizerMode', lever: 'L6', path: 'plant.economizerMode', options: () => cfg.levers.L6.options.map(o => [o, o]), get: () => pc().economizerMode,
        sub: () => { const e = sim.out.plant.econ; return (e.enabled ? 'ENABLED' : 'not running') + ' · avail ' + e.availableKw.toFixed(1) + ' kW · delivered ' + e.deliveredKw.toFixed(1) + ' kW'; } });
      this.range(pg, { label: 'Pump speed (CHW flow)', tip: 'pumpSpeed', lever: 'L10', path: 'plant.pumpSpeedPct', min: C.pumpSpeedPct.min, max: C.pumpSpeedPct.max, step: C.pumpSpeedPct.step, d: 0, unit: '%', get: () => pc().pumpSpeedPct !== undefined ? pc().pumpSpeedPct : pc().chwFlowPct,
        sub: () => sim.out.plant.flowKgs.toFixed(1) + ' kg/s · transport ' + sim.out.plant.transportCapKw.toFixed(0) + ' kW · pumps ' + sim.out.power.pumpsKw.toFixed(2) + ' kW · T_cond ' + fmt(sim.out.plant.condenserC, 1) + ' °C' });
      this.range(pg, { label: 'Fixed overhead', tip: 'fixedOverhead', path: 'plant.fixedOverheadKw', min: C.fixedOverheadKw.min, max: C.fixedOverheadKw.max, step: C.fixedOverheadKw.step, d: 1, unit: 'kW', get: () => pc().fixedOverheadKw });
      this.range(pg, { label: 'Workload cap (deferrable)', tip: 'workloadCap', lever: 'L8', path: 'plant.workloadCapPct', min: C.workloadCapPct.min, max: C.workloadCapPct.max, step: C.workloadCapPct.step, d: 1, unit: '%', get: () => pc().workloadCapPct,
        sub: () => 'critical protected ' + (sim.out.halls.A.criticalKw + sim.out.halls.B.criticalKw).toFixed(1) + ' kW' + (Math.abs(st().targets.plant.workloadCapPct - pc().workloadCapPct) > 1e-6 ? ' · target ' + st().targets.plant.workloadCapPct.toFixed(1) + '%' : '') });

      // ---- Events (4) + recovery
      const eg = group('Events', '4 + recovery');
      const cracOpts = HALLS.flatMap(h => Array.from({ length: cfg.halls[h].cracInstalled }, (_, j) => [h + ':' + j, 'CRAC ' + h + (j + 1)]));
      const evRow = (label, tip, opts, buttons) => {
        const { c, val } = this.ctlShell(eg, label, tip);
        const row = el('div', { class: 'ctl-row' });
        const s = el('select'); for (const [v, l] of opts) s.appendChild(el('option', { value: v }, l));
        row.appendChild(s);
        for (const [txt, cls, fn] of buttons) { const b = el('button', { class: 'btn btn-sm ' + cls }, txt); b.addEventListener('click', () => fn(s.value)); row.appendChild(b); }
        c.appendChild(row);
        return { s, val };
      };
      const cr = evRow('Fail selected CRAC', 'failCrac', cracOpts, [['Fail', 'btn-danger', v => { const [h, j] = v.split(':'); this.hooks.onEvent('failCrac', [h, +j]); }]]);
      const cr2 = evRow('Restore selected CRAC', 'restoreCrac', cracOpts, [['Restore', '', v => { const [h, j] = v.split(':'); this.hooks.onEvent('restoreCrac', [h, +j]); }]]);
      const chOpts = Array.from({ length: cfg.equipment.plant.chillersInstalled }, (_, k) => [k, 'Chiller ' + (k + 1)]);
      const ch = evRow('Fail / restore selected chiller', 'failChiller', chOpts, [['Fail', 'btn-danger', v => this.hooks.onEvent('failChiller', [+v])], ['Restore', '', v => this.hooks.onEvent('restoreChiller', [+v])]]);
      const rackOpts = HALLS.flatMap(h => Array.from({ length: cfg.halls[h].rackCount }, (_, i) => [h + ':' + i, h + '-' + String(i + 1).padStart(2, '0')]));
      const rk = evRow('Force rack to rated 8 kW', 'forceRack', rackOpts, [['Toggle', 'btn-warn', v => { const [h, i] = v.split(':'); this.hooks.onEvent('forceRack', [h, +i, !st().controls.forcedRacks[h][+i]]); }]]);
      {
        const { c } = this.ctlShell(eg, 'Equipment maintenance', 'maintain');
        const b = el('button', { class: 'btn btn-sm' }, 'Reset all health to 100 %');
        b.addEventListener('click', () => this.hooks.onEvent('maintainEquipment', []));
        c.appendChild(b);
      }
      this.updaters.push(() => {
        const fc = HALLS.flatMap(h => st().halls[h].cracs.map((u, j) => u.failed ? h + (j + 1) : null)).filter(Boolean);
        cr.val.textContent = fc.length ? 'failed: ' + fc.join(',') : 'all healthy';
        cr2.val.textContent = '';
        const fch = st().plant.chillers.map((c, k) => c.failed ? 'CH' + (k + 1) : null).filter(Boolean);
        ch.val.textContent = fch.length ? 'failed: ' + fch.join(',') : 'all healthy';
        const fr = HALLS.flatMap(h => st().controls.forcedRacks[h].map((f, i) => f ? h + '-' + String(i + 1).padStart(2, '0') : null)).filter(Boolean);
        rk.val.textContent = fr.length ? 'forced: ' + fr.join(',') : '';
      });
    }

    // ---------------- metric cards ----------------
    buildCards() {
      const grid = $('metricGrid');
      for (const d of this.cfg.metrics) {
        const card = el('div', { class: 'mcard' });
        card.innerHTML = '<div class="mcard-h"><span><span class="mcard-n">' + String(d.n).padStart(2, '0') + '</span>' + esc(d.name) + '</span><span class="pill"></span></div>' +
          '<div class="mcard-v"><span class="v"></span><span class="mcard-u">' + esc(d.unit) + '</span></div>' +
          '<div class="mcard-sub"><span class="trend"></span> <span class="s"></span></div><canvas></canvas>';
        grid.appendChild(card);
        this.cards[d.id] = { card, def: d, v: card.querySelector('.v'), pill: card.querySelector('.pill'), sub: card.querySelector('.s'), trend: card.querySelector('.trend'), canvas: card.querySelector('canvas') };
      }
    }

    cardSub(id, mv) {
      const o = this.sim.out, m = this.sim.m;
      switch (id) {
        case 'pue': return 'P_fac ' + o.power.facilityKw.toFixed(1) + ' kW';
        case 'eerFan': return 'Q_air ' + m.aggregates.qAirKw.toFixed(1) + ' / fans ' + o.power.fansKw.toFixed(2) + ' kW';
        case 'cop': return 'P_cool ' + o.power.coolingKw.toFixed(1) + ' kW';
        case 'chillerCop': return 'Q_ch ' + o.plant.chillerKw.toFixed(1) + ' kW · Q/P_lagged ' + fmt(mv.instantaneousRatio, 2);
        case 'maxInlet': return mv.rackId ? 'at ' + mv.rackId : '';
        case 'ccf': return 'avail ' + fmt(mv.availableKw, 1) + ' kW';
        case 'cue': return 'I_grid ' + this.sim.state.controls.gridIntensity.toFixed(2);
        case 'itLoad': return 'critical ' + fmt(mv.criticalKw, 1) + ' kW';
        case 'coolingPower': return fmt(mv.coolingSharePct, 1) + ' % of facility';
        case 'wue': return 'water ' + fmt(mv.waterL, 1) + ' L (no water process modelled)';
        case 'adequacy': return 'supply ' + m.aggregates.supplyAirflow.toFixed(2) + ' m³/s';
        case 'avgDeltaT': return 'n = ' + m.facility.nDeltaT + ' racks with airflow';
        default: return '';
      }
    }

    renderCards() {
      const sp = this.sim.sparks;
      for (const id of Object.keys(this.cards)) {
        const c = this.cards[id], mv = this.sim.m.values[id], d = c.def;
        c.card.className = 'mcard ' + mv.status;
        c.v.textContent = mv.value === null ? 'N/A' : mv.value.toFixed(d.decimals);
        c.pill.className = 'pill ' + mv.status;
        c.pill.textContent = { green: 'good', amber: 'watch', red: 'bad', review: 'review', info: 'info', na: 'n/a' }[mv.status];
        c.sub.textContent = mv.value === null ? mv.reason : this.cardSub(id, mv);
        const s = sp[id], k = s.length - 1, j = Math.max(0, k - 10);
        if (k > 0 && s[k] !== null && s[j] !== null) {
          const dv = s[k] - s[j];
          const tol = Math.pow(10, -d.decimals);
          c.trend.className = 'trend ' + (Math.abs(dv) < tol ? 'flat' : dv > 0 ? 'up' : 'down');
          c.trend.textContent = (Math.abs(dv) < tol ? '▬' : dv > 0 ? '▲' : '▼') + (Math.abs(dv) < tol ? '' : Math.abs(dv).toFixed(d.decimals));
        } else { c.trend.textContent = ''; }
        c.card.dataset.tip = d.fullName + '\n' + d.formula + '\n\n' + d.explanation + '\n\nGreen: ' + d.bandText.green + '\nAmber: ' + d.bandText.amber + '\nRed: ' + d.bandText.red +
          (mv.reason ? '\n\nNote: ' + mv.reason : '') + '\nTrend: change over the last ' + Math.min(10, k) + ' samples.';
        drawSpark(c.canvas, s, mv.status);
      }
    }

    // ---------------- charts ----------------
    buildCharts() {
      const rackColors = n => Array.from({ length: n }, (_, i) => 'hsl(' + (195 + i * (140 / Math.max(1, n - 1))) + ',70%,' + (55 + (i % 2) * 8) + '%)');
      for (const h of HALLS) {
        const cols = rackColors(this.cfg.halls[h].rackCount);
        const series = cols.map((c, i) => ({ label: h + '-' + String(i + 1).padStart(2, '0'), color: c, get: x => x.inlets[h][i] }));
        series.push({ label: '27 °C envelope limit', color: '#ff5c5c', dash: [4, 4], get: () => this.cfg.metrics.find(m => m.id === 'compliance').params.maxC });
        this.charts['inlet' + h] = { w: new ChartWrap($('chInlet' + h), { series, hideLegend: true }), series };
      }
      const pSeries = [
        { label: 'IT', color: '#4a90e2', fill: true, get: x => x.power.itKw },
        { label: 'CRAC fans', color: '#3ccf7a', fill: true, get: x => x.power.fansKw },
        { label: 'Chillers', color: '#f0b429', fill: true, get: x => x.power.chillerKw },
        { label: 'Pumps', color: '#b18cff', fill: true, get: x => x.power.pumpsKw },
        { label: 'Economizer', color: '#4cc2ff', fill: true, get: x => x.power.econKw },
        { label: 'Other overhead', color: '#8fa3b8', fill: true, get: x => x.power.overheadKw }
      ];
      this.charts.power = { w: new ChartWrap($('chPower'), { series: pSeries, stacked: true }), series: pSeries };
      const aSeries = [
        { label: 'Ambient (actual)', color: '#ff8a5c', get: x => x.ambientC },
        { label: 'Ambient (no spike)', color: '#ff8a5c', dash: [3, 3], get: x => x.ambientBaseC },
        { label: 'Supply A', color: '#4cc2ff', get: x => x.supplyC.A },
        { label: 'Supply B', color: '#3ccf7a', get: x => x.supplyC.B },
        { label: 'Return A', color: '#4cc2ff', dash: [2, 3], get: x => x.returnC.A },
        { label: 'Return B', color: '#3ccf7a', dash: [2, 3], get: x => x.returnC.B }
      ];
      this.charts.ambient = { w: new ChartWrap($('chAmbient'), { series: aSeries }), series: aSeries };
      const cSeries = [
        { label: 'Hall heat load (IT+fan+envelope)', color: '#ff8a5c', get: x => x.heatLoadKw },
        { label: 'Coil cooling delivered', color: '#3ccf7a', get: x => x.coilKw },
        { label: 'Available CRAC capacity', color: '#4cc2ff', dash: [4, 3], get: x => x.airCapacityKw },
        { label: 'Plant load', color: '#f0b429', get: x => x.plantLoadKw },
        { label: 'Plant capacity', color: '#f0b429', dash: [4, 3], get: x => x.plantCapacityKw }
      ];
      this.charts.capacity = { w: new ChartWrap($('chCapacity'), { series: cSeries }), series: cSeries };
      const wSeries = [
        { label: 'CHW supply (actual)', color: '#4cc2ff', get: x => x.chwC },
        { label: 'CHW setpoint', color: '#8fa3b8', dash: [4, 3], get: x => x.chwSetC },
        { label: 'CHW return', color: '#ff8a5c', get: x => x.chwReturnC }
      ];
      this.charts.chw = { w: new ChartWrap($('chChw'), { series: wSeries }), series: wSeries };
    }

    renderCharts() {
      const hist = this.sim.history;
      const labels = hist.map(x => shortClock(x.t, this.cfg));
      for (const k of Object.keys(this.charts)) {
        const c = this.charts[k];
        c.w.update(labels, c.series.map(s => hist.map(x => { const v = s.get(x); return v === null || v === undefined || !Number.isFinite(v) ? null : v; })));
      }
    }

    // ---------------- rack map ----------------
    buildRackMap() {
      const map = $('rackMap');
      this.tiles = {};
      for (const h of HALLS) {
        const col = el('div');
        const hd = el('div', { class: 'hall-map-h' });
        col.appendChild(hd);
        const grid = el('div', { class: 'hall-tiles' });
        grid.style.gridTemplateColumns = 'repeat(' + (h === 'A' ? 6 : 4) + ', 1fr)';
        col.appendChild(grid);
        map.appendChild(col);
        this.tiles[h] = { hd, list: [] };
        for (let i = 0; i < this.cfg.halls[h].rackCount; i++) {
          const t = el('div', { class: 'tile' });
          t.addEventListener('click', () => { this.modalRack = { h, i }; $('rackModal').classList.add('open'); this.renderModal(); });
          grid.appendChild(t);
          this.tiles[h].list.push(t);
        }
      }
    }

    tileClass(r) {
      const c = this.cfg.rackMap;
      if (r.coolingStatus === 'NO_AIRFLOW' || r.inletC > c.elevatedBelowC) return 'hot';
      if (r.inletC < c.coldBelowC) return 'cold';
      if (r.inletC < c.normalBelowC) return 'normal';
      return 'elevated';
    }

    renderRackMap() {
      for (const h of HALLS) {
        const ho = this.sim.out.halls[h], hs = this.sim.m.halls[h];
        this.tiles[h].hd.textContent = this.cfg.halls[h].name + ' · return ' + ho.returnC.toFixed(2) + ' °C · supply ' + fmt(ho.hasSupply ? ho.supplyC : null, 2) + ' °C · T_in max ' + hs.maxInletC.toFixed(2) + ' °C · IT ' + ho.itKw.toFixed(1) + ' kW';
        ho.racks.forEach((r, i) => {
          const t = this.tiles[h].list[i];
          t.className = 'tile ' + this.tileClass(r);
          const bad = r.coolingStatus !== 'OK';
          t.innerHTML = '<div class="tid"><span>' + r.id + '</span><span>' + r.loadKw.toFixed(2) + ' kW</span></div>' +
            'in ' + r.inletC.toFixed(2) + ' °C<br>out ' + (r.exhaustC === null ? 'N/A' : r.exhaustC.toFixed(2) + ' °C') + '<br>' +
            'air ' + r.rackAirflow.toFixed(3) + ' m³/s<br><span class="st' + (bad ? ' bad' : '') + '">' + r.coolingStatus + (r.forced ? ' · FORCED' : '') + (r.hotspot ? ' · HOTSPOT' : '') + '</span>';
        });
      }
    }

    closeModal() { this.modalRack = null; $('rackModal').classList.remove('open'); }

    renderModal() {
      if (!this.modalRack) return;
      const { h, i } = this.modalRack;
      const r = this.sim.out.halls[h].racks[i];
      const rows = [
        ['IT load (actual)', fmt(r.loadKw, 3) + ' kW'], ['Load target', fmt(r.targetKw, 3) + ' kW'], ['Demand (before cap)', fmt(r.demandKw, 3) + ' kW'], ['Critical (protected)', fmt(r.criticalKw, 3) + ' kW'],
        ['Inlet', fmt(r.inletC, 3) + ' °C'], ['Inlet mixing target', fmt(r.inletTargetC, 3) + ' °C (τ = 180 s)'], ['Exhaust', r.exhaustC === null ? 'N/A — no airflow through rack' : fmt(r.exhaustC, 3) + ' °C'], ['Rack ΔT', r.deltaTK === null ? 'N/A' : fmt(r.deltaTK, 3) + ' K'],
        ['Required airflow (ΔT 12 K)', fmt(r.reqAirflow, 4) + ' m³/s'], ['Supply air delivered to face', fmt(r.supplyAirflow, 4) + ' m³/s'], ['Air through rack', fmt(r.rackAirflow, 4) + ' m³/s'],
        ['Supply air ingested', fmt(r.ingestedAirflow, 4) + ' m³/s'], ['Recirculated air ingested', fmt(r.recircAirflow, 4) + ' m³/s'],
        ['Structural recirc. f_struct', fmt(100 * r.fStruct, 2) + ' %'], ['Total recirc. f', fmt(100 * r.fRecirc, 2) + ' %'], ['Hotspot term', r.hotspot ? 'active (+10 %)' : 'off'], ['Cooling status', r.coolingStatus]
      ];
      const card = $('rackModalCard');
      const ov = this.sim.state.controls.rackLoadOverrides[h][i];
      card.innerHTML = '<div class="widget-h"><span>Rack ' + r.id + '</span><span class="muted">live detail</span></div><table class="tbl">' + rows.map(x => '<tr><td class="muted">' + x[0] + '</td><td class="mono">' + esc(x[1]) + '</td></tr>').join('') + '</table>' +
        '<div class="ctl-row" style="margin-top:10px"><label>Per-rack load override [kW] <span class="info-i" data-tip="' + esc(this.cfg.tooltips.rackLoad) + '">i</span></label>' +
        '<div class="ctl-row" style="flex-direction:row;gap:6px"><input id="mLoad" type="number" min="0" max="8" step="0.1" value="' + (ov == null ? '' : ov) + '" placeholder="auto"><button class="btn btn-sm" id="mLoadSet">Apply</button><button class="btn btn-sm" id="mLoadClear">Clear</button></div></div>' +
        '<div class="ctl-row" style="margin-top:10px;flex-direction:row;gap:6px;flex-wrap:wrap"><button class="btn btn-warn" id="mForce">' + (r.forced ? 'Clear 8 kW force' : 'Force to 8 kW') + '</button>' +
        '<button class="btn btn-danger" id="mBlock" data-tip="Test fixture: zero rack airflow. Heat still enters the hall.">' + (r.blocked ? 'Unblock airflow' : 'Block airflow') + '</button>' +
        '<button class="btn" id="mClose" style="margin-left:auto">Close</button></div>';
      $('mForce').onclick = () => this.hooks.onEvent('forceRack', [h, i, !r.forced]);
      $('mBlock').onclick = () => this.hooks.onEvent('blockRackAirflow', [h, i, !r.blocked]);
      $('mClose').onclick = () => this.closeModal();
      $('mLoadSet').onclick = () => { const v = $('mLoad').value; this.hooks.onControl('rack.' + h + '.' + i + '.loadKw', v === '' ? null : Number(v)); };
      $('mLoadClear').onclick = () => this.hooks.onControl('rack.' + h + '.' + i + '.loadKw', null);
    }

    renderEquip() {
      const box = $('equipStatus'); if (!box) return;
      const o = this.sim.out, s = this.sim.state;
      let html = '';
      for (const h of HALLS) {
        html += '<div class="equip-card"><div class="title">Hall ' + h + ' CRACs</div>';
        for (const u of o.halls[h].units) {
          const st = s.halls[h].cracs[u.index];
          const label = u.failed ? '<span class="fail">FAILED</span>' : (u.running ? 'RUN ' + u.speedPct.toFixed(0) + '%' : (u.enabled ? 'enabled' : 'standby'));
          html += '<div class="row"><span>' + h + (u.index + 1) + '</span><span class="mono">' + label + ' · health ' + ((st.health || 1) * 100).toFixed(1) + '%</span></div>';
        }
        html += '</div>';
      }
      html += '<div class="equip-card"><div class="title">Chillers</div>';
      for (const c of o.plant.chillers) {
        const st = s.plant.chillers[c.index];
        const label = c.failed ? '<span class="fail">FAILED</span>' : (c.running ? 'RUN ' + c.loadKw.toFixed(0) + ' kW' : (c.enabled ? 'staged' : 'standby'));
        html += '<div class="row"><span>CH' + (c.index + 1) + '</span><span class="mono">' + label + ' · health ' + ((st.health || 1) * 100).toFixed(1) + '%</span></div>';
      }
      const np = o.plant.nPlusOne;
      html += '<div class="row"><span>N+1 margin</span><span class="mono ' + (np.ok ? 'delta pos' : 'delta neg') + '">' + (np.margin == null ? 'N/A' : (100 * np.margin).toFixed(0) + '% of design') + '</span></div>';
      html += '<div class="row"><span>T_cond / T_wb</span><span class="mono">' + fmt(o.plant.condenserC, 1) + ' / ' + fmt(o.ambient.wetBulbC, 1) + ' °C</span></div>';
      html += '<div class="row"><span>Tower water</span><span class="mono">' + (o.plant.water ? o.plant.water.totalLps.toFixed(4) : '0') + ' L/s</span></div>';
      html += '<div class="row"><span>UPS loss</span><span class="mono">' + fmt(o.power.upsKw, 2) + ' kW</span></div></div>';
      box.innerHTML = html;
    }

    renderEcon() {
      const e = this.sim.econ; if (!e) return;
      const cards = $('econCards');
      if (cards) {
        const items = [
          ['Electricity OPEX', '$' + e.elecCostUsd.toFixed(2), e.tariffElec.toFixed(3) + ' $/kWh'],
          ['Water OPEX', '$' + e.waterCostUsd.toFixed(2), e.waterL.toFixed(1) + ' L'],
          ['Maintenance', '$' + e.maintCostUsd.toFixed(2), 'running-hour rate'],
          ['Total OPEX', '$' + e.opexUsd.toFixed(2), 'elec + water + maint'],
          ['Carbon', e.carbonKg.toFixed(2) + ' kg', 'Scope-2'],
          ['Savings vs baseline', '$' + e.savings.usd.toFixed(2), (e.savings.pctOpex == null ? '—' : e.savings.pctOpex.toFixed(1) + '% OPEX')],
          ['Annualised OPEX', e.annual.opexUsd == null ? 'N/A' : '$' + e.annual.opexUsd.toFixed(0), '8760 h extrapolation'],
          ['Annualised savings', e.annual.savingsUsd == null ? 'N/A' : '$' + e.annual.savingsUsd.toFixed(0), 'same util factor']
        ];
        cards.innerHTML = items.map(([t, v, s]) => '<div class="mcard info"><div class="mcard-h"><span>' + esc(t) + '</span></div><div class="mcard-v"><span class="v">' + esc(v) + '</span></div><div class="mcard-sub">' + esc(s) + '</div></div>').join('');
      }
      const body = $('econBody');
      if (body) {
        const savCls = e.savings.usd >= 0 ? 'delta pos' : 'delta neg';
        body.innerHTML = [
          ['Facility energy', e.facilityKWh.toFixed(3) + ' kWh', 'baseline ' + e.baseline.facilityKWh.toFixed(3) + ' kWh'],
          ['Energy savings', e.savings.kWh.toFixed(3) + ' kWh', 'baseline − actual'],
          ['Water savings', e.savings.waterL.toFixed(2) + ' L', 'tower evap+blow+drift'],
          ['OPEX savings', '<span class="' + savCls + '">$' + e.savings.usd.toFixed(2) + '</span>', 'positive = intervention cheaper'],
          ['Instant $/h electricity', '$' + e.instantaneous.elecUsdPerH.toFixed(3) + '/h', 'P_facility · tariff'],
          ['Instant $/h water', '$' + e.instantaneous.waterUsdPerH.toFixed(4) + '/h', 'tower flow · tariff'],
          ['Annual facility energy', e.annual.facilityKWh == null ? 'N/A' : e.annual.facilityKWh.toFixed(0) + ' kWh/y', '× seasonal util factor'],
          ['Annual carbon', e.annual.carbonKg == null ? 'N/A' : e.annual.carbonKg.toFixed(0) + ' kg/y', 'grid intensity path']
        ].map(([k, v, n]) => '<div class="econ-kv"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div><div class="muted small">' + esc(n) + '</div></div>').join('');
      }
    }

    // ---------------- alarms / top bar ----------------
    renderTop() {
      const s = this.sim.state, o = this.sim.out, cfg = this.cfg;
      $('clock').textContent = clockStr(s.t, cfg);
      $('elapsed').textContent = elapsedStr(s.t);
      $('tbSeason').textContent = cfg.weather.seasons[s.controls.season].label + (s.controls.overrideActive ? ' · override' : '');
      $('tbAmbient').textContent = o.ambient.actualC.toFixed(2) + ' °C' + (s.weather.spikeK > 0.005 ? ' (spike +' + s.weather.spikeK.toFixed(2) + ')' : '');
      if ($('tbRh') && o.ambient.rhPct != null) {
        $('tbRh').textContent = o.ambient.rhPct.toFixed(0) + '% / ' + o.ambient.wetBulbC.toFixed(1) + ' °C';
      }
      const bb = $('btnBrain');
      bb.textContent = this.sim.bs.enabled ? 'BRAIN ON' : 'BRAIN OFF';
      bb.className = 'btn brain-toggle ' + (this.sim.bs.enabled ? 'on' : 'off');
      const active = Object.entries(this.sim.bs.rules).filter(([, r]) => r.active).map(([k]) => k);
      $('brainStatus').textContent = this.sim.bs.enabled ? this.sim.bs.priorityState + ' · ' + active.length + ' active rule' + (active.length === 1 ? '' : 's') : 'OFF — no automatic action';
      $('intervalSel').value = String(this.sim.intervalSec);
    }

    setRunState(text, cls) { const r = $('runState'); r.textContent = text; r.className = 'sidenav-foot ' + (cls || ''); }

    renderAlarms() {
      const bar = $('alarmBar');
      const al = this.sim.alarms;
      if (!al.length) { bar.innerHTML = '<div class="alarm ok">No active alarms · solver ' + this.sim.diagnostics.solverStatus + '</div>'; return; }
      const order = { critical: 0, warn: 1 };
      bar.innerHTML = al.slice().sort((a, b) => order[a.severity] - order[b.severity]).slice(0, 8).map(a => '<div class="alarm ' + a.severity + '"><b>' + a.code + '</b> · ' + esc(a.msg) + '</div>').join('') + (al.length > 8 ? '<div class="alarm warn">+' + (al.length - 8) + ' more (see Diagnostics)</div>' : '');
    }

    // ---------------- brain tab ----------------
    renderBrainState() {
      const sim = this.sim, bs = sim.bs, s = sim.state, cfg = this.cfg, o = sim.out;
      const active = cfg.brain.rules.flatMap(r => (r.scope === 'hall' ? HALLS : ['plant']).filter(sc => bs.rules[r.id + ':' + sc].active).map(sc => r.id + (sc === 'plant' ? '' : '·' + sc)));
      const cool = Object.entries(bs.rules).filter(([k, r]) => { const rule = cfg.brain.rules.find(x => x.id === k.split(':')[0]); return r.lastActionT !== null && s.t - r.lastActionT < rule.cooldownSec; }).map(([k, r]) => k + ' ' + (cfg.brain.rules.find(x => x.id === k.split(':')[0]).cooldownSec - (s.t - r.lastActionT)) + 's');
      const safety = sim.alarms.filter(a => a.severity === 'critical');
      let html = '<div class="panel-h">Brain state</div><div class="kv">' +
        '<div class="k">Mode</div><div class="v ' + (bs.enabled ? 'state-on' : 'state-off') + '">' + (bs.enabled ? 'BRAIN ON · evaluates every ' + cfg.simulation.brainIntervalSec + ' s' : 'BRAIN OFF') + '</div>' +
        '<div class="k">Priority state</div><div class="v">' + (bs.enabled ? bs.priorityState : '—') + '</div>' +
        '<div class="k">Evaluations</div><div class="v">' + bs.evalCount + (bs.lastEvalT !== null ? ' · last at ' + clockStr(bs.lastEvalT, cfg) : '') + '</div>' +
        '<div class="k">Active rules</div><div class="v">' + (active.join(', ') || 'none') + '</div>' +
        '<div class="k">Cooldowns</div><div class="v">' + (cool.join(', ') || 'none') + '</div>' +
        '<div class="k">Containment</div><div class="v">A ' + (s.controls.halls.A.containmentClosed ? 'CLOSED' : 'OPEN') + ' · B ' + (s.controls.halls.B.containmentClosed ? 'CLOSED' : 'OPEN') + '</div>' +
        '<div class="k">Chiller staging</div><div class="v">' + o.plant.nStaged + ' staged · ' + o.plant.nRunning + ' running · cap ' + o.plant.chillerCapKw.toFixed(0) + ' kW</div>' +
        '<div class="k">Economizer</div><div class="v">' + o.plant.econ.mode + (o.plant.econ.enabled ? ' · ENABLED ' + o.plant.econ.deliveredKw.toFixed(1) + ' kW' : ' · not running') + '</div>' +
        '<div class="k">Safety alarms</div><div class="v" style="color:' + (safety.length ? 'var(--red)' : 'var(--green)') + '">' + (safety.length ? safety.map(a => a.code).join(', ') : 'none') + '</div></div>';
      html += '<table class="tbl"><tr><th>Lever</th><th>Actual command</th><th>Target</th><th>Control</th><th>Last change</th><th></th></tr>';
      for (const k of B.LEVER_KEYS) {
        const lv = bs.levers[k];
        const manual = lv.manualUntil !== null && s.t < lv.manualUntil;
        const ctl = manual ? '<span class="badge manual">MANUAL ' + (lv.manualUntil - s.t) + ' s</span>' : (bs.enabled ? '<span class="badge brain">BRAIN</span>' : '<span class="badge user">MANUAL (brain off)</span>');
        html += '<tr><td>' + esc(B.leverLabel(k, cfg)) + '</td><td class="mono">' + esc(B.formatLever(k, B.getLever(s, k))) + '</td><td class="mono">' + esc(B.formatLever(k, B.getLeverTarget(s, k))) + '</td><td>' + ctl + '</td><td class="mono">' + (lv.lastChangeT === null ? '—' : shortClock(lv.lastChangeT, cfg) + ' ' + (lv.lastSource || '')) + '</td><td>' + (manual ? '<button class="btn btn-sm" data-release="' + k + '">release</button>' : '') + '</td></tr>';
      }
      html += '</table><div style="margin-top:8px"><button class="btn btn-sm" data-release="ALL">Release all manual holds</button></div>';
      const p = $('brainStatePanel');
      p.innerHTML = html;
      p.querySelectorAll('[data-release]').forEach(b => b.addEventListener('click', () => this.hooks.onRelease(b.dataset.release === 'ALL' ? null : b.dataset.release)));
    }

    renderRules() {
      const cfg = this.cfg, bs = this.sim.bs, t = this.sim.state.t;
      let html = '<tr><th>ID</th><th>Priority</th><th>Rule</th><th>Trigger</th><th>Clear</th><th>Action</th><th>Cooldown</th><th>Current state</th></tr>';
      for (const r of cfg.brain.rules) {
        const scopes = r.scope === 'hall' ? HALLS : ['plant'];
        const st = scopes.map(sc => {
          const rs = bs.rules[r.id + ':' + sc];
          const cd = rs.lastActionT !== null && t - rs.lastActionT < r.cooldownSec ? ' (cooldown ' + (r.cooldownSec - (t - rs.lastActionT)) + ' s)' : '';
          return (sc === 'plant' ? '' : sc + ': ') + '<span class="' + (rs.active ? 'state-on' : 'state-off') + '">' + (rs.active ? 'ACTIVE' : 'idle') + '</span>' + cd;
        }).join('<br>');
        html += '<tr><td class="mono">' + r.id + '</td><td>' + r.priority + '</td><td>' + esc(r.name) + '</td><td class="mono">' + esc(r.trigger) + '</td><td class="mono">' + esc(r.clear) + '</td><td>' + esc(r.action) + '</td><td class="mono">' + r.cooldownSec + ' s</td><td>' + (bs.enabled ? st : '<span class="state-off">brain off</span>') + '</td></tr>';
      }
      $('ruleTable').innerHTML = html;
    }

    buildLogFilters() {
      const fr = $('fRule'), fl = $('fLever');
      fr.appendChild(el('option', { value: '' }, 'All rules'));
      for (const r of this.cfg.brain.rules) fr.appendChild(el('option', { value: r.id }, r.id + ' ' + r.name));
      fr.appendChild(el('option', { value: 'MANUAL' }, 'MANUAL / events'));
      fl.appendChild(el('option', { value: '' }, 'All levers'));
      for (const k of Object.keys(this.cfg.levers)) fl.appendChild(el('option', { value: k }, k + ' ' + this.cfg.levers[k].name));
      for (const id of ['fRule', 'fLever', 'fFrom', 'fTo']) $(id).addEventListener('input', () => { this.logSig = ''; this.renderLog(); });
      $('btnCsv').addEventListener('click', () => this.exportCsv());
    }

    filteredLog() {
      const rule = $('fRule').value, lever = $('fLever').value;
      const from = $('fFrom').value === '' ? -Infinity : Number($('fFrom').value) * 60;
      const to = $('fTo').value === '' ? Infinity : Number($('fTo').value) * 60;
      return this.sim.bs.log.filter(e => (!rule || e.ruleId === rule) && (!lever || (e.lever && e.lever.split(':')[0] === lever)) && e.t >= from && e.t <= to);
    }

    renderLog() {
      const log = this.sim.bs.log;
      const sig = log.length + ':' + (log.length ? log[log.length - 1].id : 0) + ':' + log.filter(e => e.status === 'MEASURED').length;
      if (sig === this.logSig) return;
      this.logSig = sig;
      const rows = this.filteredLog();
      $('logCount').textContent = rows.length + ' entries match (of ' + log.length + ' stored, bounded at ' + this.cfg.simulation.maxActionLogEntries + '). Showing newest 300. Expected = model forward-simulation over the measurement horizon; actual = measured change after the horizon.';
      const B_ = B;
      let html = '<tr><th>#</th><th>Sim time</th><th>Lever</th><th>Prev → New</th><th>Rule</th><th>Priority</th><th>Trigger values</th><th>Safety checks</th><th>Expected effect</th><th>Actual effect</th><th>Status</th></tr>';
      for (const e of rows.slice(-300).reverse()) {
        const trig = Object.entries(e.trigger || {}).map(([k, v]) => k + '=' + (typeof v === 'number' ? v.toFixed(2) : v)).join('<br>');
        const chk = (e.safetyChecks || []).map(c => '<span class="' + (c.pass ? 'chk-pass' : 'chk-fail') + '">' + (c.pass ? '✓' : '✗') + '</span> ' + esc(c.name)).join('<br>');
        const exp = e.expected ? e.expected.tracked.map(x => esc(x.label) + ' ' + B_.fmtDelta(x.predictedDelta, x.unit)).join('<br>') + (e.expected.analytic && e.expected.analytic.formula ? '<br><span class="muted">' + esc(B_.analyticText(e.expected.analytic)) + '</span>' : '') : '—';
        const act = e.actual ? e.actual.tracked.map((x, i) => esc(e.expected.tracked[i].label) + ' ' + B_.fmtDelta(x.actualDelta, e.expected.tracked[i].unit) + ' <span class="muted">(Δ ' + B_.fmtDelta(x.discrepancy, '') + ')</span>').join('<br>') : (e.expected ? '<span class="muted">pending</span>' : '—');
        html += '<tr><td>' + e.id + '</td><td>' + clockStr(e.t, this.cfg) + '</td><td>' + esc(e.leverName) + '</td><td>' + esc(e.prev) + ' → ' + esc(e.next) + '</td><td>' + e.ruleId + (e.note ? '<br><span class="muted">' + esc(e.note) + '</span>' : '') + '</td><td>' + e.priority + '</td><td>' + trig + '</td><td>' + chk + '</td><td>' + exp + '</td><td>' + act + '</td><td>' + e.status + '</td></tr>';
      }
      $('logTable').innerHTML = html;
    }

    exportCsv() {
      const rows = this.filteredLog();
      const q = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
      const head = ['id', 'sim_time_s', 'clock', 'lever', 'prev', 'new', 'rule', 'priority', 'trigger', 'safety_checks', 'expected', 'analytic', 'actual', 'status', 'note'];
      const lines = [head.join(',')];
      for (const e of rows) {
        lines.push([
          e.id, e.t, clockStr(e.t, this.cfg), e.leverName, e.prev, e.next, e.ruleId, e.priority,
          Object.entries(e.trigger || {}).map(([k, v]) => k + '=' + v).join('; '),
          (e.safetyChecks || []).map(c => (c.pass ? 'PASS ' : 'FAIL ') + c.name + ' (' + c.detail + ')').join('; '),
          e.expected ? e.expected.tracked.map(x => x.label + ' ' + x.predictedDelta).join('; ') : '',
          e.expected && e.expected.analytic ? B.analyticText(e.expected.analytic) : '',
          e.actual ? e.actual.tracked.map((x, i) => e.expected.tracked[i].label + ' ' + x.actualDelta + ' (discrepancy ' + x.discrepancy + ')').join('; ') : '',
          e.status, e.note
        ].map(q).join(','));
      }
      const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'exorde-brain-action-log-t' + this.sim.state.t + '.csv';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    renderDecisions() {
      const ds = this.sim.bs.decisions.slice(-15).reverse();
      if (!ds.length) { $('decisionList').innerHTML = '<div class="muted">No decisions yet' + (this.sim.bs.enabled ? '.' : ' — brain is OFF.') + '</div>'; return; }
      let html = '';
      for (const d of ds) {
        for (const x of B.explainDecision(d, this.sim.bs, this.cfg)) {
          html += '<div class="decision ' + x.result + '"><div class="dh">' + clockStr(x.t, this.cfg) + ' · ' + x.ruleId + ' · ' + esc(x.leverKey) + ' · ' + x.result + '</div>' + x.lines.map((l, i) => '<div>' + (i + 1) + '. ' + esc(l) + '</div>').join('') + '</div>';
        }
      }
      $('decisionList').innerHTML = html;
    }

    // ---------------- reference tab ----------------
    buildRef() {
      $('refSearch').addEventListener('input', () => this.renderRef());
      this.renderRef();
    }
    renderRef() {
      const q = $('refSearch').value.trim().toLowerCase();
      let html = '<tr><th>#</th><th>Metric</th><th>Formula (as implemented)</th><th>Units</th><th>Interpretation</th><th>Green</th><th>Amber</th><th>Red</th><th>Model limitations</th></tr>';
      for (const d of this.cfg.metrics) {
        const text = [d.name, d.fullName, d.formula, d.explanation, d.limitations, d.unit].join(' ').toLowerCase();
        if (q && !text.includes(q)) continue;
        html += '<tr><td class="mono">' + d.n + '</td><td><b>' + esc(d.name) + '</b><br><span class="muted">' + esc(d.fullName) + '</span></td><td class="formula">' + esc(d.formula) + '</td><td class="mono">' + esc(d.unit || '—') + '</td><td>' + esc(d.explanation) + '</td><td class="g">' + esc(d.bandText.green) + '</td><td class="a">' + esc(d.bandText.amber) + '</td><td class="r">' + esc(d.bandText.red) + '</td><td class="muted">' + esc(d.limitations) + '</td></tr>';
      }
      $('refTable').innerHTML = html;
    }

    // ---------------- diagnostics ----------------
    renderDiag() {
      const d = this.sim.diagnostics, cfg = this.cfg;
      const e = v => (v === null || v === undefined) ? 'N/A' : (Math.abs(v) < 1e-3 && v !== 0 ? v.toExponential(3) : v.toFixed(4));
      const tbl = (rows, head) => '<table class="tbl">' + (head ? '<tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr>' : '') + rows.map(r => '<tr>' + r.map((c, i) => '<td' + (i ? ' class="mono"' : '') + '>' + c + '</td>').join('') + '</tr>').join('') + '</table>';
      let html = '<div class="diag-sec"><h4>Solver</h4>' + tbl([
        ['Status', '<b style="color:' + (d.solverStatus === 'OK' ? 'var(--green)' : 'var(--red)') + '">' + d.solverStatus + '</b>' + (d.fault ? ' — ' + esc(d.fault.errors.join('; ')) : '')],
        ['Integration', 'fixed Δt = ' + d.internalStepSec + ' s · explicit energy balance + exact first-order lags'],
        ['Simulated time', clockStr(d.t, cfg) + ' (' + d.t + ' s)'],
        ['Plausible temperature range', cfg.simulation.plausibleTempC.min + ' … ' + cfg.simulation.plausibleTempC.max + ' °C (warning only, never clamped)']
      ]) + '</div>';
      html += '<div class="diag-sec"><h4>Energy balance by hall</h4>' + tbl(HALLS.map(h => {
        const x = d.halls[h];
        return ['Hall ' + h, e(x.stepResidualKw) + ' kW', e(x.stepNormalized), e(x.cumulativeResidualKJ) + ' kJ', e(x.cumulativeNormalized)];
      }).concat([['CHW loop', e(d.plant.stepResidualKw) + ' kW', e(d.plant.stepNormalized), e(d.plant.cumulativeResidualKJ) + ' kJ', e(d.plant.cumulativeNormalized)]]),
        ['Node', 'Step residual Q_in − Q_out − C ΔT/Δt', 'Normalised', 'Cumulative Σ(Q_in−Q_out)Δt − C(T−T₀)', 'Normalised']) +
        '<div class="muted small">Air→water (last step): Σ hall coil heat − CHW coil load = ' + e(d.plant.airCoilsToWaterKw) + ' kW · coil + pump heat − (chiller + economizer + loop storage) = ' + e(d.plant.airToWaterBalanceKw) + ' kW</div></div>';
      html += '<div class="diag-sec"><h4>Air side</h4>' + tbl(HALLS.map(h => {
        const x = d.halls[h];
        return ['Hall ' + h, x.supplyAirflow.toFixed(3), x.ingestedAirflow.toFixed(3), x.bypassAirflow.toFixed(3), e(x.airflowResidual), x.heatLoadKw.toFixed(2) + ' (IT ' + x.itKw.toFixed(1) + ', fan ' + x.fanHeatKw.toFixed(2) + ', env ' + x.envKw.toFixed(2) + ')', x.deliveredKw.toFixed(2), x.capacityKw.toFixed(2), x.unmetKw.toFixed(2), x.installedKw.toFixed(0), fmt(x.cracLoadingPct, 1), x.coilLimit];
      }), ['Hall', 'Supply m³/s', 'Ingested m³/s', 'Bypass m³/s', 'Airflow residual', 'Cooling demand kW', 'Delivered kW', 'Active cap. kW', 'Unmet kW', 'Installed kW', 'CRAC load %', 'Coil limit']) + '</div>';
      html += '<div class="diag-sec"><h4>CRAC units</h4>' + tbl(HALLS.flatMap(h => d.halls[h].units.map(u => [u.id, u.failed ? '<span style="color:var(--red)">FAILED</span>' : (u.enabled ? 'running' : 'standby'), u.speedPct.toFixed(2) + ' %', u.airflow.toFixed(3), u.coilKw.toFixed(2), u.capacityKw.toFixed(2), u.fanKw.toFixed(3), u.limit]))
        , ['Unit', 'State', 'Speed', 'Airflow m³/s', 'Coil kW', 'Capacity kW', 'Fan kW', 'Limit']) + '</div>';
      const p = d.plant;
      html += '<div class="diag-sec"><h4>Chilled-water plant</h4>' + tbl([
        ['Plant heat load (coils + pump heat)', p.loadKw.toFixed(2) + ' kW'], ['Required (incl. return-to-setpoint)', p.requiredKw.toFixed(2) + ' kW'],
        ['Chiller delivered', p.chillerKw.toFixed(2) + ' kW'], ['Economizer delivered / available', p.econKw.toFixed(2) + ' / ' + p.econAvailableKw.toFixed(2) + ' kW'],
        ['Unmet (capacity shortfall)', p.unmetKw.toFixed(2) + ' kW'], ['Installed / active chiller capacity', p.installedKw.toFixed(0) + ' / ' + p.activeKw.toFixed(0) + ' kW'],
        ['Water-side transport capacity', p.transportCapKw.toFixed(1) + ' kW'], ['Chiller loading', fmt(p.chillerLoadingPct, 1) + ' %'], ['COP (curve)', p.cop.toFixed(3)]
      ]) + tbl(p.chillers.map(c => ['Chiller ' + c.id, c.failed ? '<span style="color:var(--red)">FAILED</span>' : (c.enabled ? 'staged' : 'standby'), c.loadKw.toFixed(2), c.powerKw.toFixed(3), c.powerTargetKw.toFixed(3)]), ['Unit', 'State', 'Load kW', 'Power kW', 'Power target kW']) + '</div>';
      html += '<div class="diag-sec"><h4>Numerical warnings &amp; invalid states</h4>' + (d.warnings.length || d.log.length ? tbl(d.warnings.map(w => [w.level, esc(w.msg)]).concat(d.log.map(l => [l.level + ' @' + l.t, esc(l.msg)]))) : '<div class="muted">None.</div>') + '</div>';
      $('diagBody').innerHTML = html;
    }

    // ---------------- main render ----------------
    render() {
      this.renderTop();
      this.renderAlarms();
      for (const u of this.updaters) u();
      if (this.tab === 'control') {
        this.renderCards();
        this.renderCharts();
        this.renderEquip();
      } else if (this.tab === 'ops') {
        /* controls via updaters */
      } else if (this.tab === 'racks') {
        this.renderRackMap();
      } else if (this.tab === 'brain') {
        this.renderBrainState();
        this.renderRules();
        this.renderLog();
        this.renderDecisions();
      } else if (this.tab === 'econ') {
        this.renderEcon();
      } else if (this.tab === 'diag') {
        this.renderDiag();
      }
      if (this.modalRack) this.renderModal();
    }

    destroy() { for (const k of Object.keys(this.charts)) this.charts[k].w.destroy(); this.charts = {}; }
  }

  root.ExordeUI = { UI, clockStr };
})(window);
