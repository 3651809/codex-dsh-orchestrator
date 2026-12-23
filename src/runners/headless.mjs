import fs from 'node:fs';
import { runExec, truncateText } from '../utils.mjs';
import {
  buildSanitizedEnv,
  resolveDshSpawnSpec,
  validateApprovalPolicy,
  validatePermissionMode,
  validateSandboxMode,
} from './interface.mjs';

/**
 * Parse a single NDJSON line emitted by `dsh --profile headless --json`.
 * Never throws on malformed lines.
 */
function parseNdjsonLine(line) {
  try {
    const obj = JSON.parse(line);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Attempt to parse a structured JSON summary block from the assistant's final answer.
 */
export function extractWorkerReport(finalText) {
  if (!finalText || typeof finalText !== 'string') return null;
  const fenced = finalText.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : finalText.trim();
  if (!candidate.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Build CLI command and arguments for either:
 *  - `worktree` mode: direct `dsh --profile headless --json ...` inside isolated git worktree
 *  - `docker` mode: hardened `docker run --rm -i ...` mounting ONLY the task worktree
 */
export function buildHeadlessInvocation({
  dshBin,
  worktreePath,
  sessionId,
  permissionMode,
  approvalPolicy,
  sandboxMode,
  dockerImage,
  dockerNetwork,
  env,
  extraArgs = [],
}) {
  const dshArgs = [
    '--profile', 'headless',
    '--json',
    '--permission-mode', permissionMode,
    '--approval-policy', approvalPolicy,
  ];

  // Repeat explicit sessionId and policy flags on every unattended revision.
  if (sessionId) {
    dshArgs.push('--session-id', sessionId);
  }

  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    dshArgs.push(...extraArgs);
  }

  // Sole '-' tells dsh-headless to read the task prompt verbatim from stdin.
  dshArgs.push('-');

  if (sandboxMode === 'docker') {
    const image = dockerImage || process.env.DSH_DOCKER_IMAGE;
    if (!image) {
      throw new Error(
        'sandboxMode "docker" requires DSH_DOCKER_IMAGE (e.g. a container image with Node 24.9+ and @deepseek-ai/dsh installed).'
      );
    }

    const dockerArgs = [
      'run',
      '--rm',
      '-i',
      '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=512m',
      '--tmpfs', '/dsh-home:rw,nosuid,size=256m',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', '256',
      '--network', dockerNetwork || process.env.DSH_DOCKER_NETWORK || 'bridge',
      '-v', `${worktreePath}:/workspace:rw`,
      '-w', '/workspace',
      '-e', 'DSH_HOME=/dsh-home',
    ];

    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      dockerArgs.push('--user', `${process.getuid()}:${process.getgid()}`);
    }

    for (const key of ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'DSH_MODEL', 'DSH_PROVIDER']) {
      if (env[key]) {
        dockerArgs.push('-e', key);
      }
    }

    dockerArgs.push(image, dshBin, ...dshArgs);
    return {
      command: 'docker',
      args: dockerArgs,
      cwd: worktreePath,
      readBoundary: 'container-isolated',
    };
  }

  const spawnSpec = resolveDshSpawnSpec(dshBin, dshArgs);
  return {
    command: spawnSpec.command,
    args: spawnSpec.args,
    shell: spawnSpec.shell,
    cwd: worktreePath,
    readBoundary: 'host-readable (workspace-write fences writes only)',
  };
}

/**
 * Headless CLI adapter (`dsh --profile headless --json`).
 *
 * Strictly enforces the official dsh-headless completion invariant:
 *   agent completed ONLY IF exitCode === 0 AND finalEvent?.reason?.kind === 'completed'
 */
export class HeadlessDshRunner {
  constructor(options = {}) {
    this.dshBin = options.dshBin || process.env.DSH_BIN || 'dsh';
  }

  async runTask({
    worktreePath,
    prompt,
    sessionId,
    permissionMode,
    approvalPolicy,
    sandboxMode,
    dshHomeDir,
    timeoutSeconds = 600,
    logPath,
    stderrPath,
    signal,
    onSpawn,
    onSessionId,
    extraArgs,
  }) {
    const safePermissionMode = validatePermissionMode(permissionMode);
    const safeApprovalPolicy = validateApprovalPolicy(approvalPolicy);
    const safeSandboxMode = validateSandboxMode(sandboxMode);
    const env = buildSanitizedEnv({ dshHomeDir });

    const invocation = buildHeadlessInvocation({
      dshBin: this.dshBin,
      worktreePath,
      sessionId,
      permissionMode: safePermissionMode,
      approvalPolicy: safeApprovalPolicy,
      sandboxMode: safeSandboxMode,
      env,
      extraArgs,
    });

    const logStream = logPath ? fs.createWriteStream(logPath, { flags: 'w' }) : null;
    const stderrStream = stderrPath ? fs.createWriteStream(stderrPath, { flags: 'w' }) : null;

    let capturedSessionId = sessionId || null;
    let finalEvent = null;
    const errors = [];
    const policyDenials = [];
    let eventCount = 0;

    const handleLine = (line) => {
      eventCount += 1;
      if (logStream) logStream.write(`${line}\n`);

      const evt = parseNdjsonLine(line);
      if (!evt) return;

      const evtSessionId = evt.sessionId || evt.session?.sessionId || null;
      if (evtSessionId && !capturedSessionId) {
        capturedSessionId = evtSessionId;
        if (typeof onSessionId === 'function') {
          onSessionId(capturedSessionId);
        }
      }

      if (evt.type === 'session' && evt.sessionId) {
        capturedSessionId = evt.sessionId;
        if (typeof onSessionId === 'function') {
          onSessionId(capturedSessionId);
        }
      } else if (evt.type === 'error') {
        errors.push({
          code: evt.code || 'ERROR',
          message: evt.message || JSON.stringify(evt),
        });
      } else if (evt.type === 'tool_result' && evt.error) {
        const code = evt.error.code || '';
        if (code === 'AUTO_REVIEW_DENIED' || code === 'AUTO_REVIEW_FAILED' || /DENIED|PERMISSION/i.test(code)) {
          policyDenials.push({
            tool: evt.toolName || evt.name || 'unknown',
            code,
            reason: evt.error.reason || evt.error.message || '',
          });
        }
      } else if (evt.type === 'final') {
        finalEvent = evt;
        if (evt.sessionId && !capturedSessionId) {
          capturedSessionId = evt.sessionId;
        }
      }
    };

    try {
      const res = await runExec(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env,
        input: prompt,
        shell: invocation.shell ?? false,
        timeoutMs: Math.max(10, timeoutSeconds) * 1000,
        signal,
        onSpawn: (child) => {
          // Guard against async EPIPE/errors when the child exits before stdin writes.
          child.stdin?.on('error', () => {});
          if (typeof onSpawn === 'function') onSpawn(child);
        },
        onStdoutLine: handleLine,
        onStderrChunk: (chunk) => {
          if (stderrStream) stderrStream.write(chunk);
        },
      });

      const finalReasonKind = finalEvent?.reason?.kind ?? null;
      const finalText = typeof finalEvent?.text === 'string'
        ? finalEvent.text
        : typeof finalEvent?.answer === 'string'
          ? finalEvent.answer
          : '';
      const workerReport = extractWorkerReport(finalText);
      const workerReportBlocked =
        workerReport &&
        typeof workerReport === 'object' &&
        String(workerReport.status || '').trim().toLowerCase() === 'blocked';
      if (workerReportBlocked) {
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

      // Official dsh-headless completion invariant:
      // exitCode === 0 AND final.reason.kind === 'completed'.
      const completed =
        !res.timedOut &&
        !res.aborted &&
        res.exitCode === 0 &&
        finalEvent !== null &&
        finalReasonKind === 'completed' &&
        !workerReportBlocked;

      return {
        completed,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        aborted: res.aborted,
        sessionId: capturedSessionId,
        permissionMode: safePermissionMode,
        approvalPolicy: safeApprovalPolicy,
        sandboxMode: safeSandboxMode,
        readBoundary: invocation.readBoundary,
        eventCount,
        finalReason: finalEvent?.reason ?? null,
        finalText: truncateText(finalText, 6000, 'tail'),
        workerReport,
        errors,
        policyDenials,
        stderrTail: truncateText(res.stderr.trim(), 2000, 'tail'),
        logPath: logPath || null,
        stderrPath: stderrPath || null,
      };
    } finally {
      logStream?.end();
      stderrStream?.end();
    }
  }
}
