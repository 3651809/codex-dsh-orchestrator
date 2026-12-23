import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Orchestrator } from '../src/orchestrator.mjs';

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parallel-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# parallel test repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function makeTask(id, extra = {}) {
  return {
    id,
    goal: `noop ${id}`,
    allowedPaths: [`src/${id}.mjs`],
    ...extra,
  };
}

function mockReviews() {
  return [
    { reviewer: 'r1', focus: 'contract', verdict: 'APPROVE', summary: 'ok' },
    { reviewer: 'r2', focus: 'integration', verdict: 'APPROVE', summary: 'ok' },
  ];
}

function makeResult(taskId, extra = {}) {
  return {
    sessionId: `session-${taskId}`,
    completed: true,
    exitCode: 0,
    timedOut: false,
    aborted: false,
    finalReason: 'completed',
    errors: [],
    policyDenials: [],
    finalText: `done ${taskId}`,
    workerReport: {
      status: 'done',
      summary: `done ${taskId}`,
      filesChanged: [],
      testsRun: [],
      notes: '',
    },
    readBoundary: 'host-readable',
    ...extra,
  };
}

function createFakeRunner({ delays = {}, manual = [] } = {}) {
  const manualIds = new Set(manual);
  const pending = new Map();
  const active = new Map();
  const calls = [];

  return {
    calls,
    active,
    release(taskId, extra = {}) {
      const resolver = pending.get(taskId);
      if (!resolver) return false;
      pending.delete(taskId);
      resolver(extra);
      return true;
    },
    async runTask(params) {
      const taskId = path.basename(params.worktreePath);
      calls.push({ taskId, mode: 'initial' });
      active.set(taskId, (active.get(taskId) || 0) + 1);
      try {
        if (manualIds.has(taskId)) {
          const extra = await new Promise((resolve) => pending.set(taskId, resolve));
          return makeResult(taskId, extra);
        }
        const delay = delays[taskId] ?? 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        else await Promise.resolve();
        fs.mkdirSync(path.join(params.worktreePath, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(params.worktreePath, 'src', `${taskId}.mjs`),
          `export const taskId = ${JSON.stringify(taskId)};\n`,
          'utf8'
        );
        return makeResult(taskId);
      } finally {
        const count = active.get(taskId) - 1;
        if (count > 0) active.set(taskId, count);
        else active.delete(taskId);
      }
    },
  };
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

async function waitForFile(filePath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

describe('Parallel orchestration regression tests', () => {
  let repoDir;
  let dataRoot;

  before(() => {
    repoDir = createTempGitRepo();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parallel-data-'));
  });

  after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it('initRun defaults to a dedicated integration branch and creates it', async () => {
    const orch = new Orchestrator({ dataRoot, runner: createFakeRunner() });
    const init = await orch.initRun({
      repoPath: repoDir,
      runId: 'default-branch',
      tasks: [makeTask('t1')],
    });

    assert.equal(init.integrationBranch, 'dsh-integration/default-branch');
    assert.notEqual(init.integrationBranch, 'main');
    assert.equal(init.baseBranch, 'main');

    const sha = execFileSync(
      'git',
      ['rev-parse', '--verify', `refs/heads/${init.integrationBranch}`],
      { cwd: repoDir }
    ).toString().trim();
    assert.ok(sha.length > 0);
  });

  it('defaults autoConcurrency to true and maxConcurrency to the widest DAG layer', async () => {
    const orch = new Orchestrator({ dataRoot, runner: createFakeRunner() });
    const init = await orch.initRun({
      repoPath: repoDir,
      runId: 'auto-concurrency',
      tasks: [
        makeTask('a'),
        makeTask('b'),
        makeTask('c'),
        makeTask('d', { dependsOn: ['a'] }),
        makeTask('e', { dependsOn: ['d'] }),
        makeTask('f', { dependsOn: ['d'] }),
      ],
    });

    assert.deepEqual(init.readyTaskIds, ['a', 'b', 'c']);
    const state = orch.store.load(init.runId);
    assert.equal(state.autoConcurrency, true);
    assert.equal(state.maxConcurrency, 3);
  });

  it('dispatch keeps results of fast-finishing tasks while other tasks start', async () => {
    const runner = createFakeRunner({
      delays: { 'task-fast': 0, 'task-mid': 15, 'task-slow': 30 },
    });
    const orch = new Orchestrator({ dataRoot, runner });
    await orch.initRun({
      repoPath: repoDir,
      runId: 'fast-results',
      tasks: [makeTask('task-fast'), makeTask('task-mid'), makeTask('task-slow')],
    });

    const dispatched = await orch.dispatch({ runId: 'fast-results' });
    assert.deepEqual(
      dispatched.dispatched.map((d) => d.taskId).sort(),
      ['task-fast', 'task-mid', 'task-slow']
    );

    const status = await waitForNoRunning(orch, 'fast-results');
    for (const id of ['task-fast', 'task-mid', 'task-slow']) {
      const task = status.tasks.find((t) => t.id === id);
      assert.equal(task.status, 'AWAITING_GATE', `${id} status`);
      assert.equal(task.sessionId, `session-${id}`, `${id} sessionId`);
      assert.equal(task.lastRun?.workerReport?.status, 'done', `${id} workerReport`);
    }

    const state = orch.store.load('fast-results');
    for (const id of ['task-fast', 'task-mid', 'task-slow']) {
      assert.equal(state.tasks[id].status, 'AWAITING_GATE', `${id} persisted status`);
      assert.equal(state.tasks[id].lastRun?.sessionId, `session-${id}`, `${id} persisted result`);
    }
    assert.equal(runner.calls.length, 3);
  });

  it('simultaneous dispatch calls obey explicit maxConcurrency: 1', async () => {
    const runner = createFakeRunner({ manual: ['p1', 'p2'] });
    const orch = new Orchestrator({ dataRoot, runner });
    await orch.initRun({
      repoPath: repoDir,
      runId: 'dispatch-race',
      maxConcurrency: 1,
      tasks: [makeTask('p1'), makeTask('p2')],
    });
    assert.equal(orch.store.load('dispatch-race').maxConcurrency, 1);

    const results = await Promise.all([
      orch.dispatch({ runId: 'dispatch-race' }),
      orch.dispatch({ runId: 'dispatch-race' }),
    ]);

    const dispatched = results.flatMap((r) => r.dispatched);
    const skipped = results.flatMap((r) => r.skipped);
    assert.equal(dispatched.length, 1);
    assert.ok(skipped.some((s) => /maxConcurrency/.test(s.reason)));
    assert.equal(runner.calls.length, 1);

    runner.release('p1');
    runner.release('p2');
    const status = await waitForNoRunning(orch, 'dispatch-race');
    const doneCount = status.tasks.filter((t) => t.status === 'AWAITING_GATE').length;
    const readyCount = status.tasks.filter((t) => t.status === 'READY').length;
    assert.equal(doneCount, 1);
    assert.equal(readyCount, 1);
  });

  it('parallel gateCheck calls persist every VERIFYING task with gateId and treeId, and merge without review rejects', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const taskIds = ['gate-1', 'gate-2', 'gate-3'];
    await orch.initRun({
      repoPath: repoDir,
      runId: 'parallel-gates',
      tasks: taskIds.map((id) => makeTask(id)),
    });

    const dispatched = await orch.dispatch({ runId: 'parallel-gates' });
    assert.equal(dispatched.dispatched.length, 3);
    const beforeGate = await waitForNoRunning(orch, 'parallel-gates');
    for (const id of taskIds) {
      assert.equal(beforeGate.tasks.find((t) => t.id === id).status, 'AWAITING_GATE');
    }

    const gates = await Promise.all(
      taskIds.map((taskId) => orch.gateCheck({ runId: 'parallel-gates', taskId }))
    );

    for (let i = 0; i < taskIds.length; i += 1) {
      const gate = gates[i];
      assert.equal(gate.passed, true, `${taskIds[i]} gate passed`);
      assert.equal(gate.status, 'VERIFYING', `${taskIds[i]} gate status`);
      assert.equal(typeof gate.gateId, 'string', `${taskIds[i]} gateId type`);
      assert.ok(gate.gateId.length > 0, `${taskIds[i]} gateId non-empty`);
      assert.equal(typeof gate.treeId, 'string', `${taskIds[i]} treeId type`);
      assert.ok(gate.treeId.length > 0, `${taskIds[i]} treeId non-empty`);
    }
    assert.equal(new Set(gates.map((g) => g.gateId)).size, taskIds.length);

    const afterGate = await orch.status({ runId: 'parallel-gates' });
    for (const id of taskIds) {
      assert.equal(afterGate.tasks.find((t) => t.id === id).status, 'VERIFYING', `${id} persisted`);
    }
    const state = orch.store.load('parallel-gates');
    for (const id of taskIds) {
      assert.equal(state.tasks[id].status, 'VERIFYING', `${id} state status`);
      assert.equal(typeof state.tasks[id].lastGate?.gateId, 'string', `${id} persisted gateId`);
      assert.equal(typeof state.tasks[id].lastGate?.treeId, 'string', `${id} persisted treeId`);
    }

    await assert.rejects(
      () => orch.merge({ runId: 'parallel-gates', taskId: taskIds[0] }),
      /review|approv|VERIFYING/i
    );
    const afterReject = await orch.status({ runId: 'parallel-gates' });
    assert.equal(afterReject.tasks.find((t) => t.id === taskIds[0]).status, 'VERIFYING');
  });

  it('records mock reviews, rejects stale approval after worktree change, and invalidates old approval on re-gate', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const taskId = 'review-task';
    const runId = 'review-stale';

    await orch.initRun({ repoPath: repoDir, runId, tasks: [makeTask(taskId)] });
    await orch.dispatch({ runId });
    await waitForNoRunning(orch, runId);

    const gate = await orch.gateCheck({ runId, taskId });
    assert.equal(gate.passed, true);
    assert.equal(gate.status, 'VERIFYING');

    await orch.recordReview({
      runId,
      taskId,
      attempt: gate.attempt,
      gateId: gate.gateId,
      reviews: mockReviews(),
    });
    const approved = await orch.status({ runId });
    assert.equal(approved.tasks.find((t) => t.id === taskId).status, 'APPROVED');

    const state = orch.store.load(runId);
    const worktreePath = state.tasks[taskId].worktreePath;
    assert.ok(worktreePath);
    fs.appendFileSync(
      path.join(worktreePath, 'src', `${taskId}.mjs`),
      'export const changedAfterApproval = true;\n',
      'utf8'
    );

    await assert.rejects(() => orch.merge({ runId, taskId }), /stale/i);

    const regate = await orch.gateCheck({ runId, taskId });
    assert.equal(regate.passed, true);
    assert.equal(regate.status, 'VERIFYING');
    assert.notEqual(regate.gateId, gate.gateId);

    const afterRegate = await orch.status({ runId });
    assert.equal(afterRegate.tasks.find((t) => t.id === taskId).status, 'VERIFYING');
    await assert.rejects(
      () => orch.merge({ runId, taskId }),
      /review|approv|VERIFYING|stale/i
    );
  });

  it('getDiff serves the approved gate snapshot after live worktree edits', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const runId = 'frozen-diff';
    const taskId = 'frozen-task';
    const unicodeFile = 'src/こんにちは-🚀.txt';
    const frozenLine = 'approved snapshot line ✓';

    await orch.initRun({
      repoPath: repoDir,
      runId,
      tasks: [makeTask(taskId, { allowedPaths: ['src/**'] })],
    });
    await orch.dispatch({ runId });
    await waitForNoRunning(orch, runId);

    const worktreePath = orch.store.load(runId).tasks[taskId].worktreePath;
    fs.writeFileSync(path.join(worktreePath, unicodeFile), `${frozenLine}\n`, 'utf8');

    const gate = await orch.gateCheck({ runId, taskId });
    assert.equal(gate.passed, true);
    assert.ok(gate.treeId);

    // Mutate the live worktree after the gate froze treeId.
    fs.appendFileSync(
      path.join(worktreePath, 'src', `${taskId}.mjs`),
      'export const liveEdit = true;\n',
      'utf8'
    );
    fs.writeFileSync(path.join(worktreePath, unicodeFile), 'live overwrite\n', 'utf8');
    fs.writeFileSync(path.join(worktreePath, 'src', 'live-only.txt'), 'live only\n', 'utf8');

    const diff = await orch.getDiff({ runId, taskId });
    assert.ok(diff.changedFiles.includes(unicodeFile), 'diff lists unicode snapshot file');
    assert.ok(diff.changedFiles.includes(`src/${taskId}.mjs`));
    assert.ok(!diff.changedFiles.includes('src/live-only.txt'), 'live-only file is not in snapshot');
    assert.ok(diff.patch.includes(frozenLine), 'patch includes approved snapshot content');
    assert.ok(!diff.patch.includes('live overwrite'));
    assert.ok(!diff.patch.includes('live-only'));
    assert.ok(!diff.patch.includes('liveEdit'));

    await orch.abort({ runId, cleanupWorktree: true });
  });

  it('rejects abort while a gate check is active', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const runId = 'abort-during-gate';
    const taskId = 'gate-task';
    const marker = `dsh-gate-active-${process.pid}-${Date.now()}`;
    const startedFile = path.join(os.tmpdir(), `${marker}-started`);
    const releaseFile = path.join(os.tmpdir(), `${marker}-release`);
    const waitScript = [
      "const fs=require('fs'),path=require('path'),os=require('os');",
      `const started=path.join(os.tmpdir(),'${marker}-started'),release=path.join(os.tmpdir(),'${marker}-release');`,
      "fs.writeFileSync(started,'1');",
      'const wait=new Int32Array(new SharedArrayBuffer(4));',
      'while(!fs.existsSync(release)){Atomics.wait(wait,0,0,10);}',
    ].join('');

    await orch.initRun({
      repoPath: repoDir,
      runId,
      tasks: [makeTask(taskId, { verifyCommands: [`node -e "${waitScript}"`] })],
    });
    await orch.dispatch({ runId });
    await waitForNoRunning(orch, runId);

    const gatePromise = orch.gateCheck({ runId, taskId });
    try {
      await waitForFile(startedFile);
      await assert.rejects(() => orch.abort({ runId, taskId }), /gate|abort|active/i);
      assert.notEqual(orch.store.load(runId).tasks[taskId].status, 'ABORTED');
    } finally {
      fs.writeFileSync(releaseFile, '1', 'utf8');
      await gatePromise.catch(() => {});
      fs.rmSync(startedFile, { force: true });
      fs.rmSync(releaseFile, { force: true });
    }

    const after = await orch.status({ runId });
    assert.equal(after.tasks.find((t) => t.id === taskId).status, 'VERIFYING');
    await orch.abort({ runId, cleanupWorktree: true });
  });

  it('rejects gating once merge has claimed the task', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const runId = 'gate-during-merge';
    const taskId = 'merge-task';

    await orch.initRun({ repoPath: repoDir, runId, tasks: [makeTask(taskId)] });
    await orch.dispatch({ runId });
    await waitForNoRunning(orch, runId);
    const gate = await orch.gateCheck({ runId, taskId });
    assert.equal(gate.passed, true);
    await orch.recordReview({
      runId,
      taskId,
      attempt: gate.attempt,
      gateId: gate.gateId,
      reviews: mockReviews(),
    });

    const mergePromise = orch.merge({ runId, taskId });
    // Let the serialized merge claim start before attempting to gate the task.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    try {
      await assert.rejects(() => orch.gateCheck({ runId, taskId }), /merge|gate|MERGED|status/i);
    } finally {
      const merged = await mergePromise;
      assert.equal(merged.merged, true);
    }

    await assert.rejects(() => orch.gateCheck({ runId, taskId }), /MERGED|status|gate/i);
  });

  it('grows maxConcurrency from 2 to 3 when prerequisite a merges while b is READY and c/d depend on a', async () => {
    const runner = createFakeRunner();
    const orch = new Orchestrator({ dataRoot, runner });
    const runId = 'peak-growth';

    await orch.initRun({
      repoPath: repoDir,
      runId,
      tasks: [
        makeTask('a'),
        makeTask('b'),
        makeTask('c', { dependsOn: ['a'] }),
        makeTask('d', { dependsOn: ['a'] }),
      ],
    });

    let state = orch.store.load(runId);
    assert.equal(state.maxConcurrency, 2);

    const dispatched = await orch.dispatch({ runId, taskIds: ['a'] });
    assert.deepEqual(dispatched.dispatched.map((d) => d.taskId), ['a']);

    const beforeMerge = await waitForNoRunning(orch, runId);
    assert.equal(beforeMerge.tasks.find((t) => t.id === 'a').status, 'AWAITING_GATE');
    assert.equal(beforeMerge.tasks.find((t) => t.id === 'b').status, 'READY');

    const gate = await orch.gateCheck({ runId, taskId: 'a' });
    assert.equal(gate.passed, true);
    await orch.recordReview({
      runId,
      taskId: 'a',
      attempt: gate.attempt,
      gateId: gate.gateId,
      reviews: mockReviews(),
    });

    const merged = await orch.merge({ runId, taskId: 'a' });
    assert.equal(merged.merged, true);
    assert.deepEqual([...merged.nextReadyTaskIds].sort(), ['b', 'c', 'd']);

    state = orch.store.load(runId);
    assert.equal(state.maxConcurrency, 3);
  });
});
