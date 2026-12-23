import { randomUUID } from 'node:crypto';
import { runExec, truncateText } from './utils.mjs';
import { checkPathBoundaries, getChangedFiles, getTaskTree } from './worktree.mjs';

/**
 * Build a minimal environment for running verification commands inside a worktree.
 */
function buildVerifyEnv() {
  const allow = [
    'PATH', 'Path', 'HOME', 'USER', 'USERNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR',
    'TEMP', 'TMP', 'NODE_ENV', 'CI',
    // Windows essentials (SystemRoot and friends are required by many tools).
    'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
    'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
    'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  ];
  const env = { CI: '1' };
  for (const key of allow) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Layer 1 deterministic verification gate:
 * 1. Ensures all changed/untracked files stay inside allowedPaths and outside forbiddenPaths.
 * 2. Detects symlinks escaping the worktree root.
 * 3. Runs every verifyCommand with timeout and captures exit code + truncated output.
 */
export async function runDeterministicGate(task, options = {}) {
  const worktreePath = task.worktreePath;
  if (!worktreePath) {
    throw new Error(`Task "${task.id}" has no worktreePath assigned.`);
  }

  const gateId = randomUUID();
  const commandResults = [];
  const timeoutMs = (options.commandTimeoutSeconds ?? Math.min(task.timeoutSeconds ?? 300, 300)) * 1000;
  const verifyEnv = buildVerifyEnv();

  const checkBoundaries = async () => {
    const changedFiles = await getChangedFiles(worktreePath, task.baseCommit);
    const violations = checkPathBoundaries(
      worktreePath,
      changedFiles,
      task.allowedPaths || [],
      task.forbiddenPaths || []
    );
    return { changedFiles, violations };
  };

  // Validate boundaries BEFORE any getTaskTree call: getTaskTree runs `git add -A`,
  // which would write forbidden contents into the shared Git object database.
  const before = await checkBoundaries();
  if (before.violations.length > 0) {
    return {
      gateId,
      treeId: null,
      treeChanged: false,
      passed: false,
      changedFiles: before.changedFiles,
      violations: before.violations,
      skippedCommandsDueToSecurityViolation: (task.verifyCommands || []).length > 0,
      commandResults,
      checkedAt: new Date().toISOString(),
    };
  }

  const treeBeforeVerify = await getTaskTree(worktreePath);

  for (const cmd of task.verifyCommands || []) {
    const res = await runExec(cmd, [], {
      cwd: worktreePath,
      env: verifyEnv,
      shell: true,
      timeoutMs,
    });
    commandResults.push({
      command: cmd,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      passed: res.exitCode === 0 && !res.timedOut,
      output: truncateText(`${res.stdout}\n${res.stderr}`.trim(), 4000, 'tail'),
    });
  }

  // Verify commands may have created forbidden/out-of-scope files; recheck
  // boundaries before getTaskTree so violations never reach the object database.
  const after = await checkBoundaries();
  if (after.violations.length > 0) {
    return {
      gateId,
      treeId: null,
      treeChanged: false,
      passed: false,
      changedFiles: after.changedFiles,
      violations: after.violations,
      skippedCommandsDueToSecurityViolation: false,
      commandResults,
      checkedAt: new Date().toISOString(),
    };
  }

  const treeAfterVerify = await getTaskTree(worktreePath);
  const treeChanged = treeAfterVerify !== treeBeforeVerify;
  const allCommandsPassed = commandResults.every((c) => c.passed);
  const passed = allCommandsPassed && !treeChanged;

  return {
    gateId,
    treeId: treeAfterVerify,
    treeChanged,
    passed,
    changedFiles: after.changedFiles,
    violations: [],
    skippedCommandsDueToSecurityViolation: false,
    commandResults,
    checkedAt: new Date().toISOString(),
  };
}
