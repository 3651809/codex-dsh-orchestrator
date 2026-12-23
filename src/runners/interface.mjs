/**
 * DshRunner contract and least-privilege security policy helpers.
 *
 * Future Phase 2/3 adapters (e.g. `sdk.mjs` speaking stdio JSON-RPC to
 * `dsh --profile sdk` / `sdk-minimal`) implement the same `runTask(options)`
 * signature so the orchestrator and MCP tool schemas remain unchanged.
 */

import path from 'node:path';

const SAFE_PERMISSION_MODES = new Set(['read-only', 'workspace-write']);
const ELEVATED_PERMISSION_MODES = new Set(['auto', 'full-access', 'danger-full-access']);
const VALID_APPROVAL_POLICIES = new Set(['never', 'ask']);
const VALID_SANDBOX_MODES = new Set(['worktree', 'docker']);

const BASE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'SystemRoot',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'COMSPEC',
];

const MODEL_ENV_ALLOWLIST = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'DSH_MODEL',
  'DSH_PROVIDER',
  'DSH_LOG_LEVEL',
];

export function validatePermissionMode(mode) {
  const effective = mode || process.env.DSH_PERMISSION_MODE || 'workspace-write';
  if (SAFE_PERMISSION_MODES.has(effective)) return effective;
  if (ELEVATED_PERMISSION_MODES.has(effective)) {
    if (process.env.DSH_ALLOW_ELEVATED_PERMISSIONS === 'true') {
      return effective;
    }
    throw new Error(
      `Elevated permissionMode "${effective}" is blocked by default least-privilege policy. ` +
        `Use "workspace-write" (recommended) or explicitly set DSH_ALLOW_ELEVATED_PERMISSIONS=true.`
    );
  }
  throw new Error(`Unsupported permissionMode "${effective}".`);
}

export function validateApprovalPolicy(policy) {
  const effective = policy || process.env.DSH_APPROVAL_POLICY || 'never';
  if (!VALID_APPROVAL_POLICIES.has(effective)) {
    throw new Error(`Unsupported approvalPolicy "${effective}". Use "never" or "ask".`);
  }
  return effective;
}

export function validateSandboxMode(mode) {
  const effective = mode || process.env.DSH_SANDBOX_MODE || 'worktree';
  if (!VALID_SANDBOX_MODES.has(effective)) {
    throw new Error(`Unsupported sandboxMode "${effective}". Use "worktree" or "docker".`);
  }
  return effective;
}

/**
 * Build the spawn command/args/shell for a dsh binary.
 * - `.mjs` entrypoints always run through Node with shell:false so paths with
 *   spaces work on Windows and Linux and no executable bit is required.
 * - CLI shims (including Windows `.cmd`/`.bat` and bare `dsh` PATH lookups)
 *   keep using the platform shell on Windows.
 */
export function resolveDshSpawnSpec(dshBin, args = []) {
  const bin = String(dshBin || 'dsh');
  if (path.extname(bin).toLowerCase() === '.mjs') {
    return { command: process.execPath, args: [bin, ...args], shell: false };
  }
  const shell = process.platform === 'win32' && !bin.toLowerCase().endsWith('.exe');
  return { command: bin, args: [...args], shell };
}

/**
 * Build a sanitized environment for spawning a dsh worker process:
 * - Strips unrelated host secrets (GITHUB_TOKEN, AWS_*, GOOGLE_*, SSH_AUTH_SOCK, etc.)
 * - Isolates DSH_HOME into plugin data storage
 * - Omits empty strings so dsh's .env fallback is never shadowed
 * - Matches Windows env var names case-insensitively (e.g. Path vs PATH)
 */
export function buildSanitizedEnv({ dshHomeDir, extraAllowlist = [], sourceEnv = process.env } = {}) {
  const env = {
    NO_COLOR: '1',
    TERM: 'dumb',
    CI: '1',
  };

  const extraFromEnv = (sourceEnv.DSH_ENV_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const allow = new Set([...BASE_ENV_ALLOWLIST, ...MODEL_ENV_ALLOWLIST, ...extraFromEnv, ...extraAllowlist]);
  const allowLower = new Set(Array.from(allow, (k) => k.toLowerCase()));

  for (const [key, val] of Object.entries(sourceEnv)) {
    const matched = process.platform === 'win32' ? allowLower.has(key.toLowerCase()) : allow.has(key);
    if (matched && typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }

  if (dshHomeDir) {
    env.DSH_HOME = dshHomeDir;
  }

  return env;
}
