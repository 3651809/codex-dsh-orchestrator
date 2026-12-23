import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { killProcessGroup, truncateText } from '../utils.mjs';
import { extractWorkerReport } from './headless.mjs';
import { buildSanitizedEnv, resolveDshSpawnSpec, validateSandboxMode } from './interface.mjs';

/**
 * Resolve the user's real DeepSeek Harness home directory (~/.dsh by default).
 * In `sdk` mode we intentionally preserve the user's real DSH_HOME so the
 * runtime reuses credentials and model configuration saved by the Desktop App.
 */
export function resolveSdkDshHome(explicitHome, sourceEnv = process.env) {
  const candidate = explicitHome || sourceEnv.DSH_HOME;
  if (candidate && typeof candidate === 'string' && candidate.trim()) {
    return path.resolve(candidate.trim());
  }
  return path.join(os.homedir(), '.dsh');
}

function parseYamlModelBlock(lines, startIndex, baseIndent) {
  const result = {};
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const kv = line.trim().match(/^(provider|model)\s*:\s*(.+)$/);
    if (kv) {
      const value = kv[2].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
      if (value) result[kv[1]] = value;
    }
  }
  return result;
}

/**
 * Lightweight, zero-dependency parser for model routing in `$DSH_HOME/settings.yaml`.
 * Checks `agent-default-model:` first, then falls back to `llm-pi-ai.defaultModel:`
 * so third-party providers configured in the Desktop App work automatically.
 * Never reads credential files.
 */
export function readDefaultModelFromSettings(dshHomeDir) {
  const settingsPath = path.join(dshHomeDir, 'settings.yaml');
  if (!fs.existsSync(settingsPath)) return {};

  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    // 1. Primary: top-level `agent-default-model:`
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      if (line.trim() === 'agent-default-model:') {
        const indent = line.match(/^(\s*)/)[1].length;
        const parsed = parseYamlModelBlock(lines, i + 1, indent);
        if (parsed.provider || parsed.model) return parsed;
      }
    }

    // 2. Fallback: `llm-pi-ai:` -> `defaultModel:`
    let inLlmPiAi = false;
    let llmPiAiIndent = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const indent = line.match(/^(\s*)/)[1].length;
      const trimmed = line.trim();
      if (!inLlmPiAi) {
        if (trimmed === 'llm-pi-ai:') {
          inLlmPiAi = true;
          llmPiAiIndent = indent;
        }
        continue;
      }
      if (indent <= llmPiAiIndent) break;
      if (trimmed === 'defaultModel:') {
        const parsed = parseYamlModelBlock(lines, i + 1, indent);
        if (parsed.provider || parsed.model) return parsed;
      }
    }

    return {};
  } catch {
    return {};
  }
}

/**
 * Extract custom `apiKeyEnv:` environment variable NAMES referenced by third-party
 * providers in `$DSH_HOME/settings.yaml` (never reads secret values).
 */
export function readApiKeyEnvNamesFromSettings(dshHomeDir) {
  const settingsPath = path.join(dshHomeDir, 'settings.yaml');
  if (!fs.existsSync(settingsPath)) return [];
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const names = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^apiKeyEnv\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) names.add(m[1]);
    }
    return Array.from(names);
  } catch {
    return [];
  }
}

export function resolveSdkModelRoute({ dshHomeDir, provider, model, sourceEnv = process.env } = {}) {
  const fromSettings = readDefaultModelFromSettings(dshHomeDir);
  return {
    provider: provider || sourceEnv.DSH_PROVIDER || fromSettings.provider || 'deepseek-official',
    model: model || sourceEnv.DSH_MODEL || fromSettings.model || 'deepseek-v4-flash',
    reasoningEffort: sourceEnv.DSH_REASONING_EFFORT || undefined,
    maxTokens: sourceEnv.DSH_MAX_TOKENS ? Number(sourceEnv.DSH_MAX_TOKENS) : undefined,
  };
}

/**
 * Extract readable assistant text from a committed `session.event` payload.
 */
function extractAssistantText(event) {
  if (!event || typeof event !== 'object') return '';
  const data = event.data && typeof event.data === 'object' ? event.data : null;
  const type = event.type || data?.type;
  if (type === 'assistant/message' || type === 'message') {
    const msg = data?.message || event.message || data || event;
    if (msg.role && msg.role !== 'assistant') return '';
    if (typeof msg.text === 'string' && msg.text.length > 0) return msg.text;
    if (typeof msg.content === 'string' && msg.content.length > 0) return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      if (text.length > 0) return text;
    }
  }
  if (type === 'text') {
    if (typeof event.text === 'string') return event.text;
    if (typeof data?.text === 'string') return data.text;
  }
  return '';
}

