/**
 * EXORDE BRAIN — Application wiring (browser entry point)
 */
(function () {
  'use strict';
  const { Simulator, Scheduler } = window.ExordeSim;
  const $ = id => document.getElementById(id);

  const sim = new Simulator();
  let scheduler = null;

  function safe(fn) {
    try { fn(); } catch (err) { console.error(err); alert('Control rejected: ' + err.message); }
    ui.render();
    updateRunState();
  }

  const ui = new window.ExordeUI.UI(sim, {
    onControl: (path, value) => safe(() => sim.control(path, value)),
    onEvent: (name, args) => safe(() => sim[name].apply(sim, args)),
    onRelease: key => safe(() => sim.releaseManual(key))
  });

  function updateRunState() {
    if (sim.fault) ui.setRunState('SOLVER FAULT — paused', 'fault');
    else if (scheduler.running) ui.setRunState('RUNNING · +' + sim.intervalSec + ' s/tick', 'running');
    else ui.setRunState('PAUSED · states frozen', 'paused');
    $('btnPause').disabled = !scheduler.running;
    $('btnResume').disabled = scheduler.running || !!sim.fault;
    $('btnStep').disabled = scheduler.running || !!sim.fault;
  }

  scheduler = new Scheduler(sim, () => { ui.render(); updateRunState(); });

  ui.build();
  $('intervalSel').addEventListener('change', e => safe(() => sim.setIntervalSec(Number(e.target.value))));
  $('btnPause').addEventListener('click', () => { scheduler.pause(); updateRunState(); });
  $('btnResume').addEventListener('click', () => { scheduler.start(); updateRunState(); });
  $('btnStep').addEventListener('click', () => safe(() => sim.tick()));
  $('btnReset').addEventListener('click', () => {
    const wasRunning = scheduler.running;
    scheduler.pause();
    sim.reset();
    ui.logSig = '';
    ui.render();
    if (wasRunning) scheduler.start();
    updateRunState();
  });
  $('btnBrain').addEventListener('click', () => safe(() => sim.setBrainEnabled(!sim.bs.enabled)));
  if ($('btnDiag')) $('btnDiag').addEventListener('click', () => { ui.setTab('diag'); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') ui.closeModal(); });

  ui.render();
  scheduler.start();
  updateRunState();
  window.EXORDE = { sim, ui, scheduler };
})();
