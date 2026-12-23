#!/usr/bin/env node
import { runDoctor } from '../src/doctor.mjs';

const report = await runDoctor();
const icon = { ok: 'OK', warn: 'WARN', info: 'INFO', error: 'FAIL' };

console.log(`dsh-orchestrator doctor — ready: ${report.ready ? 'YES' : 'NO'}`);
console.log(`runnerMode: ${report.runnerMode} | sandboxMode: ${report.sandboxMode} (${report.readBoundary})\n`);

for (const c of report.checks) {
  console.log(`[${icon[c.status] || c.status}] ${c.name}: ${c.detail}`);
}

if (report.nextSteps.length > 0) {
  console.log('\nNext steps:');
  for (const s of report.nextSteps) {
    console.log(`- ${s}`);
  }
}

process.exit(report.ready ? 0 : 1);
