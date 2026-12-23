import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeId, isProtectedBranch, matchesAnyGlob, runExec, truncateText } from './utils.mjs';

const DEFAULT_FORBIDDEN_PATHS = [
  '.github/**',
  '.git/**',
  '.env',
  '.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
];

async function git(repoOrWorktree, args, options = {}) {
  const result = await runExec('git', args, {
    cwd: repoOrWorktree,
    timeoutMs: options.timeoutMs ?? 60_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(options.env || {}),
    },
  });
  if (result.exitCode !== 0 && !options.allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${result.exitCode}): ${result.stderr || result.stdout}`);
  }
  return result;
}

export async function resolveRepoRoot(repoPath) {
  const res = await git(repoPath, ['rev-parse', '--show-toplevel']);
  return res.stdout.trim();
}

export async function branchExists(repoRoot, branchName) {
  const res = await git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
    allowFail: true,
  });
  return res.exitCode === 0;
}

export async function getCurrentBranch(repoRoot) {
  const res = await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.stdout.trim();
}

export async function ensureIntegrationBranch(repoRoot, baseBranch, integrationBranch, allowMain = false) {
  if (!allowMain && isProtectedBranch(integrationBranch)) {
    throw new Error(
      `Refusing to use protected branch "${integrationBranch}" as integrationBranch. ` +
        `Choose a dedicated feature branch (e.g. dsh/feat-xxx).`
    );
  }
  if (!(await branchExists(repoRoot, baseBranch))) {
    throw new Error(`Base branch "${baseBranch}" does not exist in ${repoRoot}.`);
  }
  if (!(await branchExists(repoRoot, integrationBranch))) {
    await git(repoRoot, ['branch', integrationBranch, baseBranch]);
  }
  const shaRes = await git(repoRoot, ['rev-parse', integrationBranch]);
  return shaRes.stdout.trim();
}

export async function createTaskWorktree(repoRoot, integrationBranch, branchName, worktreePath) {
  assertSafeId(path.basename(worktreePath), 'worktreeName');
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  if (fs.existsSync(worktreePath)) {
    // Re-use if it already points to the expected task branch; otherwise remove cleanly.
    const check = await git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
    if (check.exitCode === 0 && check.stdout.trim() === branchName) {
      const head = await git(worktreePath, ['rev-parse', 'HEAD']);
      return { worktreePath, branch: branchName, baseCommit: head.stdout.trim(), reused: true };
    }
    await removeTaskWorktree(repoRoot, worktreePath);
  }

  const hasBranch = await branchExists(repoRoot, branchName);
  if (hasBranch) {
    await git(repoRoot, ['worktree', 'add', worktreePath, branchName]);
  } else {
    await git(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, integrationBranch]);
  }

  const baseCommit = (await git(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { worktreePath, branch: branchName, baseCommit, reused: false };
}

export async function removeTaskWorktree(repoRoot, worktreePath) {
  if (!worktreePath) return;
  await git(repoRoot, ['worktree', 'remove', '--force', worktreePath], { allowFail: true });
  await git(repoRoot, ['worktree', 'prune'], { allowFail: true });
  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
}

function addNulSeparated(output, files) {
  for (const entry of output.split('\0')) {
    if (entry) files.add(entry);
  }
}

export async function getChangedFiles(worktreePath, baseCommit) {
  const diffFiles = new Set();

  if (baseCommit) {
    const committed = await git(worktreePath, [
      'diff', '--name-only', '-z', '--no-renames', `${baseCommit}..HEAD`,
    ]);
    addNulSeparated(committed.stdout, diffFiles);
  }

  const unstaged = await git(worktreePath, ['diff', '--name-only', '-z', '--no-renames']);
  addNulSeparated(unstaged.stdout, diffFiles);

  const staged = await git(worktreePath, ['diff', '--cached', '--name-only', '-z', '--no-renames']);
  addNulSeparated(staged.stdout, diffFiles);

  const untracked = await git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z']);
  addNulSeparated(untracked.stdout, diffFiles);

  return Array.from(diffFiles).sort();
}

/**
 * Compute the tree object for the worktree's current contents (HEAD + working
 * tree) using a throwaway Git index, leaving the real index untouched.
 */
export async function getTaskTree(worktreePath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-task-tree-'));
  const env = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
  try {
    await git(worktreePath, ['read-tree', 'HEAD'], { env });
    await git(worktreePath, ['add', '-A'], { env });
    const res = await git(worktreePath, ['write-tree'], { env });
    const treeId = res.stdout.trim();
    if (!treeId) {
      throw new Error('git write-tree returned an empty tree id.');
    }
    return treeId;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Validate changed files against allowedPaths/forbiddenPaths and ensure no
 * symlink escapes the worktree directory.
 */
export function checkPathBoundaries(worktreePath, changedFiles, allowedPaths = [], forbiddenPaths = []) {
  const violations = [];
  const effectiveForbidden = [...new Set([...DEFAULT_FORBIDDEN_PATHS, ...forbiddenPaths])];
  const realRoot = fs.realpathSync(worktreePath);

  for (const relPath of changedFiles) {
    const normalized = relPath.replace(/\\/g, '/');

    if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
      violations.push({
        type: 'PATH_TRAVERSAL',
        file: relPath,
        reason: 'Relative path escapes repository root.',
      });
      continue;
    }

    if (matchesAnyGlob(normalized, effectiveForbidden)) {
      violations.push({
        type: 'FORBIDDEN_PATH',
        file: relPath,
        reason: 'Matches forbidden path policy.',
      });
      continue;
    }

    if (Array.isArray(allowedPaths) && allowedPaths.length > 0 && !matchesAnyGlob(normalized, allowedPaths)) {
      violations.push({
        type: 'OUT_OF_SCOPE',
        file: relPath,
        reason: 'Not matched by task allowedPaths.',
      });
    }

    // Check symlink escape even if file is inside allowedPaths.
    const fullPath = path.join(worktreePath, relPath);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(fullPath);
        const resolved = path.resolve(path.dirname(fullPath), target);
        let canonical = resolved;
        try {
          canonical = fs.realpathSync(fullPath);
        } catch {
          // Dangling symlink: still verify target resolves inside worktree.
          canonical = resolved;
        }
        const inside = canonical === realRoot || canonical.startsWith(`${realRoot}${path.sep}`);
        if (!inside) {
          violations.push({
            type: 'SYMLINK_ESCAPE',
            file: relPath,
            reason: `Symlink points outside worktree (${target}).`,
          });
        }
      }
    } catch {
      // File was deleted; path policy check above still applies.
    }
  }

  return violations;
}

export async function getWorktreeDiff(worktreePath, baseCommit, { statOnly = false, files = [], maxBytes = 24000, treeId } = {}) {
  const pathspec = Array.isArray(files) && files.length > 0 ? ['--', ...files] : [];
  const baseRef = baseCommit || 'HEAD';

  if (treeId) {
    // Diff the verified snapshot tree (which includes formerly untracked files)
    // instead of the live working tree. Fail closed on any Git error.
    const diffArgs = ['-c', 'core.quotePath=false', 'diff'];
    const statRes = await git(worktreePath, [...diffArgs, '--stat', baseRef, treeId, ...pathspec]);
    const namesRes = await git(worktreePath, [
      ...diffArgs, '--name-only', '-z', '--no-renames', baseRef, treeId, ...pathspec,
    ]);
    const changedFilesSet = new Set();
    addNulSeparated(namesRes.stdout, changedFilesSet);
    const changedFiles = Array.from(changedFilesSet).sort();
    const diffStat = truncateText(statRes.stdout.trim(), 6000, 'head');

    if (statOnly) {
      return { changedFiles, diffStat, patch: '', truncated: false };
    }

    const patchRes = await git(worktreePath, [...diffArgs, baseRef, treeId, ...pathspec]);
    const fullPatch = patchRes.stdout;
    const truncated = Buffer.byteLength(fullPatch, 'utf8') > maxBytes;
    return {
      changedFiles,
      diffStat,
      patch: truncateText(fullPatch, maxBytes, 'both'),
      truncated,
    };
  }

  const statRes = await git(worktreePath, ['-c', 'core.quotePath=false', 'diff', '--stat', baseRef, ...pathspec], { allowFail: true });
  const changedFiles = await getChangedFiles(worktreePath, baseCommit);

  if (statOnly) {
    return {
      changedFiles,
      diffStat: truncateText(statRes.stdout.trim(), 6000, 'head'),
      patch: '',
      truncated: false,
    };
  }

  const patchRes = await git(worktreePath, ['-c', 'core.quotePath=false', 'diff', baseRef, ...pathspec], { allowFail: true });
  let fullPatch = patchRes.stdout;

  // Include untracked files preview so verifier never misses newly created files.
  const untracked = await git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true });
  const untrackedFiles = new Set();
  addNulSeparated(untracked.stdout, untrackedFiles);
  for (const rel of untrackedFiles) {
    if (files.length > 0 && !files.includes(rel)) continue;
    const fp = path.join(worktreePath, rel);
    try {
      const stat = fs.lstatSync(fp);
      if (stat.isFile() && stat.size <= 16_384) {
        const body = fs.readFileSync(fp, 'utf8');
        fullPatch += `\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${body.split('\n').length} @@\n${body
          .split('\n')
          .map((l) => `+${l}`)
          .join('\n')}\n`;
      } else {
        fullPatch += `\n--- /dev/null\n+++ b/${rel} (untracked, ${stat.isSymbolicLink() ? 'symlink' : `${stat.size} bytes`})\n`;
      }
    } catch {
      // Ignore vanished files.
    }
  }

  const truncated = Buffer.byteLength(fullPatch, 'utf8') > maxBytes;
  return {
    changedFiles,
    diffStat: truncateText(statRes.stdout.trim(), 6000, 'head'),
    patch: truncateText(fullPatch, maxBytes, 'both'),
    truncated,
  };
}

export async function commitWorktreeChanges(worktreePath, message) {
  const status = await git(worktreePath, ['status', '--porcelain']);
  if (status.stdout.trim()) {
    await git(worktreePath, ['add', '-A']);
    await git(worktreePath, [
      '-c', 'user.name=Codex DSH Orchestrator',
      '-c', 'user.email=dsh-orchestrator@local',
      'commit', '--no-verify', '-m', message,
    ]);
  }
  return (await git(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
}

/**
 * Safely merge a task branch into integrationBranch without switching the user's
 * main checkout unless integrationBranch is already checked out there.
 */
export async function mergeTaskBranch(repoRoot, integrationBranch, taskBranch, worktreePath, {
  allowMain = false,
  squash = false,
  commitMessage,
  expectedTree,
} = {}) {
  if (!allowMain && isProtectedBranch(integrationBranch)) {
    throw new Error(`Refusing to merge directly into protected branch "${integrationBranch}".`);
  }

  const taskCheckedOut = await getCurrentBranch(worktreePath);
  if (taskCheckedOut !== taskBranch) {
    throw new Error(
      `Refusing to commit/merge: worktree ${worktreePath} is on "${taskCheckedOut}", expected task branch "${taskBranch}".`
    );
  }

  const checkedOut = await getCurrentBranch(repoRoot);
  if (checkedOut === integrationBranch) {
    const integrationStatus = await git(repoRoot, ['status', '--porcelain']);
    if (integrationStatus.stdout.trim()) {
      throw new Error(
        `Refusing to merge: integration checkout "${integrationBranch}" has uncommitted changes.`
      );
    }
  }

  const treeBeforeCommit = await getTaskTree(worktreePath);
  if (expectedTree && treeBeforeCommit !== expectedTree) {
    throw new Error(
      `Refusing to commit/merge stale worktree: tree ${treeBeforeCommit} does not match verified tree ${expectedTree}.`
    );
  }

  const commitSha = await commitWorktreeChanges(worktreePath, commitMessage || `chore(dsh): apply ${taskBranch}`);
  if (!commitSha) {
    throw new Error('Refusing to merge: commitWorktreeChanges did not return a commit SHA.');
  }

  const committedTree = (await git(worktreePath, ['rev-parse', `${commitSha}^{tree}`])).stdout.trim();
  if (committedTree !== treeBeforeCommit || (expectedTree && committedTree !== expectedTree)) {
    throw new Error(
      `Refusing to merge: committed tree ${committedTree} does not match expected tree ${expectedTree || treeBeforeCommit}.`
    );
  }

  if (checkedOut === integrationBranch) {
    // Merge directly in repoRoot only if it is cleanly on integrationBranch.
    const args = squash ? ['merge', '--squash', commitSha] : ['merge', '--no-ff', '--no-edit', commitSha];
    const mergeRes = await git(repoRoot, args, { allowFail: true });
    if (mergeRes.exitCode !== 0) {
      await git(repoRoot, ['merge', '--abort'], { allowFail: true });
      return { merged: false, conflicts: mergeRes.stdout || mergeRes.stderr };
    }
    if (squash) {
      await git(repoRoot, [
        '-c', 'user.name=Codex DSH Orchestrator',
        '-c', 'user.email=dsh-orchestrator@local',
        'commit', '--no-verify', '-m', commitMessage || `feat(dsh): squash merge ${taskBranch}`,
      ]);
    }
    const sha = (await git(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
    return { merged: true, mergedCommit: sha };
  }

  // Otherwise perform the merge inside a temporary integration worktree so the user's checkout stays untouched!
  const tmpMergeDir = path.join(path.dirname(worktreePath), `_merge-${Date.now()}`);
  try {
    await git(repoRoot, ['worktree', 'add', tmpMergeDir, integrationBranch]);
    const tmpStatus = await git(tmpMergeDir, ['status', '--porcelain']);
    if (tmpStatus.stdout.trim()) {
      throw new Error(
        `Refusing to merge: integration checkout "${integrationBranch}" has uncommitted changes.`
      );
    }
    const args = squash ? ['merge', '--squash', commitSha] : ['merge', '--no-ff', '--no-edit', commitSha];
    const mergeRes = await git(tmpMergeDir, args, { allowFail: true });
    if (mergeRes.exitCode !== 0) {
      await git(tmpMergeDir, ['merge', '--abort'], { allowFail: true });
      return { merged: false, conflicts: mergeRes.stdout || mergeRes.stderr };
    }
    if (squash) {
      await git(tmpMergeDir, [
        '-c', 'user.name=Codex DSH Orchestrator',
        '-c', 'user.email=dsh-orchestrator@local',
        'commit', '--no-verify', '-m', commitMessage || `feat(dsh): squash merge ${taskBranch}`,
      ]);
    }
    const sha = (await git(tmpMergeDir, ['rev-parse', 'HEAD'])).stdout.trim();
    return { merged: true, mergedCommit: sha };
  } finally {
    await removeTaskWorktree(repoRoot, tmpMergeDir);
  }
}
