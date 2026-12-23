import crypto from 'node:crypto';
import { mapConcurrent, resolveConcurrency } from './concurrency.mjs';
import { runDeterministicGate } from './gate.mjs';
import { recordReview as applyReview, requireApproval } from './review.mjs';
import { HeadlessDshRunner } from './runners/headless.mjs';
import {
  validateApprovalPolicy,
  validatePermissionMode,
  validateSandboxMode,
} from './runners/interface.mjs';
import { SdkDshRunner } from './runners/sdk.mjs';
import { RunStore } from './run-store.mjs';
import { assertSafeId, killProcessGroup, normalizeCommandList, truncateText } from './utils.mjs';
import {
  createTaskWorktree,
  ensureIntegrationBranch,
  getWorktreeDiff,
  mergeTaskBranch,
  removeTaskWorktree,
  resolveRepoRoot,
} from './worktree.mjs';

/**
 * Validate DAG acyclicity and compute topological execution layers.
 */
export function computeTopologicalLayers(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('tasks must be a non-empty array.');
  }

  const byId = new Map();
  for (const t of tasks) {
    assertSafeId(t.id, 'task.id');
    if (byId.has(t.id)) {
      throw new Error(`Duplicate task id "${t.id}".`);
    }
    byId.set(t.id, t);
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn || []) {
      if (!byId.has(dep)) {
        throw new Error(`Task "${t.id}" depends on unknown task "${dep}".`);
      }
      if (dep === t.id) {
        throw new Error(`Task "${t.id}" cannot depend on itself.`);
      }
    }
  }

  const remaining = new Map();
  for (const t of tasks) {
    remaining.set(t.id, new Set(t.dependsOn || []));
  }

  const layers = [];
  while (remaining.size > 0) {
    const ready = [];
    for (const [id, deps] of remaining.entries()) {
      if (deps.size === 0) ready.push(id);
    }
    if (ready.length === 0) {
      throw new Error(`Cycle detected in task DAG involving: ${Array.from(remaining.keys()).join(', ')}`);
    }
    ready.sort();
    layers.push(ready);
    for (const id of ready) {
      remaining.delete(id);
    }
    for (const deps of remaining.values()) {
      for (const id of ready) deps.delete(id);
    }
  }

  return layers;
}

export function renderInitialPrompt(task) {
  const allowed = (task.allowedPaths || []).length > 0
    ? task.allowedPaths.map((p) => `- \`${p}\``).join('\n')
    : '- Only files strictly required for this task.';
  const forbidden = (task.forbiddenPaths || []).length > 0
    ? task.forbiddenPaths.map((p) => `- \`${p}\``).join('\n')
    : '- `.github/**`, `.git/**`, `.env*`, private keys/certificates.';
  const context = (task.contextFiles || []).length > 0
    ? task.contextFiles.map((p) => `- \`${p}\``).join('\n')
    : '- Inspect only what is needed inside this worktree.';
  const checks = (task.verifyCommands || []).length > 0
    ? task.verifyCommands.map((c) => `- \`${c}\``).join('\n')
    : '- Run any relevant tests for your changes.';
  const criteria = (task.acceptanceCriteria || []).length > 0
    ? task.acceptanceCriteria.map((c) => `- ${c}`).join('\n')
    : '- Satisfy the task goal cleanly with minimal changes.';

  return [
    'You are executing ONE isolated subtask inside a dedicated Git worktree.',
    'Do NOT merge, push, modify git hooks/config, or touch files outside your allowed scope.',
    '',
    `## Task: ${task.title || task.id}`,
    '',
    '### Goal',
    task.goal,
    '',
    '### Suggested Context Files',
    context,
    '',
    '### Allowed Paths',
    allowed,
    '',
    '### Forbidden Paths',
    forbidden,
    '',
    '### Required Verification Commands',
    checks,
    '',
    '### Acceptance Criteria',
    criteria,
    '',
    '### Final Output Format',
    'When finished, end your final message with a concise JSON block:',
    '```json',
    '{',
    '  "status": "done | blocked",',
    '  "summary": "what changed (max 5 lines)",',
    '  "filesChanged": ["path/to/file"],',
    '  "testsRun": [{ "cmd": "...", "exitCode": 0 }],',
    '  "notes": "any risks or unrun checks"',
    '}',
    '```',
  ].join('\n');
}

