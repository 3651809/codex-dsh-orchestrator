import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/orchestrator.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { readApiKeyEnvNamesFromSettings, resolveSdkModelRoute } from '../src/runners/sdk.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SDK = path.join(__dirname, 'mock-dsh-sdk.mjs');
const MCP_CONFIG_PATH = path.join(__dirname, '..', 'codex', '.mcp.json');

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sdk-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# sdk test\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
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

function writeTempSdkMock(eventScript) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sdk-temp-mock-'));
  const file = path.join(dir, 'mock-sdk-temp.mjs');
  const source = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
const profileIdx = args.indexOf('--profile');
if (profileIdx < 0 || args[profileIdx + 1] !== 'sdk') {
  process.stderr.write('mock temp sdk: expected --profile sdk\\n');
  process.exit(1);
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let sessionId = null;

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = frame;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }
  if (method === 'session/working-directory/set' || method === 'session/resume') {
    if (params && params.sessionId) sessionId = params.sessionId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    sessionId = (params && params.sessionId) || sessionId;
    send({ jsonrpc: '2.0', id, result: {} });
    const emit = (event) => send({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId, event },
    });
${eventScript}
    return;
  }
  if (method === 'session/wait') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'shutdown') {
    send({ jsonrpc: '2.0', id, result: {} });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method: ' + method } });
  }
});
`;
  fs.writeFileSync(file, source, 'utf8');
  try {
    fs.chmodSync(file, 0o755);
  } catch {
    // Windows has no executable bit; the runner invokes .mjs mocks via Node.
  }
  return { dir, file };
}

describe('Default dsh --profile sdk runner', () => {
  let repoDir;
  let dataRoot;
  let fakeDshHome;
  let prevGithub;
  let prevAws;

  before(() => {
    fs.chmodSync(MOCK_SDK, 0o755);
    repoDir = createTempGitRepo();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sdk-data-'));
    fakeDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sdk-home-'));
    fs.writeFileSync(
      path.join(fakeDshHome, 'settings.yaml'),
      'agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-pro\n',
      'utf8'
    );
    fs.writeFileSync(path.join(fakeDshHome, '.credentials.yaml'), 'dummy: true\n', 'utf8');
    prevGithub = process.env.GITHUB_TOKEN;
    prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.GITHUB_TOKEN = 'ghp_sdk_must_strip';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws_sdk_must_strip';
  });

  after(() => {
    if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithub;
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(fakeDshHome, { recursive: true, force: true });
  });

  it('codex/.mcp.json declares no variables prompt for zero-config install', () => {
    const mcp = JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, 'utf8'));
    assert.equal(mcp.variables, undefined);
    assert.equal(mcp.mcpServers['dsh-orchestrator'].variables, undefined);
    assert.equal(mcp.mcpServers['dsh-orchestrator'].env.DSH_HOST, 'codex');
  });

  it('reads agent-default-model from ~/.dsh/settings.yaml', () => {
    const route = resolveSdkModelRoute({ dshHomeDir: fakeDshHome, sourceEnv: {} });
    assert.equal(route.provider, 'deepseek-official');
    assert.equal(route.model, 'deepseek-v4-pro');
  });

  it('falls back to llm-pi-ai.defaultModel and collects apiKeyEnv names for third-party providers', () => {
    const thirdPartyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-3p-home-'));
    try {
      fs.writeFileSync(
        path.join(thirdPartyHome, 'settings.yaml'),
        [
          'llm-pi-ai:',
          '  defaultModel:',
          '    provider: my-sub-provider',
          '    model: custom-coder-v1',
          '  providers:',
          '    my-sub-provider:',
          '      apiKeyEnv: MY_SUB_API_KEY',
          '      baseURL: https://example.com/v1',
        ].join('\n'),
        'utf8'
      );
      const route = resolveSdkModelRoute({ dshHomeDir: thirdPartyHome, sourceEnv: {} });
      assert.equal(route.provider, 'my-sub-provider');
      assert.equal(route.model, 'custom-coder-v1');
      assert.deepEqual(readApiKeyEnvNamesFromSettings(thirdPartyHome), ['MY_SUB_API_KEY']);
    } finally {
      fs.rmSync(thirdPartyHome, { recursive: true, force: true });
    }
  });

  it('runs full SDK JSON-RPC loop reusing $DSH_HOME, stripping secrets, and resuming sessions', async () => {
    const orch = new Orchestrator({
      dataRoot,
      dshBin: MOCK_SDK,
      sdkDshHome: fakeDshHome,
    });
    assert.equal(orch.runnerMode, 'sdk');

    const init = await orch.initRun({
      repoPath: repoDir,
      runId: 'sdk-e2e',
      baseBranch: 'main',
      integrationBranch: 'feat/sdk-e2e',
      tasks: [
        {
          id: 't1-math',
          goal: 'MODE:FAIL_FIRST_PASS_REVISE add()',
          allowedPaths: ['src/math.mjs'],
          verifyCommands: ['node -e "import(\'./src/math.mjs\').then(m=>{if(m.add(2,3)!==5)process.exit(1)})"'],
          maxRetries: 2,
        },
        {
          id: 't2-client',
          dependsOn: ['t1-math'],
          goal: 'MODE:CREATE_CLIENT client wrapper',
          allowedPaths: ['src/client.mjs'],
          verifyCommands: ['node -e "import(\'./src/client.mjs\').then(m=>{if(m.sumTwo(4,6)!==10)process.exit(1)})"'],
        },
      ],
    });
    assert.equal(init.runnerMode, 'sdk');

    await orch.dispatch({ runId: 'sdk-e2e' });
    const s1 = await orch.status({ runId: 'sdk-e2e', waitSeconds: 10 });
    assert.equal(s1.tasks.find((t) => t.id === 't1-math').status, 'AWAITING_GATE');
    const sid1 = s1.tasks.find((t) => t.id === 't1-math').sessionId;
    assert.ok(sid1 && sid1.startsWith('session-'));

    // Gate fails first attempt (subtraction bug).
    const g1 = await orch.gateCheck({ runId: 'sdk-e2e', taskId: 't1-math' });
    assert.equal(g1.passed, false);

    // Revise resumes exact same session via session/resume.
    const r1 = await orch.revise({ runId: 'sdk-e2e', taskId: 't1-math', feedback: 'Use addition.' });
    assert.equal(r1.resumedSession, true);
    assert.equal(r1.sessionId, sid1);

    await orch.status({ runId: 'sdk-e2e', waitSeconds: 10 });
    const g2 = await orch.gateCheck({ runId: 'sdk-e2e', taskId: 't1-math' });
    assert.equal(g2.passed, true);
    assert.ok(g2.gateId);

    // Merge is rejected until reviews approve this attempt/gate.
    await assert.rejects(
      () => orch.merge({ runId: 'sdk-e2e', taskId: 't1-math' }),
      /approv|review|record|verdict/i
    );
    await approveTask(orch, 'sdk-e2e', 't1-math', g2);

    const m1 = await orch.merge({ runId: 'sdk-e2e', taskId: 't1-math' });
    assert.equal(m1.merged, true);
    assert.deepEqual(m1.nextReadyTaskIds, ['t2-client']);

    await orch.dispatch({ runId: 'sdk-e2e' });
    await orch.status({ runId: 'sdk-e2e', waitSeconds: 10 });
    const gClient = await orch.gateCheck({ runId: 'sdk-e2e', taskId: 't2-client' });
    assert.equal(gClient.passed, true);
    assert.ok(gClient.gateId);
    await approveTask(orch, 'sdk-e2e', 't2-client', gClient);
    const mClient = await orch.merge({ runId: 'sdk-e2e', taskId: 't2-client' });
    assert.equal(mClient.merged, true);

    const audits = fs
      .readFileSync(path.join(fakeDshHome, 'mock-sdk-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

    const initEvents = audits.filter((e) => e.event === 'initialize');
    assert.equal(initEvents.length, 3);
    for (const ev of initEvents) {
      assert.equal(ev.dshHome, fakeDshHome);
      assert.equal(ev.approvalRequests, true);
      assert.equal(ev.model, 'deepseek-v4-pro');
      assert.equal(ev.leakedGithubToken, false);
      assert.equal(ev.leakedAwsSecret, false);
    }
    assert.ok(audits.some((e) => e.event === 'session/resume' && e.sessionId === sid1));
  });

  it('auto-rejects approval/request RPC calls (fail-closed least-privilege)', async () => {
    const orch = new Orchestrator({
      dataRoot,
      dshBin: MOCK_SDK,
      sdkDshHome: fakeDshHome,
    });
    await orch.initRun({
      repoPath: repoDir,
      runId: 'sdk-approval',
      baseBranch: 'main',
      integrationBranch: 'feat/sdk-approval',
      tasks: [{ id: 't-approve', goal: 'MODE:APPROVAL_TEST trigger escalation' }],
    });
    await orch.dispatch({ runId: 'sdk-approval' });
    const st = await orch.status({ runId: 'sdk-approval', waitSeconds: 10 });
    const task = st.tasks[0];
    assert.equal(task.status, 'FAILED');
    assert.equal(task.lastRun.policyDenials.length, 1);
    assert.equal(task.lastRun.policyDenials[0].code, 'APPROVAL_REJECTED');

    const audits = fs
      .readFileSync(path.join(fakeDshHome, 'mock-sdk-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(audits.some((e) => e.event === 'approval_response' && e.outcome === 'rejected'));
    await orch.abort({ runId: 'sdk-approval', cleanupWorktree: true });
  });

  it('surfaces nested turn/end error data as FAILED with real message and code', async () => {
    const mock = writeTempSdkMock(`
    emit({
      type: 'turn/end',
      data: {
        reason: {
          kind: 'error',
          error: { message: 'Concurrency limit exceeded for user', code: 'PI_AI' }
        }
      }
    });
