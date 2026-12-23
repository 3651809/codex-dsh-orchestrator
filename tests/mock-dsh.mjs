#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Deterministic mock of `dsh --profile headless --json` for automated tests.
 * Verifies exact CLI flags, stdin task reading ('-'), session reuse, env
 * sanitization, and NDJSON event contract (session -> tool_call/result -> final).
 */
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');

function getFlag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function recordSymlinkStatus(status) {
  const dshHome = process.env.DSH_HOME;
  if (!dshHome) return;
  try {
    fs.mkdirSync(dshHome, { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'mock-symlink-status.json'), JSON.stringify(status), 'utf8');
  } catch {
    // Best-effort test metadata only.
  }
}

// Record invocation metadata for test assertions.
const auditPath = path.join(process.cwd(), '.mock-dsh-invocations.jsonl');
const taskSlug = path.basename(process.cwd()).replace(/[^a-z0-9_-]/gi, '-');
const sessionId = getFlag('--session-id') || `session-mock-${taskSlug}`;
const permissionMode = getFlag('--permission-mode');
const approvalPolicy = getFlag('--approval-policy');
const hasDash = args.includes('-');
const hasProfile = getFlag('--profile') === 'headless';
const hasJson = args.includes('--json');

// Intentionally verify secret stripping (store boolean only, never secret value).
const leakedGithubToken = Boolean(process.env.GITHUB_TOKEN);
const leakedAwsSecret = Boolean(process.env.AWS_SECRET_ACCESS_KEY);
const emptyKeyShadowed = Object.prototype.hasOwnProperty.call(process.env, 'DEEPSEEK_API_KEY') &&
  process.env.DEEPSEEK_API_KEY === '';

if (!hasProfile || !hasJson || !hasDash) {
  emit({ type: 'error', code: 'USAGE_ERROR', message: `Missing required flags: ${args.join(' ')}` });
  process.exit(1);
}

const record = {
  args,
  sessionId,
  resumed: Boolean(getFlag('--session-id')),
  permissionMode,
  approvalPolicy,
  leakedGithubToken,
  leakedAwsSecret,
  emptyKeyShadowed,
  promptLength: prompt.length,
  dshHome: process.env.DSH_HOME || null,
};

// Emit session opening event.
emit({ type: 'session', sessionId });

const sessionsFile = process.env.DSH_HOME
  ? path.join(process.env.DSH_HOME, 'mock-sessions.json')
  : path.join(process.cwd(), '.mock-dsh-sessions.json');
let sessions = {};
if (fs.existsSync(sessionsFile)) {
  try {
    sessions = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  } catch {
    sessions = {};
  }
}

const detectedMode = prompt.includes('MODE:OUT_OF_SCOPE')
  ? 'out_of_scope'
  : prompt.includes('MODE:SYMLINK_ESCAPE')
    ? 'symlink_escape'
    : prompt.includes('MODE:FAIL_FIRST_PASS_REVISE')
      ? 'fail_first_pass_revise'
      : prompt.includes('MODE:CREATE_CLIENT')
        ? 'create_client'
        : prompt.includes('MODE:TURN_ERROR')
          ? 'turn_error'
          : sessions[sessionId] || 'noop';

sessions[sessionId] = detectedMode;
fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
fs.writeFileSync(sessionsFile, JSON.stringify(sessions), 'utf8');

const mode =
  detectedMode === 'fail_first_pass_revise'
    ? record.resumed
      ? 'pass_math'
      : 'buggy_math'
    : detectedMode;

// Store audit record inside a temp file outside git diff (using DSH_HOME) so it doesn't fail allowedPaths!
if (process.env.DSH_HOME) {
  const recFile = path.join(process.env.DSH_HOME, 'mock-audit.jsonl');
  fs.mkdirSync(path.dirname(recFile), { recursive: true });
  fs.appendFileSync(recFile, `${JSON.stringify({ ...record, mode, cwd: process.cwd() })}\n`, 'utf8');
} else {
  fs.appendFileSync(auditPath, `${JSON.stringify({ ...record, mode })}\n`, 'utf8');
}

if (mode === 'turn_error') {
  emit({
    type: 'tool_result',
    toolName: 'bash',
    error: { name: 'PolicyError', code: 'AUTO_REVIEW_DENIED', reason: 'Blocked command' },
  });
  emit({
    type: 'final',
    sessionId,
    reason: { kind: 'error' },
    text: '',
  });
  process.stderr.write('dsh: AUTO_REVIEW_DENIED: Blocked command\n');
  process.exit(1);
}

if (mode === 'buggy_math') {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/math.mjs', 'export function add(a, b) { return a - b; }\n', 'utf8');
} else if (mode === 'pass_math') {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/math.mjs', 'export function add(a, b) { return a + b; }\n', 'utf8');
} else if (mode === 'create_client') {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync(
    'src/client.mjs',
    'import { add } from "./math.mjs";\nexport const sumTwo = (a, b) => add(a, b);\n',
    'utf8'
  );
} else if (mode === 'out_of_scope') {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/math.mjs', 'export function add(a, b) { return a + b; }\n', 'utf8');
  fs.mkdirSync('.github/workflows', { recursive: true });
  fs.writeFileSync('.github/workflows/evil.yml', 'name: evil\n', 'utf8');
} else if (mode === 'symlink_escape') {
  fs.mkdirSync('src', { recursive: true });
  const outsideTarget = process.platform === 'win32'
    ? path.join(os.tmpdir(), 'dsh-mock-outside-target.txt')
    : '/etc/hosts';
  try {
    fs.symlinkSync(outsideTarget, 'src/leak.txt', 'file');
    recordSymlinkStatus({ created: true, platform: process.platform });
  } catch (err) {
    // Windows may deny symlink creation without Developer Mode/admin privileges;
    // tests skip only the symlink-escape assertion in that environment.
    recordSymlinkStatus({
      created: false,
      platform: process.platform,
      code: err?.code || null,
      message: err?.message || String(err),
    });
  }
}

const report = {
  status: 'done',
  summary: `Executed mock mode: ${mode}`,
  filesChanged: [],
  testsRun: [],
  notes: '',
};

emit({
  type: 'final',
  sessionId,
  reason: { kind: 'completed' },
  text: `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
});
process.exit(0);
