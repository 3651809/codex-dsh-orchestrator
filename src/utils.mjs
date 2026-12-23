import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'production', 'prod']);

export function assertSafeId(value, label = 'id') {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}". Must match ${SAFE_ID_RE}`);
  }
  if (value.includes('..')) {
    throw new Error(`Invalid ${label}: "${value}". Path traversal is not allowed.`);
  }
  return value;
}

export function isProtectedBranch(branch) {
  if (typeof branch !== 'string') return false;
  return PROTECTED_BRANCHES.has(branch.trim().toLowerCase());
}

/**
 * Convert a POSIX-style glob pattern (supporting **, *, ?) into a RegExp.
 */
export function globToRegExp(pattern) {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

export function matchesAnyGlob(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return patterns.some((p) => globToRegExp(p).test(normalized));
}

export function truncateText(text, maxBytes = 12000, keep = 'tail') {
  if (typeof text !== 'string') return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const marker = `\n...[truncated to ${maxBytes} bytes]...\n`;
  const budget = Math.max(256, maxBytes - Buffer.byteLength(marker, 'utf8'));
  if (keep === 'head') {
    return text.slice(0, budget) + marker;
  }
  if (keep === 'both') {
    const half = Math.floor(budget / 2);
    return text.slice(0, half) + marker + text.slice(-half);
  }
  return marker + text.slice(-budget);
}

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function killProcessGroup(pid, signal = 'SIGTERM') {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch {
      // Fallback below.
    }
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Execute a subprocess with timeout, optional stdin payload, and clean
 * process-group termination on timeout or AbortSignal.
 */
export function runExec(command, args, options = {}) {
  const {
    cwd,
    env,
    input,
    timeoutMs = 120_000,
    shell = false,
    signal,
    onStdoutLine,
    onStderrChunk,
    onSpawn,
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (typeof onSpawn === 'function') {
      try {
        onSpawn(child);
      } catch {
        // Never let callback errors orphan the subprocess.
      }
    }

    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const terminate = () => {
      if (child.pid) {
        killProcessGroup(child.pid, 'SIGTERM');
        const hardKill = setTimeout(() => {
          killProcessGroup(child.pid, 'SIGKILL');
        }, 3000);
        hardKill.unref?.();
      }
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (onStdoutLine) {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) onStdoutLine(line);
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (onStderrChunk) onStderrChunk(chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code, termSignal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (onStdoutLine && stdoutBuf.trim()) {
        onStdoutLine(stdoutBuf);
      }
      resolve({
        exitCode: code ?? (timedOut || aborted ? 124 : 1),
        signal: termSignal ?? null,
        stdout,
        stderr,
        timedOut,
        aborted,
      });
    });

    if (input !== undefined && input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

export function normalizeCommandList(cmds) {
  if (!cmds) return [];
  if (!Array.isArray(cmds)) {
    throw new Error('verifyCommands must be an array of shell command strings.');
  }
  return cmds.map((c) => {
    if (typeof c !== 'string' || !c.trim()) {
      throw new Error('Each verifyCommand must be a non-empty string.');
    }
    return c.trim();
  });
}