`);
    const runId = 'sdk-nested-error';
    try {
      const orch = new Orchestrator({
        dataRoot,
        dshBin: mock.file,
        sdkDshHome: fakeDshHome,
      });
      await orch.initRun({
        repoPath: repoDir,
        runId,
        baseBranch: 'main',
        integrationBranch: 'feat/sdk-nested-error',
        tasks: [{ id: 't-turn-error', goal: 'trigger nested turn/end error' }],
      });
      await orch.dispatch({ runId });
      const st = await orch.status({ runId, waitSeconds: 10 });
      const task = st.tasks.find((t) => t.id === 't-turn-error');
      assert.ok(task);
      assert.equal(task.status, 'FAILED');
      assert.equal(task.lastRun.completed, false);
      assert.equal(task.lastRun.finalReason?.kind, 'error');
      const err = task.lastRun.errors.find((e) => e.code === 'PI_AI');
      assert.ok(err, `expected PI_AI error, got ${JSON.stringify(task.lastRun.errors)}`);
      assert.equal(err.message, 'Concurrency limit exceeded for user');
      assert.ok(task.error.includes('Concurrency limit exceeded for user'));
      await orch.abort({ runId, cleanupWorktree: true });
    } finally {
      fs.rmSync(mock.dir, { recursive: true, force: true });
    }
  });

  it('extracts nested assistant/message text blocks without leaking reasoning', async () => {
    const mock = writeTempSdkMock(`
    emit({
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'HIDDEN_REASONING_DO_NOT_EXPOSE' },
            { type: 'text', text: 'Visible assistant answer.' }
          ]
        }
      }
    });
    emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