export function renderRevisionPrompt(task, feedback, extraFiles = []) {
  const parts = [
    `Revision required for subtask "${task.id}" (retry ${task.retryCount}/${task.maxRetries}).`,
    'Stay strictly within the original allowedPaths and forbiddenPaths.',
    '',
    '### Supervisor Feedback to Fix',
    feedback.trim(),
  ];

  if (Array.isArray(extraFiles) && extraFiles.length > 0) {
    parts.push('', '### Focus Files', extraFiles.map((f) => `- \`${f}\``).join('\n'));
  }

  parts.push(
    '',
    'Re-run the required verification commands after your fix and reply with the updated JSON summary block.'
  );
  return parts.join('\n');
}

export class Orchestrator {
  constructor(options = {}) {
    this.store = new RunStore(options.dataRoot);
    this.runnerMode = (options.runnerMode || process.env.DSH_RUNNER_MODE || 'sdk').toLowerCase();
    if (options.runner) {
      this.runner = options.runner;
    } else if (this.runnerMode === 'headless') {
      this.runner = new HeadlessDshRunner(options);
    } else {
      this.runner = new SdkDshRunner(options);
    }
    this.allowMainMerge = options.allowMainMerge ?? (process.env.DSH_ALLOW_MAIN_MERGE === 'true');
    this.activeJobs = new Map(); // key: `${runId}:${taskId}` -> { promise, abortController, pid }
    this._runLocks = new Map(); // key: runId -> promise tail for serialized state claims
    this._activeGates = new Set(); // key: `${runId}:${taskId}`
  }

  _jobKey(runId, taskId) {
    return `${runId}:${taskId}`;
  }

  _withRunLock(runId, fn) {
    const prev = this._runLocks.get(runId) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this._runLocks.set(runId, tail);
    tail.then(() => {
      if (this._runLocks.get(runId) === tail) this._runLocks.delete(runId);
    });
    return run;
  }

  _refreshReadyStates(state) {
    for (const task of Object.values(state.tasks)) {
      if (task.status === 'PENDING' || task.status === 'READY') {
        const allMerged = (task.dependsOn || []).every(
          (depId) => state.tasks[depId]?.status === 'MERGED'
        );
        task.status = allMerged ? 'READY' : 'PENDING';
      }
    }
    if (state.autoConcurrency) {
      const active = Object.values(state.tasks).filter(
        (task) => task.status === 'READY' || task.status === 'RUNNING'
      ).length;
      if (active > state.maxConcurrency) state.maxConcurrency = active;
    }
  }