function getEventSessionId(params) {
  return params?.sessionId || params?.session?.sessionId || params?.agentId || null;
}

/**
 * SDK JSON-RPC 2.0 stdio adapter (`dsh --profile sdk`).
 *
 * Key design choices:
 * - Reuses the user's real `$DSH_HOME` (`~/.dsh` / `%USERPROFILE%\.dsh`) so
 *   credentials & logins saved in the DeepSeek Harness Desktop App work
 *   without requiring a separate DEEPSEEK_API_KEY env var.
 * - Advertises `approvalRequests: true` and answers every `approval/request`
 *   with `{ outcome: "rejected" }` (fail-closed least-privilege unattended mode).
 * - Pins the session working directory and `workspace-write` boundary via
 *   `session/working-directory/set`.
 * - Persists sessions via `session/resume` on revisions.
 * - Strips unrelated host secrets (GITHUB_TOKEN, AWS_*, etc.) from child env.
 */
export class SdkDshRunner {
  constructor(options = {}) {
    this.dshBin = options.dshBin || process.env.DSH_BIN || 'dsh';
    this.defaultProvider = options.provider;
    this.defaultModel = options.model;
    this.defaultDshHome = options.sdkDshHome;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? 45_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  }

  async runTask({
    worktreePath,
    prompt,
    sessionId,
    permissionMode,
    approvalPolicy,
    sandboxMode,
    timeoutSeconds = 600,
    logPath,
    stderrPath,
    signal,
    onSpawn,
    onSessionId,
    extraArgs = [],
  }) {
    const safeSandboxMode = validateSandboxMode(sandboxMode);
    if (safeSandboxMode === 'docker') {
      throw new Error(
        'sandboxMode "docker" is supported with DSH_RUNNER_MODE=headless. ' +
          'For desktop-credential reuse in SDK mode, use sandboxMode "worktree".'
      );
    }

    const dshHomeDir = resolveSdkDshHome(this.defaultDshHome);
    const route = resolveSdkModelRoute({
      dshHomeDir,
      provider: this.defaultProvider,
      model: this.defaultModel,
    });
    const extraAllowlist = readApiKeyEnvNamesFromSettings(dshHomeDir);
    const env = buildSanitizedEnv({ dshHomeDir, extraAllowlist });

    const isResume = Boolean(sessionId);
    const activeSessionId = sessionId || `session-${crypto.randomUUID()}`;
    if (typeof onSessionId === 'function') {
      onSessionId(activeSessionId);
    }

    const sdkArgs = ['--profile', 'sdk', ...extraArgs];
    const spawnSpec = resolveDshSpawnSpec(this.dshBin, sdkArgs);

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: worktreePath,
      env,
      shell: spawnSpec.shell,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Guard against async EPIPE/errors when the child exits before stdin writes.
    child.stdin.on('error', () => {});

    if (typeof onSpawn === 'function') {
      try {
        onSpawn(child);
      } catch {
        // Ignore callback errors.
      }
    }

    const logStream = logPath ? fs.createWriteStream(logPath, { flags: 'w' }) : null;
    const stderrStream = stderrPath ? fs.createWriteStream(stderrPath, { flags: 'w' }) : null;

    let nextId = 1;
    const pending = new Map();
    let stdoutBuf = '';
    let stderr = '';
    let eventCount = 0;
    let lastAssistantMessage = '';
    let accumulatedDeltas = '';
    let lastTurnReason = null;
    const errors = [];
    const policyDenials = [];
    let timedOut = false;
    let aborted = false;
    let sawIdle = false;
    let idleWaiter = null;
    let processExited = false;
    let exitCode = null;

    const sendFrame = (obj) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return false;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const failAllPending = (err) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const request = (method, params, timeoutMs) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`SDK request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs)
          : null;
        timer?.unref?.();
        pending.set(id, { resolve, reject, timer });
        if (!sendFrame({ jsonrpc: '2.0', id, method, params })) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          reject(new Error(`Failed to send SDK request "${method}": stdin closed`));
        }
      });

    const handleServerRequest = (frame) => {
      const { id, method, params } = frame;
      if (method === 'approval/request') {
        const targetSid = params?.sessionId || activeSessionId;
        if (targetSid === activeSessionId) {
          policyDenials.push({
            tool: params?.toolName || 'unknown',
            code: 'APPROVAL_REJECTED',
            reason: params?.reason || 'Rejected automatically under unattended least-privilege policy.',
          });
        }
        sendFrame({ jsonrpc: '2.0', id, result: { outcome: 'rejected' } });
        return;
      }
      // Reject unsupported server->client requests (fail closed).
      sendFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      });
    };

    const handleNotification = (frame) => {
      const { method, params } = frame;
      const evtSid = getEventSessionId(params);
      if (evtSid && evtSid !== activeSessionId) {
        return;
      }

      if (method === 'session.event') {
        const evt = params?.event || params;
        const data = evt && typeof evt.data === 'object' ? evt.data : null;
        const evtType = evt?.type || data?.type;
        const text = extractAssistantText(evt);
        if (text) {
          lastAssistantMessage = text;
        } else if (evtType === 'text-delta') {
          const delta = typeof evt?.delta === 'string'
            ? evt.delta
            : typeof data?.delta === 'string'
              ? data.delta
              : '';
          if (delta) accumulatedDeltas += delta;
        }

        if (evtType === 'turn/end') {
          const rawReason = data?.reason ?? evt?.reason;
          lastTurnReason =
            rawReason && typeof rawReason === 'object'
              ? rawReason
              : rawReason
                ? { kind: String(rawReason) }
                : { kind: 'completed' };
          if (lastTurnReason.kind !== 'completed') {
            const reasonError =
              lastTurnReason.error && typeof lastTurnReason.error === 'object'
                ? lastTurnReason.error
                : {};
            const kind = lastTurnReason.kind || 'error';
            const code =
              reasonError.code ||
              lastTurnReason.code ||
              (kind === 'error'
                ? 'TURN_ERROR'
                : `TURN_${String(kind).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`);
            const message =
              reasonError.message ||
              lastTurnReason.message ||
              (lastTurnReason.error !== undefined
                ? JSON.stringify(lastTurnReason.error)
                : `Turn ended with reason "${kind}".`);
            errors.push({ code: String(code), message: String(message) });
          }
        } else if (evtType === 'tool_result' && (data?.error || evt?.error)) {
          const toolError = data?.error || evt.error;
          const code = toolError.code || '';
          if (code === 'AUTO_REVIEW_DENIED' || code === 'AUTO_REVIEW_FAILED' || /DENIED|PERMISSION/i.test(code)) {
            policyDenials.push({
              tool: evt.toolName || evt.name || data?.toolName || data?.name || 'unknown',
              code,
              reason: toolError.reason || toolError.message || '',
            });
          }
        } else if (evtType === 'error') {
          const errSource =
            data?.error && typeof data.error === 'object'
              ? data.error
              : data || evt;
          errors.push({
            code: errSource?.code || evt?.code || 'ERROR',
            message: errSource?.message || evt?.message || JSON.stringify(errSource ?? evt),
          });
        }
      } else if (method === 'session.status') {
        const status = params?.status || params?.state;
        if (status === 'idle') {
          sawIdle = true;
          if (idleWaiter) {
            const done = idleWaiter;
            idleWaiter = null;
            done();
          }
        }
      }
    };

    const handleLine = (line) => {
      eventCount += 1;
      if (logStream) logStream.write(`${line}\n`);

      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;

      const hasId = frame.id !== undefined && frame.id !== null;
      const hasMethod = typeof frame.method === 'string';

      if (hasId && hasMethod) {
        handleServerRequest(frame);
      } else if (hasId && !hasMethod) {
        const entry = pending.get(frame.id);
        if (!entry) return;
        pending.delete(frame.id);
        clearTimeout(entry.timer);
        if (frame.error) {
          const err = new Error(frame.error.message || `SDK RPC error ${frame.error.code}`);
          err.code = frame.error.code;
          err.data = frame.error.data;
          entry.reject(err);
        } else {
          entry.resolve(frame.result);
        }
      } else if (!hasId && hasMethod) {
        handleNotification(frame);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) handleLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderrStream) stderrStream.write(chunk);
    });

    const closePromise = new Promise((resolve) => {
      child.on('error', (err) => {
        processExited = true;
        exitCode = 1;
        failAllPending(err);
        resolve(err);
      });
      child.on('close', (code) => {
        processExited = true;
        exitCode = code ?? (timedOut || aborted ? 124 : 1);
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        failAllPending(new Error(`dsh --profile sdk exited (${exitCode})`));
        resolve(null);
      });
    });

    const terminateHard = () => {
      if (child.pid && !processExited) {
        killProcessGroup(child.pid, 'SIGTERM');
        const hard = setTimeout(() => {
          if (!processExited) killProcessGroup(child.pid, 'SIGKILL');
        }, 2500);
        hard.unref?.();
      }
    };

    const overallTimer =
      timeoutSeconds > 0
        ? setTimeout(() => {
            timedOut = true;
            failAllPending(new Error(`SDK task timed out after ${timeoutSeconds}s`));
            terminateHard();
          }, Math.max(10, timeoutSeconds) * 1000)
        : null;
    overallTimer?.unref?.();

    const onAbort = () => {
      aborted = true;
      failAllPending(new Error('SDK task aborted by supervisor.'));
      terminateHard();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let waitSucceeded = false;
    try {
      // 1. Mandatory initialize handshake (exact wire contract).
      const initParams = {
        cwd: worktreePath,
        provider: route.provider,
        model: route.model,
        approvalRequests: true,
      };
      if (route.reasoningEffort) initParams.reasoningEffort = route.reasoningEffort;
      if (Number.isInteger(route.maxTokens) && route.maxTokens > 0) {
        initParams.maxTokens = route.maxTokens;
      }

      await request('initialize', initParams, this.initializeTimeoutMs);

      // 2. Restore persisted session on revisions.
      if (isResume) {
        await request('session/resume', { sessionId: activeSessionId }, this.initializeTimeoutMs);
      }

      // 3. Pin working directory / workspace-write boundary to this task's worktree.
      try {
        await request(
          'session/working-directory/set',
          { sessionId: activeSessionId, path: worktreePath },
          15_000
        );
      } catch (err) {
        // Older runtimes without working-directory service return -32601; keep going only in that case.
        if (err.code !== -32601 && !/not mounted|unknown/i.test(err.message)) {
          throw err;
        }
      }

      // 4. Enqueue task prompt using official `contentBlocks` shape.
      sawIdle = false;
      await request(
        'session/prompt',
        {
          sessionId: activeSessionId,
          contentBlocks: [{ type: 'text', text: prompt }],
        },
        30_000
      );

      // 5. Wait for completion via session/wait (fallback to session.status idle if unsupported).
      try {
        await request(
          'session/wait',
          { sessionId: activeSessionId },
          Math.max(10, timeoutSeconds) * 1000
        );
        waitSucceeded = true;
      } catch (err) {
        if (err.code === -32601 || /unknown.*session\/wait/i.test(err.message)) {
          if (!sawIdle) {
            await new Promise((resolve, reject) => {
              idleWaiter = resolve;
              closePromise.then(() => reject(new Error('SDK process exited before session became idle')));
            });
          }
          waitSucceeded = true;
        } else {
          throw err;
        }
      }

      // 6. Graceful shutdown so sessions flush cleanly to disk before returning.
      try {
        await request('shutdown', {}, this.shutdownTimeoutMs);
      } catch {
        // EOF below still forces clean teardown.
      }
    } catch (err) {
      if (!timedOut && !aborted) {
        errors.push({
          code: typeof err.code === 'number' || typeof err.code === 'string' ? String(err.code) : 'SDK_ERROR',
          message: err.message || String(err),
        });
      }
    } finally {
      if (overallTimer) clearTimeout(overallTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        child.stdin.end();
      } catch {
        // Already closed.
      }
      const exitWait = setTimeout(() => terminateHard(), 3000);
      exitWait.unref?.();
      await closePromise;
      clearTimeout(exitWait);
      logStream?.end();
      stderrStream?.end();
    }

    const finalText = lastAssistantMessage || accumulatedDeltas;
    const workerReport = extractWorkerReport(finalText);
    if (
      workerReport &&
      typeof workerReport === 'object' &&
      String(workerReport.status || '').trim().toLowerCase() === 'blocked'
    ) {
      const reportError =
        workerReport.error && typeof workerReport.error === 'object' ? workerReport.error : {};
      errors.push({
        code: String(reportError.code || 'WORKER_REPORT_BLOCKED'),
        message: String(
          reportError.message ||
            workerReport.reason ||
            workerReport.summary ||
            workerReport.message ||
            'Worker report status is blocked.'
        ),
      });
    }
    const reasonKind = lastTurnReason?.kind ?? (waitSucceeded ? 'completed' : null);

    const completed =
      !timedOut &&
      !aborted &&
      waitSucceeded &&
      errors.length === 0 &&
      reasonKind === 'completed';

    return {
      completed,
      exitCode: exitCode ?? (completed ? 0 : 1),
      timedOut,
      aborted,
      sessionId: activeSessionId,
      runnerMode: 'sdk',
      provider: route.provider,
      model: route.model,
      dshHome: dshHomeDir,
      permissionMode: permissionMode || 'sdk-default (approval/request rejected)',
      approvalPolicy: approvalPolicy || 'reject-all',
      sandboxMode: safeSandboxMode,
      readBoundary: 'host-readable (desktop profile default; approval/request auto-rejected)',
      eventCount,
      finalReason: lastTurnReason || (waitSucceeded ? { kind: 'completed' } : null),
      finalText: truncateText(finalText, 6000, 'tail'),
      workerReport,
      errors,
      policyDenials,
      stderrTail: truncateText(stderr.trim(), 2000, 'tail'),
      logPath: logPath || null,
      stderrPath: stderrPath || null,
    };
  }
}