`);
    const runId = 'sdk-nested-message';
    try {
      const orch = new Orchestrator({
        dataRoot,
        dshBin: mock.file,
        sdkDshHome: fakeDshHome,
      });
      await orch.initRun({
        repoPath: repoDir,
        runId,
        baseBranch: 'main',
        integrationBranch: 'feat/sdk-nested-message',
        tasks: [{ id: 't-nested-message', goal: 'read nested assistant message' }],
      });
      await orch.dispatch({ runId });
      const st = await orch.status({ runId, waitSeconds: 10 });
      const task = st.tasks.find((t) => t.id === 't-nested-message');
      assert.ok(task);
      assert.equal(task.status, 'AWAITING_GATE');
      assert.equal(task.lastRun.completed, true);
      assert.equal(task.lastRun.finalReason?.kind, 'completed');
      assert.ok(task.lastRun.finalTextPreview.includes('Visible assistant answer.'));
      assert.ok(!task.lastRun.finalTextPreview.includes('HIDDEN_REASONING_DO_NOT_EXPOSE'));
      await orch.abort({ runId, cleanupWorktree: true });
    } finally {
      fs.rmSync(mock.dir, { recursive: true, force: true });
    }
  });

  it('dsh_doctor in sdk mode accepts Desktop App credential store without env API key', async () => {
    const report = await runDoctor({
      runnerMode: 'sdk',
      dshBin: 'nonexistent-dsh',
      dataRoot,
      sdkDshHome: fakeDshHome,
      env: {},
    });
    assert.equal(report.runnerMode, 'sdk');
    const credCheck = report.checks.find((c) => c.name === 'credentials');
    assert.equal(credCheck.status, 'ok');
    assert.equal(credCheck.hasManagedCreds, true);
    assert.deepEqual(credCheck.resolvedRoute, {
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
    });
  });
});
