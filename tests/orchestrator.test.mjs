import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeTopologicalLayers, Orchestrator } from '../src/orchestrator.mjs';
import { buildHeadlessInvocation } from '../src/runners/headless.mjs';
import {
  buildSanitizedEnv,
  validatePermissionMode,
} from '../src/runners/interface.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_DSH = path.join(__dirname, 'mock-dsh.mjs');
const SERVER_MJS = path.join(__dirname, '..', 'src', 'server.mjs');

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const ok = true;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function readAuditRecords(dataRoot) {
  const file = path.join(dataRoot, 'dsh-home', 'mock-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function approveTask(orch, runId, taskId, gate) {
  const status = await orch.status({ runId });
  const task = status.tasks.find((t) => t.id === taskId);
  assert.ok(task, `Task "${taskId}" should be listed in status.`);
  assert.ok(gate.gateId, 'gateCheck should return a gateId.');
  return orch.recordReview({
    runId,
    taskId,
    attempt: task.attempt,
    gateId: gate.gateId,
    reviews: [
      { reviewer: 'a', focus: 'contract', verdict: 'APPROVE', summary: 'Matches the task contract.' },
      { reviewer: 'b', focus: 'integration', verdict: 'APPROVE', summary: 'Integrates cleanly.' },
    ],
  });
}

async function waitForNoRunning(orch, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await orch.status({ runId });
    if (!status.counts.RUNNING) return status;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for run "${runId}": ${JSON.stringify(status.counts)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function symlinkEscapeSupported(dataRoot) {
  const marker = path.join(dataRoot, 'dsh-home', 'mock-symlink-status.json');
  if (!fs.existsSync(marker)) return true;
  try {
    return JSON.parse(fs.readFileSync(marker, 'utf8')).created !== false;
  } catch {
    return true;
  }
}

describe('DAG validation & least-privilege policy', () => {
  it('computes topological layers correctly', () => {
    const layers = computeTopologicalLayers([
      { id: 'c', dependsOn: ['a', 'b'] },
      { id: 'a', dependsOn: [] },
      { id: 'b', dependsOn: [] },
      { id: 'd', dependsOn: ['c'] },
    ]);
    assert.deepEqual(layers, [['a', 'b'], ['c'], ['d']]);
  });

  it('rejects cycles and self-dependencies', () => {
    assert.throws(
      () => computeTopologicalLayers([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]),
      /Cycle detected/
    );
    assert.throws(
      () => computeTopologicalLayers([{ id: 'a', dependsOn: ['a'] }]),
      /cannot depend on itself/
    );
  });

  it('blocks elevated permission modes by default', () => {
    const prev = process.env.DSH_ALLOW_ELEVATED_PERMISSIONS;
    delete process.env.DSH_ALLOW_ELEVATED_PERMISSIONS;
    try {
      assert.equal(validatePermissionMode('workspace-write'), 'workspace-write');
      assert.equal(validatePermissionMode('read-only'), 'read-only');
      assert.throws(() => validatePermissionMode('full-access'), /least-privilege/);
      assert.throws(() => validatePermissionMode('auto'), /least-privilege/);
    } finally {
      if (prev !== undefined) process.env.DSH_ALLOW_ELEVATED_PERMISSIONS = prev;
    }
  });

  it('strips unrelated secrets and omits empty API keys', () => {
    const env = buildSanitizedEnv({
      dshHomeDir: '/tmp/isolated-dsh',
      sourceEnv: {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'ghp_secret',
        AWS_SECRET_ACCESS_KEY: 'aws_secret',
        DEEPSEEK_API_KEY: '',
        OPENAI_API_KEY: 'sk-valid',
      },
    });
    assert.equal(env.DSH_HOME, '/tmp/isolated-dsh');
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'DEEPSEEK_API_KEY'), false);
    assert.equal(env.OPENAI_API_KEY, 'sk-valid');
  });

  it('builds hardened docker invocation without mounting host HOME or .git', () => {
    const inv = buildHeadlessInvocation({
      dshBin: 'dsh',
      worktreePath: '/tmp/wt/task-1',
      sessionId: 'session-abc',
      permissionMode: 'workspace-write',
      approvalPolicy: 'never',
      sandboxMode: 'docker',
      dockerImage: 'local/dsh:pinned',
      dockerNetwork: 'bridge',
      env: { DEEPSEEK_API_KEY: 'sk-test', GITHUB_TOKEN: 'should-not-pass' },
    });
    assert.equal(inv.command, 'docker');
    assert.equal(inv.readBoundary, 'container-isolated');
    assert.ok(inv.args.includes('--read-only'));
    assert.ok(inv.args.includes('--cap-drop'));
    assert.ok(inv.args.includes('no-new-privileges'));
    assert.ok(inv.args.includes('/tmp/wt/task-1:/workspace:rw'));
    assert.ok(!inv.args.join(' ').includes('GITHUB_TOKEN'));
    assert.ok(inv.args.includes('--session-id'));
    assert.ok(inv.args.includes('session-abc'));
  });
});

describe('End-to-end orchestration with mock dsh', () => {
  let repoDir;
  let dataRoot;
  let prevGithub;
  let prevAws;
  let prevDsKey;

  before(() => {
    fs.chmodSync(MOCK_DSH, 0o755);
    repoDir = createTempGitRepo();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-data-'));
    prevGithub = process.env.GITHUB_TOKEN;
    prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    prevDsKey = process.env.DEEPSEEK_API_KEY;
    process.env.GITHUB_TOKEN = 'ghp_must_be_stripped';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws_must_be_stripped';
    process.env.DEEPSEEK_API_KEY = '';
  });

  after(() => {
    if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithub;
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDsKey;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it('refuses protected integrationBranch main/master', async () => {
    const orch = new Orchestrator({ dataRoot, runnerMode: 'headless', dshBin: MOCK_DSH });
    await assert.rejects(
      () => orch.initRun({
        repoPath: repoDir,
        baseBranch: 'main',
        integrationBranch: 'main',
        tasks: [{ id: 't1', goal: 'noop' }],
      }),
      /protected branch/
    );
  });

  it('runs dispatch -> gate fail -> revise (same sessionId) -> gate pass -> merge -> unlock dependent task', async () => {
    const orch = new Orchestrator({ dataRoot, runnerMode: 'headless', dshBin: MOCK_DSH });
    const init = await orch.initRun({
      repoPath: repoDir,
      runId: 'e2e-happy',
      baseBranch: 'main',
      integrationBranch: 'feat/e2e-happy',
      tasks: [
        {
          id: 'task-01-math',
          title: 'Implement add()',
          goal: 'MODE:FAIL_FIRST_PASS_REVISE Implement add(a, b) in src/math.mjs',
          allowedPaths: ['src/math.mjs'],
          verifyCommands: ['node -e "import(\'./src/math.mjs\').then(m=>{if(m.add(2,3)!==5)process.exit(1)})"'],
          acceptanceCriteria: ['add(2, 3) === 5'],
          maxRetries: 2,
        },
        {
          id: 'task-02-client',
          title: 'Implement client wrapper',
          dependsOn: ['task-01-math'],
          goal: 'MODE:CREATE_CLIENT Create src/client.mjs using add()',
          allowedPaths: ['src/client.mjs'],
          verifyCommands: ['node -e "import(\'./src/client.mjs\').then(m=>{if(m.sumTwo(4,6)!==10)process.exit(1)})"'],
          acceptanceCriteria: ['sumTwo(4, 6) === 10'],
        },
      ],
    });

    assert.deepEqual(init.readyTaskIds, ['task-01-math']);

    const d1 = await orch.dispatch({ runId: 'e2e-happy' });
    assert.equal(d1.dispatched.length, 1);
    assert.equal(d1.dispatched[0].taskId, 'task-01-math');

    const s1 = await waitForNoRunning(orch, 'e2e-happy');
    const t1 = s1.tasks.find((t) => t.id === 'task-01-math');
    assert.equal(t1.status, 'AWAITING_GATE');
    assert.equal(t1.sessionId, 'session-mock-task-01-math');
    assert.equal(t1.lastRun.workerReport.status, 'done');

    // Layer 1 gate fails due to buggy subtraction.
    const g1 = await orch.gateCheck({ runId: 'e2e-happy', taskId: 'task-01-math' });
    assert.equal(g1.passed, false);
    assert.equal(g1.status, 'GATE_FAILED');
    assert.equal(g1.canRevise, true);

    // Revise reuses sessionId and repeats policy flags.
    const r1 = await orch.revise({
      runId: 'e2e-happy',
      taskId: 'task-01-math',
      feedback: 'add(2, 3) returned -1; change subtraction to addition.',
    });
    assert.equal(r1.resumedSession, true);
    assert.equal(r1.sessionId, 'session-mock-task-01-math');

    const s2 = await waitForNoRunning(orch, 'e2e-happy');
    assert.equal(s2.tasks.find((t) => t.id === 'task-01-math').status, 'AWAITING_GATE');

    // Gate now passes!
    const g2 = await orch.gateCheck({ runId: 'e2e-happy', taskId: 'task-01-math' });
    assert.equal(g2.passed, true);
    assert.equal(g2.status, 'VERIFYING');
    assert.ok(g2.gateId);

    // Merge is rejected until the independent reviews approve this attempt/gate.
    await assert.rejects(
      () => orch.merge({ runId: 'e2e-happy', taskId: 'task-01-math' }),
      /approv|review|record|verdict/i
    );
    await approveTask(orch, 'e2e-happy', 'task-01-math', g2);

    // Diff preview works cleanly.
    const diff1 = await orch.getDiff({ runId: 'e2e-happy', taskId: 'task-01-math' });
    assert.ok(diff1.changedFiles.includes('src/math.mjs'));
    assert.ok(diff1.patch.includes('a + b'));

    // Merge unlocks task-02-client without touching main checkout.
    const m1 = await orch.merge({ runId: 'e2e-happy', taskId: 'task-01-math' });
    assert.equal(m1.merged, true);
    assert.deepEqual(m1.nextReadyTaskIds, ['task-02-client']);
    const headBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir }).toString().trim();
    assert.equal(headBranch, 'main');

    // Dispatch & complete dependent task.
    await orch.dispatch({ runId: 'e2e-happy' });
    await waitForNoRunning(orch, 'e2e-happy');
    const gClient = await orch.gateCheck({ runId: 'e2e-happy', taskId: 'task-02-client' });
    assert.equal(gClient.passed, true);
    assert.ok(gClient.gateId);
    await approveTask(orch, 'e2e-happy', 'task-02-client', gClient);
    const mClient = await orch.merge({ runId: 'e2e-happy', taskId: 'task-02-client' });
    assert.equal(mClient.merged, true);

    const finalStatus = await orch.status({ runId: 'e2e-happy' });
    assert.equal(finalStatus.allMerged, true);

    // Verify secret stripping and repeated flags on resume.
    const audits = readAuditRecords(dataRoot);
    assert.equal(audits.length, 3);
    for (const rec of audits) {
      assert.equal(rec.leakedGithubToken, false);
      assert.equal(rec.leakedAwsSecret, false);
      assert.equal(rec.emptyKeyShadowed, false);
      assert.equal(rec.permissionMode, 'workspace-write');
      assert.equal(rec.approvalPolicy, 'never');
    }
    assert.equal(audits[1].resumed, true);
    assert.equal(audits[1].sessionId, 'session-mock-task-01-math');
  });

  it('blocks forbidden paths and symlink escapes before running verifyCommands', async () => {
    const orch = new Orchestrator({ dataRoot, runnerMode: 'headless', dshBin: MOCK_DSH });
    await orch.initRun({
      repoPath: repoDir,
      runId: 'e2e-security',
      baseBranch: 'main',
      integrationBranch: 'feat/e2e-security',
      tasks: [
        {
          id: 't-forbidden',
          goal: 'MODE:OUT_OF_SCOPE touch forbidden workflow',
          allowedPaths: ['src/**'],
          verifyCommands: ['node -e "process.exit(0)"'],
        },
        {
          id: 't-symlink',
          goal: 'MODE:SYMLINK_ESCAPE symlink outside worktree',
          allowedPaths: ['src/**'],
          verifyCommands: ['node -e "process.exit(0)"'],
        },
      ],
    });

    await orch.dispatch({ runId: 'e2e-security' });
    await waitForNoRunning(orch, 'e2e-security');

    const batch = await orch.gateBatch({
      runId: 'e2e-security',
      taskIds: ['t-forbidden', 't-symlink'],
    });
    assert.equal(batch.runId, 'e2e-security');
    assert.ok(Array.isArray(batch.results));
    assert.equal(batch.results.length, 2);
    const gf = batch.results.find((r) => r.taskId === 't-forbidden');
    const gs = batch.results.find((r) => r.taskId === 't-symlink');
    assert.ok(gf, 'gateBatch should return gateCheck output for t-forbidden');
    assert.ok(gs, 'gateBatch should return gateCheck output for t-symlink');

    assert.equal(gf.passed, false);
    assert.equal(gf.skippedCommandsDueToSecurityViolation, true);
    assert.ok(gf.violations.some((v) => v.type === 'FORBIDDEN_PATH'));

    if (symlinkEscapeSupported(dataRoot)) {
      assert.equal(gs.passed, false);
      assert.equal(gs.skippedCommandsDueToSecurityViolation, true);
      assert.ok(gs.violations.some((v) => v.type === 'SYMLINK_ESCAPE'));
    } else {
      // Windows without symlink privileges: only the symlink-escape assertion is skipped.
      assert.equal(gs.runId, 'e2e-security');
      assert.equal(typeof gs.passed, 'boolean');
    }

    await orch.abort({ runId: 'e2e-security', cleanupWorktree: true });
  });

  it('records policy denials and marks run FAILED when final.reason.kind !== completed', async () => {
    const orch = new Orchestrator({ dataRoot, runnerMode: 'headless', dshBin: MOCK_DSH });
    await orch.initRun({
      repoPath: repoDir,
      runId: 'e2e-error',
      baseBranch: 'main',
      integrationBranch: 'feat/e2e-error',
      tasks: [{ id: 't-err', goal: 'MODE:TURN_ERROR trigger denial' }],
    });
    await orch.dispatch({ runId: 'e2e-error' });
    const st = await waitForNoRunning(orch, 'e2e-error');
    const t = st.tasks[0];
    assert.equal(t.status, 'FAILED');
    assert.equal(t.lastRun.completed, false);
    assert.equal(t.lastRun.policyDenials.length, 1);
    assert.equal(t.lastRun.policyDenials[0].code, 'AUTO_REVIEW_DENIED');
    await orch.abort({ runId: 'e2e-error', cleanupWorktree: true });
  });
});

describe('MCP stdio server roundtrip', () => {
  it('dsh_doctor reports missing dsh cleanly without leaking secret values', async () => {
    const { runDoctor } = await import('../src/doctor.mjs');
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-doc-'));
    try {
      const report = await runDoctor({
        dshBin: 'definitely-not-installed-dsh-binary',
        dataRoot: tmpData,
        env: { DEEPSEEK_API_KEY: 'sk-super-secret-value-12345' },
      });
      assert.equal(report.ready, false);
      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes('sk-super-secret-value-12345'));
      assert.equal(report.checks.find((c) => c.name === 'dsh')?.status, 'error');
      assert.equal(report.checks.find((c) => c.name === 'credentials')?.status, 'ok');
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it('MCP stdio server responds to initialize and lists all 11 tools', async () => {
    const mcpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-'));
    const child = spawn('node', [SERVER_MJS], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PLUGIN_DATA: mcpData },
    });

    try {
      const responses = [];
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.trim()) responses.push(JSON.parse(l));
        }
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);

      await new Promise((r) => setTimeout(r, 400));

      const initRes = responses.find((r) => r.id === 1);
      const listRes = responses.find((r) => r.id === 2);
      assert.equal(initRes?.result?.serverInfo?.name, 'dsh-orchestrator');
      assert.equal(listRes?.result?.tools?.length, 11);
      assert.ok(listRes.result.tools.some((t) => t.name === 'dsh_doctor'));
      assert.ok(listRes.result.tools.some((t) => t.name === 'dsh_gate_check'));
      assert.ok(listRes.result.tools.some((t) => t.name === 'dsh_gate_batch'));
      assert.ok(listRes.result.tools.some((t) => t.name === 'dsh_record_review'));
      assert.ok(listRes.result.tools.some((t) => t.name === 'dsh_revise'));
    } finally {
      child.kill('SIGTERM');
      fs.rmSync(mcpData, { recursive: true, force: true });
    }
  });
});