  _summarizeTask(task) {
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      dependsOn: task.dependsOn,
      retryCount: task.retryCount,
      maxRetries: task.maxRetries,
      attempt: task.attempt,
      sessionId: task.sessionId,
      branch: task.branch,
      worktreePath: task.worktreePath,
      mergedCommit: task.mergedCommit || null,
      gateId: task.lastGate?.gateId ?? null,
      review: task.review ?? null,
      sandboxMode: task.sandboxMode,
      readBoundary: task.lastRun?.readBoundary || null,
      gatePassed: task.lastGate ? task.lastGate.passed : null,
      lastRun: task.lastRun
        ? {
            completed: task.lastRun.completed,
            exitCode: task.lastRun.exitCode,
            timedOut: task.lastRun.timedOut,
            aborted: task.lastRun.aborted,
            finalReason: task.lastRun.finalReason,
            workerReport: task.lastRun.workerReport,
            errors: task.lastRun.errors,
            policyDenials: task.lastRun.policyDenials,
            finalTextPreview: truncateText(task.lastRun.finalText || '', 800, 'tail'),
          }
        : null,
      error: task.error || null,
      updatedAt: task.updatedAt || null,
    };
  }

  async initRun(input) {
    const repoRoot = await resolveRepoRoot(input.repoPath);
    const runId = input.runId
      ? assertSafeId(input.runId, 'runId')
      : `run-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

    if (this.store.exists(runId)) {
      throw new Error(`Run "${runId}" already exists.`);
    }

    const baseBranch = input.baseBranch || 'main';
    const integrationBranch = input.integrationBranch || `dsh-integration/${runId}`;
    const sandboxMode = validateSandboxMode(input.sandboxMode);
    const permissionMode = validatePermissionMode(input.permissionMode);
    const approvalPolicy = validateApprovalPolicy(input.approvalPolicy);

    const executionOrder = computeTopologicalLayers(input.tasks);
    const { maxConcurrency, autoConcurrency } = resolveConcurrency(
      executionOrder,
      input.maxConcurrency
    );
    const integrationBaseCommit = await ensureIntegrationBranch(
      repoRoot,
      baseBranch,
      integrationBranch,
      this.allowMainMerge
    );

    const tasks = {};
    for (const raw of input.tasks) {
      tasks[raw.id] = {
        id: raw.id,
        title: raw.title || raw.id,
        dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn : [],
        goal: String(raw.goal || '').trim(),
        contextFiles: Array.isArray(raw.contextFiles) ? raw.contextFiles : [],
        allowedPaths: Array.isArray(raw.allowedPaths) ? raw.allowedPaths : [],
        forbiddenPaths: Array.isArray(raw.forbiddenPaths) ? raw.forbiddenPaths : [],
        verifyCommands: normalizeCommandList(raw.verifyCommands),
        acceptanceCriteria: Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : [],
        maxRetries: Math.max(0, Number(raw.maxRetries ?? 2)),
        timeoutSeconds: Math.max(10, Number(raw.timeoutSeconds ?? 600)),
        permissionMode: validatePermissionMode(raw.permissionMode || permissionMode),
        approvalPolicy: validateApprovalPolicy(raw.approvalPolicy || approvalPolicy),
        sandboxMode: validateSandboxMode(raw.sandboxMode || sandboxMode),
        retryCount: 0,
        attempt: 0,
        sessionId: null,
        branch: `dsh/${runId}/${raw.id}`,
        worktreePath: null,
        baseCommit: null,
        mergedCommit: null,
        status: 'PENDING',
        lastRun: null,
        lastGate: null,
        review: null,
        error: null,
        updatedAt: new Date().toISOString(),
      };
      if (!tasks[raw.id].goal) {
        throw new Error(`Task "${raw.id}" must include a non-empty goal.`);
      }
    }

    const state = {
      runId,
      repoPath: repoRoot,
      baseBranch,
      integrationBranch,
      integrationBaseCommit,
      sandboxMode,
      permissionMode,
      approvalPolicy,
      maxConcurrency,
      autoConcurrency,
      executionOrder,
      runnerMode: this.runnerMode,
      tasks,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this._refreshReadyStates(state);
    this.store.save(state);

    return {
      runId,
      repoPath: repoRoot,
      baseBranch,
      integrationBranch,
      runnerMode: this.runnerMode,
      sandboxMode,
      permissionMode,
      approvalPolicy,
      maxConcurrency,
      autoConcurrency,
      readBoundaryNotice:
        sandboxMode === 'docker'
          ? 'container-isolated: only the task worktree is mounted.'
          : this.runnerMode === 'sdk'
            ? 'host-readable (sdk mode reuses ~/.dsh Desktop App credentials; approval/request is auto-rejected).'
            : 'host-readable: dsh workspace-write confines writes only, NOT reads. Use sandboxMode "docker" for strict read isolation.',
      executionOrder,
      readyTaskIds: executionOrder[0] || [],
      statePath: this.store.getStatePath(runId),
    };
  }

  _launchTaskAttempt({ runId, taskId, prompt, isRevision }) {
    const key = this._jobKey(runId, taskId);
    if (this.activeJobs.has(key)) {
      throw new Error(`Task "${taskId}" already has an active launch.`);
    }
    const state = this.store.load(runId);
    const task = state.tasks[taskId];
    if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);

    task.attempt += 1;
    task.status = 'RUNNING';
    task.review = null;
    task.error = null;
    task.updatedAt = new Date().toISOString();
    const attempt = task.attempt;
    const logPath = this.store.getTaskLogPath(runId, taskId, attempt);
    const stderrPath = this.store.getTaskStderrPath(runId, taskId, attempt);
    this.store.save(state);

    const abortController = new AbortController();
    const job = { abortController, pid: null, promise: null };
    this.activeJobs.set(key, job);

    job.promise = (async () => {
      try {
        const result = await this.runner.runTask({
          worktreePath: task.worktreePath,
          prompt,
          sessionId: isRevision ? task.sessionId : undefined,
          permissionMode: task.permissionMode,
          approvalPolicy: task.approvalPolicy,
          sandboxMode: task.sandboxMode,
          dshHomeDir: this.store.getDshHomeDir(),
          timeoutSeconds: task.timeoutSeconds,
          logPath,
          stderrPath,
          signal: abortController.signal,
          onSpawn: (child) => {
            job.pid = child.pid || null;
          },
          onSessionId: (sid) => {
            const cur = this.store.load(runId);
            if (cur.tasks[taskId]) {
              cur.tasks[taskId].sessionId = sid;
              this.store.save(cur);
            }
          },
        });

        const next = this.store.load(runId);
        const curTask = next.tasks[taskId];
        curTask.sessionId = result.sessionId || curTask.sessionId;
        curTask.lastRun = result;
        curTask.updatedAt = new Date().toISOString();

        if (result.aborted) {
          curTask.status = 'ABORTED';
          curTask.error = 'Aborted by supervisor.';
        } else if (result.completed) {
          curTask.status = 'AWAITING_GATE';
          curTask.error = null;
        } else {
          curTask.status = 'FAILED';
          curTask.error = result.timedOut
            ? `Timed out after ${curTask.timeoutSeconds}s`
            : result.errors?.[0]?.message ||
              `dsh exited with code ${result.exitCode} (finalReason=${JSON.stringify(result.finalReason)})`;
        }
        this.store.save(next);
      } catch (err) {
        const next = this.store.load(runId);
        const curTask = next.tasks[taskId];
        curTask.status = 'FAILED';
        curTask.error = err?.message || String(err);
        curTask.updatedAt = new Date().toISOString();
        this.store.save(next);
      } finally {
        this.activeJobs.delete(key);
      }
    })();

    return { attempt, logPath, stderrPath };
  }

  async dispatch({ runId, taskIds }) {
    return this._withRunLock(runId, async () => {
      const state = this.store.load(runId);
      this._refreshReadyStates(state);
      this.store.save(state);

      const requested = Array.isArray(taskIds) && taskIds.length > 0
        ? taskIds
        : Object.values(state.tasks).filter((t) => t.status === 'READY').map((t) => t.id);

      const dispatched = [];
      const skipped = [];

      for (const taskId of requested) {
        const fresh = this.store.load(runId);
        const task = fresh.tasks[taskId];
        if (!task) {
          skipped.push({ taskId, reason: 'Unknown taskId' });
          continue;
        }
        if (task.status !== 'READY') {
          skipped.push({ taskId, reason: `Task is ${task.status}, not READY` });
          continue;
        }
        const runningCount = Object.values(fresh.tasks).filter(
          (t) => t.status === 'RUNNING'
        ).length;
        if (runningCount >= fresh.maxConcurrency) {
          skipped.push({ taskId, reason: `maxConcurrency (${fresh.maxConcurrency}) reached` });
          continue;
        }
        if (this.activeJobs.has(this._jobKey(runId, taskId))) {
          skipped.push({ taskId, reason: 'Task launch already in progress' });
          continue;
        }

        const worktreePath = this.store.getWorktreePath(runId, taskId);
        const wt = await createTaskWorktree(
          fresh.repoPath,
          fresh.integrationBranch,
          task.branch,
          worktreePath
        );

        const latest = this.store.load(runId);
        const latestTask = latest.tasks[taskId];
        if (!latestTask || latestTask.status !== 'READY') {
          skipped.push({ taskId, reason: `Task is ${latestTask?.status ?? 'missing'}, not READY` });
          continue;
        }
        latestTask.worktreePath = wt.worktreePath;
        latestTask.baseCommit = wt.baseCommit;
        latestTask.updatedAt = new Date().toISOString();
        this.store.save(latest);

        const prompt = renderInitialPrompt(latestTask);
        const launched = this._launchTaskAttempt({
          runId,
          taskId,
          prompt,
          isRevision: false,
        });

        dispatched.push({
          taskId,
          branch: latestTask.branch,
          worktreePath: wt.worktreePath,
          baseCommit: wt.baseCommit,
          attempt: launched.attempt,
          status: 'RUNNING',
        });
      }

      return { runId, dispatched, skipped };
    });
  }

  async status({ runId, waitSeconds = 0 }) {
    const deadline = Date.now() + Math.max(0, Math.min(300, Number(waitSeconds))) * 1000;

    if (waitSeconds > 0) {
      while (Date.now() < deadline) {
        const runningJobs = [];
        for (const [key, job] of this.activeJobs.entries()) {
          if (key.startsWith(`${runId}:`)) {
            runningJobs.push(job.promise);
          }
        }
        if (runningJobs.length === 0) break;
        const remainingMs = Math.max(100, deadline - Date.now());
        const outcome = await Promise.race([
          Promise.race(runningJobs.map((p) => p.then(() => 'done', () => 'done'))),
          new Promise((r) => setTimeout(() => r('timeout'), Math.min(remainingMs, 2000))),
        ]);
        if (outcome === 'done') break;
      }
    }

    const state = this.store.load(runId);
    this._refreshReadyStates(state);
    this.store.save(state);

    const tasks = Object.values(state.tasks).map((t) => this._summarizeTask(t));
    const counts = {};
    for (const t of tasks) {
      counts[t.status] = (counts[t.status] || 0) + 1;
    }

    return {
      runId: state.runId,
      integrationBranch: state.integrationBranch,
      maxConcurrency: state.maxConcurrency,
      autoConcurrency: state.autoConcurrency ?? false,
      sandboxMode: state.sandboxMode,
      counts,
      allMerged: tasks.length > 0 && tasks.every((t) => t.status === 'MERGED'),
      tasks,
    };
  }

  async gateCheck({ runId, taskId, commandTimeoutSeconds }) {
    const key = this._jobKey(runId, taskId);
    const GATEABLE = ['AWAITING_GATE', 'GATE_FAILED', 'VERIFYING', 'APPROVED'];
    let claimed = false;
    try {
      const state = await this._withRunLock(runId, async () => {
        if (this._activeGates.has(key)) {
          throw new Error(`Gate check for task "${taskId}" is already running.`);
        }
        const state = this.store.load(runId);
        const task = state.tasks[taskId];
        if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);
        if (task.status === 'RUNNING' || this.activeJobs.has(key)) {
          throw new Error(`Task "${taskId}" is still RUNNING.`);
        }
        if (!GATEABLE.includes(task.status)) {
          throw new Error(
            `Task "${taskId}" cannot be gated from status ${task.status} (requires AWAITING_GATE, GATE_FAILED, VERIFYING, or APPROVED).`
          );
        }

        this._activeGates.add(key);
        claimed = true;
        task.lastGate = null;
        task.review = null;
        task.updatedAt = new Date().toISOString();
        this.store.save(state);
        return state;
      });

      const task = state.tasks[taskId];
      const gateResult = await runDeterministicGate(task, { commandTimeoutSeconds });

      const latest = this.store.load(runId);
      const latestTask = latest.tasks[taskId];
      if (!latestTask) throw new Error(`Task "${taskId}" not found in run "${runId}".`);
      if (!GATEABLE.includes(latestTask.status)) {
        throw new Error(
          `Task "${taskId}" changed to ${latestTask.status} while gate was running; result discarded.`
        );
      }
      latestTask.lastGate = gateResult;
      latestTask.review = null;
      if (gateResult.passed) {
        latestTask.status = 'VERIFYING';
      } else if (latestTask.retryCount >= latestTask.maxRetries) {
        latestTask.status = 'ESCALATED';
        latestTask.error = 'Deterministic gate failed after reaching maxRetries.';
      } else {
        latestTask.status = 'GATE_FAILED';
      }
      latestTask.updatedAt = new Date().toISOString();
      this.store.save(latest);

      return {
        runId,
        taskId,
        ...gateResult,
        status: latestTask.status,
        attempt: latestTask.attempt,
        retryCount: latestTask.retryCount,
        maxRetries: latestTask.maxRetries,
        canRevise: !gateResult.passed && latestTask.retryCount < latestTask.maxRetries,
      };
    } finally {
      if (claimed) this._activeGates.delete(key);
    }
  }

  async gateBatch({ runId, taskIds, commandTimeoutSeconds }) {
    const state = this.store.load(runId);
    let ids;
    if (taskIds === undefined || taskIds === null) {
      ids = Object.values(state.tasks)
        .filter((task) => task.status === 'AWAITING_GATE')
        .map((task) => task.id);
    } else {
      if (!Array.isArray(taskIds)) {
        throw new Error('taskIds must be an array.');
      }
      if (new Set(taskIds).size !== taskIds.length) {
        throw new Error('taskIds must not contain duplicates.');
      }
      ids = taskIds;
    }

    const results = await mapConcurrent(ids, state.maxConcurrency, async (taskId) => {
      try {
        return await this.gateCheck({ runId, taskId, commandTimeoutSeconds });
      } catch (err) {
        return {
          runId,
          taskId,
          passed: false,
          error: err?.message || String(err),
        };
      }
    });

    return { runId, results };
  }

  async recordReview({ runId, taskId, attempt, gateId, reviews }) {
    return this._withRunLock(runId, async () => {
      const key = this._jobKey(runId, taskId);
      if (this._activeGates.has(key)) {
        throw new Error(`Cannot record review while gate check for task "${taskId}" is running.`);
      }
      const state = this.store.load(runId);
      const task = state.tasks[taskId];
      if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);

      applyReview(task, { attempt, gateId, reviews });
      task.updatedAt = new Date().toISOString();
      this.store.save(state);

      return {
        runId,
        taskId,
        status: task.status,
        review: task.review,
      };
    });
  }

  async getDiff({ runId, taskId, statOnly = false, files = [], maxBytes = 24000 }) {
    const state = this.store.load(runId);
    const task = state.tasks[taskId];
    if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);
    if (!task.worktreePath) throw new Error(`Task "${taskId}" has no worktree yet.`);

    const diff = await getWorktreeDiff(task.worktreePath, task.baseCommit, {
      statOnly,
      files,
      maxBytes,
      treeId: task.lastGate?.passed ? task.lastGate.treeId : undefined,
    });

    return {
      runId,
      taskId,
      branch: task.branch,
      baseCommit: task.baseCommit,
      acceptanceCriteria: task.acceptanceCriteria,
      gatePassed: task.lastGate?.passed ?? null,
      ...diff,
    };
  }

  async revise({ runId, taskId, feedback, extraFiles = [] }) {
    if (!feedback || typeof feedback !== 'string' || !feedback.trim()) {
      throw new Error('feedback must be a non-empty string.');
    }

    return this._withRunLock(runId, async () => {
      const state = this.store.load(runId);
      this._refreshReadyStates(state);
      const task = state.tasks[taskId];
      if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);
      if (task.status === 'RUNNING' || this.activeJobs.has(this._jobKey(runId, taskId))) {
        throw new Error(`Task "${taskId}" is already RUNNING.`);
      }
      if (this._activeGates.has(this._jobKey(runId, taskId))) {
        throw new Error(`Task "${taskId}" is currently being gated.`);
      }
      if (task.status === 'ABORTED' || task.status === 'ESCALATED') {
        throw new Error(`Task "${taskId}" is ${task.status} and cannot be revised.`);
      }
      if (task.status === 'MERGED') {
        throw new Error(`Task "${taskId}" is already MERGED.`);
      }
      if (!task.worktreePath) {
        throw new Error(`Task "${taskId}" has no worktree to revise.`);
      }
      const runningCount = Object.values(state.tasks).filter(
        (t) => t.status === 'RUNNING'
      ).length;
      if (runningCount >= state.maxConcurrency) {
        throw new Error(
          `maxConcurrency (${state.maxConcurrency}) reached; cannot revise "${taskId}" now.`
        );
      }
      if (task.retryCount >= task.maxRetries) {
        task.status = 'ESCALATED';
        task.error = `Max retries (${task.maxRetries}) reached; escalate to Codex or user.`;
        task.updatedAt = new Date().toISOString();
        this.store.save(state);
        return {
          runId,
          taskId,
          status: 'ESCALATED',
          retryCount: task.retryCount,
          maxRetries: task.maxRetries,
          reason: task.error,
        };
      }

      task.retryCount += 1;
      task.lastGate = null;
      task.review = null;
      task.updatedAt = new Date().toISOString();
      this.store.save(state);

      const prompt = renderRevisionPrompt(task, feedback, extraFiles);
      const resumedSession = Boolean(task.sessionId);
      const launched = this._launchTaskAttempt({
        runId,
        taskId,
        prompt: resumedSession ? prompt : `${renderInitialPrompt(task)}\n\n${prompt}`,
        isRevision: resumedSession,
      });

      return {
        runId,
        taskId,
        status: 'RUNNING',
        retryCount: task.retryCount,
        maxRetries: task.maxRetries,
        sessionId: task.sessionId,
        resumedSession,
        attempt: launched.attempt,
      };
    });
  }

  async merge({ runId, taskId, squash = false, commitMessage }) {
    return this._withRunLock(runId, async () => {
      const state = this.store.load(runId);
      const task = state.tasks[taskId];
      if (!task) throw new Error(`Task "${taskId}" not found in run "${runId}".`);
      if (task.status !== 'VERIFYING' && task.status !== 'APPROVED') {
        throw new Error(
          `Task "${taskId}" must pass Layer 1 gate (status VERIFYING or APPROVED) before merging. Current status: ${task.status}.`
        );
      }
      if (this._activeGates.has(this._jobKey(runId, taskId))) {
        throw new Error(`Task "${taskId}" is currently being gated.`);
      }
      if (!task.lastGate?.passed) {
        throw new Error(`Task "${taskId}" has not passed dsh_gate_check.`);
      }
      if (!task.lastGate?.treeId) {
        throw new Error(
          `Task "${taskId}" gate result is missing treeId; re-run dsh_gate_check before merging.`
        );
      }
      requireApproval(task);

      const res = await mergeTaskBranch(
        state.repoPath,
        state.integrationBranch,
        task.branch,
        task.worktreePath,
        {
          allowMain: this.allowMainMerge,
          squash,
          commitMessage: commitMessage || `feat(dsh): ${task.title}`,
          expectedTree: task.lastGate.treeId,
        }
      );

      if (!res.merged) {
        const latest = this.store.load(runId);
        const latestTask = latest.tasks[taskId];
        if (latestTask) {
          latestTask.status = 'ESCALATED';
          latestTask.error = `Merge conflict into ${latest.integrationBranch}`;
          latestTask.updatedAt = new Date().toISOString();
          this.store.save(latest);
        }
        return {
          runId,
          taskId,
          merged: false,
          status: 'ESCALATED',
          conflicts: truncateText(res.conflicts || '', 4000, 'head'),
        };
      }

      const mergedState = this.store.load(runId);
      const mergedTask = mergedState.tasks[taskId];
      mergedTask.status = 'MERGED';
      mergedTask.mergedCommit = res.mergedCommit;
      mergedTask.error = null;
      mergedTask.updatedAt = new Date().toISOString();
      this.store.save(mergedState);

      await removeTaskWorktree(mergedState.repoPath, task.worktreePath);

      const latest = this.store.load(runId);
      const latestTask = latest.tasks[taskId];
      latestTask.worktreePath = null;
      latestTask.updatedAt = new Date().toISOString();
      this._refreshReadyStates(latest);
      this.store.save(latest);

      const nextReadyTaskIds = Object.values(latest.tasks)
        .filter((t) => t.status === 'READY')
        .map((t) => t.id);

      return {
        runId,
        taskId,
        merged: true,
        integrationBranch: latest.integrationBranch,
        maxConcurrency: latest.maxConcurrency,
        autoConcurrency: latest.autoConcurrency ?? false,
        mergedCommit: res.mergedCommit,
        nextReadyTaskIds,
      };
    });
  }

  async abort({ runId, taskId, cleanupWorktree = true }) {
    return this._withRunLock(runId, async () => {
      const initial = this.store.load(runId);
      const targets = taskId ? [taskId] : Object.keys(initial.tasks);
      for (const id of targets) {
        if (this._activeGates.has(this._jobKey(runId, id))) {
          throw new Error(`Task "${id}" is currently being gated; cannot abort.`);
        }
      }
      const aborted = [];
      const cleaned = [];

      for (const id of targets) {
        const state = this.store.load(runId);
        if (!state.tasks[id]) continue;
        const key = this._jobKey(runId, id);
        const job = this.activeJobs.get(key);
        if (job) {
          job.abortController.abort();
          if (job.pid) killProcessGroup(job.pid, 'SIGTERM');
          try {
            await job.promise;
          } catch {
            // Expected on abort.
          }
          aborted.push(id);
        }

        const fresh = this.store.load(runId);
        const task = fresh.tasks[id];
        if (!task || task.status === 'MERGED') continue;
        task.status = 'ABORTED';
        task.error = 'Aborted by supervisor.';
        task.updatedAt = new Date().toISOString();
        const worktreePath = task.worktreePath;
        this.store.save(fresh);

        if (cleanupWorktree && worktreePath) {
          await removeTaskWorktree(fresh.repoPath, worktreePath);
          cleaned.push(worktreePath);
          const latest = this.store.load(runId);
          if (latest.tasks[id]) {
            latest.tasks[id].worktreePath = null;
            latest.tasks[id].updatedAt = new Date().toISOString();
            this.store.save(latest);
          }
        }
      }

      return { runId, aborted, cleaned };
    });
  }
}
