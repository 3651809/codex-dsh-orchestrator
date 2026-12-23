import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveDataRoot } from '../src/run-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = path.join(ROOT, 'scripts', 'build-codex.mjs');
const ENV_KEYS = ['DSH_HOST', 'CODEX_HOME', 'PLUGIN_DATA', 'HOME', 'USERPROFILE'];
const ENV_BASE = Object.fromEntries(
  'PATH PATHEXT SystemRoot TEMP TMP HOME USERPROFILE'.split(' ')
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])
);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function temp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, vars) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => ENV_KEYS.forEach((key) => saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key])));
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) value === undefined ? delete process.env[key] : (process.env[key] = value);
}

function setup(t, vars = {}) {
  const dir = temp(t, 'dsh-host-');
  const home = path.join(dir, 'home');
  const codexHome = path.join(dir, 'codex');
  for (const target of [home, codexHome]) fs.mkdirSync(target, { recursive: true });
  setEnv(t, { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, ...vars });
  return { dir, home, codexHome };
}

describe('resolveDataRoot host defaults', () => {
  it('prefers customRoot over PLUGIN_DATA and CODEX_HOME', (t) => {
    const { dir } = setup(t, { DSH_HOST: 'codex' });
    process.env.PLUGIN_DATA = path.join(dir, 'plugin-data');
    const custom = path.join(dir, 'custom');
    assert.equal(resolveDataRoot(custom), path.resolve(custom));
    assert.ok(fs.existsSync(custom));
  });
  it('prefers PLUGIN_DATA over CODEX_HOME for codex host', (t) => {
    const { dir } = setup(t, { DSH_HOST: 'codex' });
    const pluginData = path.join(dir, 'plugin-data');
    process.env.PLUGIN_DATA = pluginData;
    assert.equal(resolveDataRoot(), path.resolve(pluginData));
    assert.ok(fs.existsSync(pluginData));
  });
  it('uses CODEX_HOME/dsh-orchestrator when DSH_HOST=codex', (t) => {
    const { codexHome } = setup(t, { DSH_HOST: 'codex' });
    assert.equal(resolveDataRoot(), path.resolve(path.join(codexHome, 'dsh-orchestrator')));
    assert.ok(fs.existsSync(path.join(codexHome, 'dsh-orchestrator')));
  });
  it('falls back to ~/.codex/dsh-orchestrator when CODEX_HOME is unset', (t) => {
    const { home } = setup(t, { DSH_HOST: 'codex', CODEX_HOME: undefined });
    assert.equal(resolveDataRoot(), path.resolve(path.join(home, '.codex', 'dsh-orchestrator')));
  });
  it('keeps ~/.gemini/dsh-orchestrator for non-codex hosts', (t) => {
    const { home } = setup(t, { DSH_HOST: 'gemini' });
    assert.equal(resolveDataRoot(), path.resolve(path.join(home, '.gemini', 'dsh-orchestrator')));
  });
});

const SOURCE_ENTRIES = [
  'package.json', 'src', 'scripts',
  'skills', 'rules', 'codex', 'README.md', 'LICENSE',
];

describe('Codex marketplace build (isolated copy)', () => {
  it('builds plugin files and exposes MCP tools with isolated CODEX_HOME', (t) => {
    assert.ok(fs.existsSync(BUILD), `missing build script: ${BUILD}`);
    const root = temp(t, 'dsh-codex-build-');
    const copy = path.join(root, 'project copy');
    fs.mkdirSync(copy, { recursive: true });
    for (const entry of SOURCE_ENTRIES) {
      const src = path.join(ROOT, entry);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(copy, entry), { recursive: true });
    }
    const build = spawnSync(process.execPath, [path.join(copy, 'scripts', 'build-codex.mjs')], {
      cwd: copy, env: ENV_BASE, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(build.status, 0, `build failed: ${build.error?.message || build.stderr || build.stdout}`);

    const out = path.join(copy, 'dist', 'codex');
    const pluginDir = path.join(out, 'plugins', 'dsh-orchestrator');
    const marketplacePath = path.join(out, '.agents', 'plugins', 'marketplace.json');
    const pluginPath = path.join(pluginDir, '.codex-plugin', 'plugin.json');
    const mcpPath = path.join(pluginDir, '.mcp.json');
    const skillPath = path.join(pluginDir, 'skills', 'dsh-orchestrate', 'SKILL.md');
    for (const file of [marketplacePath, pluginPath, mcpPath, skillPath]) assert.ok(fs.existsSync(file), `missing: ${file}`);
    assert.ok(readJson(marketplacePath) instanceof Object);
    const manifest = readJson(pluginPath);
    assert.equal(manifest.name, 'dsh-orchestrator');
    assert.ok(fs.readFileSync(skillPath, 'utf8').trim().length > 0);

    const server = readJson(mcpPath).mcpServers?.['dsh-orchestrator'];
    assert.ok(server, 'mcpServers.dsh-orchestrator missing');
    assert.ok(server.env_vars?.includes('DSH_MAX_CONCURRENCY'), 'server.env_vars missing DSH_MAX_CONCURRENCY');
    assert.equal(server.command, 'node');
    assert.deepEqual(server.args, [path.join(pluginDir, 'src', 'server.mjs')]);
    assert.equal(server.env?.DSH_HOST, 'codex');

    const codexHome = path.join(root, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const env = { ...ENV_BASE, ...server.env, CODEX_HOME: codexHome };
    const input = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n${
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`;
    const run = spawnSync(server.command, server.args, {
      cwd: copy, env, input, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(run.status, 0, `mcp failed: ${run.error?.message || run.stderr || run.stdout}`);
    const responses = (run.stdout || '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const names = (responses.find((entry) => entry.id === 2)?.result?.tools || []).map((tool) => tool.name);
    assert.ok(names.includes('dsh_gate_batch'), `tools missing dsh_gate_batch: ${names.join(', ')}`);
    assert.ok(names.includes('dsh_record_review'), `tools missing dsh_record_review: ${names.join(', ')}`);
  });
});
