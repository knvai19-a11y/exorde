'use strict';
/** Run every test file: `node tests/run-all.js`. Exit code 1 on any failure. */
const h = require('./harness.js');
const t0 = Date.now();
for (const f of ['test-physics', 'test-metrics', 'test-brain', 'test-determinism', 'test-acceptance']) {
  console.log('\n== ' + f + ' ==');
  require('./' + f + '.js');
}
const r = h.report();
console.log('elapsed ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
process.exitCode = r.failed ? 1 : 0;
