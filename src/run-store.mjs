import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeId, atomicWriteJson, readJson } from './utils.mjs';

export function resolveDataRoot(customRoot) {
  const root =
    customRoot ||
    process.env.PLUGIN_DATA ||
    ((process.env.DSH_HOST ?? 'codex') === 'codex'
      ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'dsh-orchestrator')
      : path.join(os.homedir(), '.gemini', 'dsh-orchestrator'));
  fs.mkdirSync(root, { recursive: true });
  return path.resolve(root);
}

export class RunStore {
  constructor(dataRoot) {
    this.dataRoot = resolveDataRoot(dataRoot);
    this.runsDir = path.join(this.dataRoot, 'runs');
    this.worktreesDir = path.join(this.dataRoot, 'worktrees');
    this.dshHomeDir = path.join(this.dataRoot, 'dsh-home');
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    fs.mkdirSync(this.dshHomeDir, { recursive: true });
  }

  getRunDir(runId) {
    assertSafeId(runId, 'runId');
    return path.join(this.runsDir, runId);
  }

  getStatePath(runId) {
    return path.join(this.getRunDir(runId), 'state.json');
  }

  getLogsDir(runId) {
    const dir = path.join(this.getRunDir(runId), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getTaskLogPath(runId, taskId, attempt) {
    assertSafeId(taskId, 'taskId');
    return path.join(this.getLogsDir(runId), `${taskId}-attempt-${attempt}.ndjson`);
  }

  getTaskStderrPath(runId, taskId, attempt) {
    assertSafeId(taskId, 'taskId');
    return path.join(this.getLogsDir(runId), `${taskId}-attempt-${attempt}.stderr.log`);
  }

  getWorktreePath(runId, taskId) {
    assertSafeId(runId, 'runId');
    assertSafeId(taskId, 'taskId');
    return path.join(this.worktreesDir, runId, taskId);
  }

  getDshHomeDir() {
    fs.mkdirSync(this.dshHomeDir, { recursive: true });
    return this.dshHomeDir;
  }

  exists(runId) {
    return fs.existsSync(this.getStatePath(runId));
  }

  load(runId) {
    const statePath = this.getStatePath(runId);
    if (!fs.existsSync(statePath)) {
      throw new Error(`Run "${runId}" not found at ${statePath}`);
    }
    return readJson(statePath);
  }

  save(state) {
    state.updatedAt = new Date().toISOString();
    atomicWriteJson(this.getStatePath(state.runId), state);
    return state;
  }

  listRuns() {
    if (!fs.existsSync(this.runsDir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const statePath = path.join(this.runsDir, entry.name, 'state.json');
      if (fs.existsSync(statePath)) {
        try {
          results.push(readJson(statePath));
        } catch {
          // Skip unreadable state files.
        }
      }
    }
    return results;
  }
}
