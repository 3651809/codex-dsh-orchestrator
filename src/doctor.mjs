import fs from 'node:fs';
import path from 'node:path';
import { resolveDataRoot } from './run-store.mjs';
import { resolveSdkDshHome, resolveSdkModelRoute } from './runners/sdk.mjs';
import { runExec } from './utils.mjs';

function parseSemver(raw) {
  const m = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: m[0] };
}

function versionAtLeast(v, major, minor = 0) {
  if (!v) return false;
  return v.major > major || (v.major === major && v.minor >= minor);
}

/**
 * Inspect local prerequisites for running dsh-orchestrator cleanly.
 * Never reads or returns secret values — only boolean presence flags.
 */
export async function runDoctor(options = {}) {
  const env = options.env || process.env;
  const dshBin = options.dshBin || env.DSH_BIN || 'dsh';
  const runnerMode = (options.runnerMode || env.DSH_RUNNER_MODE || 'sdk').toLowerCase();
  const sandboxMode = options.sandboxMode || env.DSH_SANDBOX_MODE || 'worktree';
  const checks = [];
  const nextSteps = [];

  // 1. Node.js runtime check
  const nodeVer = parseSemver(process.versions.node);
  const pluginNodeOk = versionAtLeast(nodeVer, 22, 0);
  const dshNodeOk = versionAtLeast(nodeVer, 24, 9);
  checks.push({
    name: 'node',
    status: pluginNodeOk ? (dshNodeOk ? 'ok' : 'warn') : 'error',
    detail: `Node.js ${process.versions.node} (plugin requires >=22.0; standalone npm dsh requires >=24.9; Desktop App bundles its own runtime)`,
  });

  // 2. Git check
  try {
    const gitRes = await runExec('git', ['--version'], { timeoutMs: 5000 });
    checks.push({
      name: 'git',
      status: gitRes.exitCode === 0 ? 'ok' : 'error',
      detail: gitRes.stdout.trim() || gitRes.stderr.trim() || 'git unavailable',
    });
  } catch (err) {
    checks.push({ name: 'git', status: 'error', detail: err.message });
    nextSteps.push('Install Git (with worktree support, >=2.15).');
  }

  // 3. PLUGIN_DATA writable check
  try {
    const dataRoot = resolveDataRoot(options.dataRoot);
    fs.accessSync(dataRoot, fs.constants.W_OK);
    checks.push({
      name: 'pluginData',
      status: 'ok',
      detail: `Writable: ${dataRoot}`,
    });
  } catch (err) {
    checks.push({ name: 'pluginData', status: 'error', detail: err.message });
  }

  // 4. DeepSeek Harness CLI check (sdk or headless profile)
  let dshFound = false;
  let dshVersion = null;
  const winShell = process.platform === 'win32' && !dshBin.toLowerCase().endsWith('.exe');
  try {
    const verRes = await runExec(dshBin, ['--version'], { timeoutMs: 8000, shell: winShell });
    if (verRes.exitCode === 0) {
      dshFound = true;
      dshVersion = (verRes.stdout || verRes.stderr).trim().split('\n')[0] || 'unknown';
    }
  } catch {
    dshFound = false;
  }

  if (dshFound) {
    if (runnerMode === 'sdk') {
      let sdkProfileOk = false;
      try {
        const helpRes = await runExec(dshBin, ['--profile', 'sdk', '--help'], {
          timeoutMs: 10_000,
          shell: winShell,
        });
        sdkProfileOk = helpRes.exitCode === 0;
      } catch {
        sdkProfileOk = false;
      }

      checks.push({
        name: 'dsh',
        status: sdkProfileOk ? 'ok' : 'warn',
        detail: sdkProfileOk
          ? `${dshBin} (${dshVersion}) supports --profile sdk (JSON-RPC stdio).`
          : `${dshBin} (${dshVersion}) did not exit 0 for "--profile sdk --help".`,
      });
      if (!sdkProfileOk) {
        nextSteps.push('Ensure your DeepSeek Harness installation includes the `sdk` profile (`dsh --profile sdk --help`).');
      }
    } else {
      const requiredFlags = ['--json', '--session-id', '--permission-mode', '--approval-policy'];
      let supportedFlags = [];
      let missingFlags = [];
      try {
        const helpRes = await runExec(dshBin, ['--profile', 'headless', '--help'], {
          timeoutMs: 10_000,
          shell: winShell,
        });
        const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
        supportedFlags = requiredFlags.filter((f) => helpText.includes(f));
        missingFlags = requiredFlags.filter((f) => !helpText.includes(f));
      } catch {
        missingFlags = requiredFlags;
      }

      checks.push({
        name: 'dsh',
        status: missingFlags.length === 0 ? 'ok' : 'warn',
        detail:
          missingFlags.length === 0
            ? `${dshBin} (${dshVersion}) supports all required headless flags.`
            : `${dshBin} (${dshVersion}) is missing or did not advertise headless flags: ${missingFlags.join(', ')}`,
        supportedFlags,
        missingFlags,
      });
      if (missingFlags.length > 0) {
        nextSteps.push('Upgrade/pin @deepseek-ai/dsh to a release supporting headless --json, --session-id, --permission-mode, and --approval-policy.');
      }
    }
  } else {
    checks.push({
      name: 'dsh',
      status: 'error',
      detail: `Command "${dshBin}" not found on PATH.`,
    });
    nextSteps.push(
      'Open DeepSeek Harness Desktop App settings and register the bundled `dsh` command to PATH (or run `npm install -g @deepseek-ai/dsh@<version>`).'
    );
  }

  // 5. Credentials check (Desktop App managed store in sdk mode OR env API key)
  const dshHome = resolveSdkDshHome(options.sdkDshHome, env);
  const credsFile = path.join(dshHome, '.credentials.yaml');
  const settingsFile = path.join(dshHome, 'settings.yaml');
  const hasManagedCreds = fs.existsSync(credsFile);
  const hasSettingsFile = fs.existsSync(settingsFile);
  const route = resolveSdkModelRoute({ dshHomeDir: dshHome, sourceEnv: env });

  const presentKeys = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].filter(
    (k) => typeof env[k] === 'string' && env[k].trim().length > 0
  );
  const emptyKeys = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].filter(
    (k) => Object.prototype.hasOwnProperty.call(env, k) && env[k] === ''
  );

  if (runnerMode === 'sdk') {
    const hasCustomProviderConfig = hasSettingsFile && route.provider !== 'deepseek-official';
    const credsOk = hasManagedCreds || hasCustomProviderConfig || presentKeys.length > 0;
    checks.push({
      name: 'credentials',
      status: credsOk ? 'ok' : 'warn',
      detail: credsOk
        ? [
            hasManagedCreds ? `Found Desktop/DSH credential store at ${credsFile}` : null,
            hasCustomProviderConfig ? `Detected configured provider in ${settingsFile}` : null,
            presentKeys.length > 0 ? `Configured env key(s): ${presentKeys.join(', ')}` : null,
            `Resolved model route: ${route.provider} / ${route.model}`,
          ]
            .filter(Boolean)
            .join('; ')
        : `No ${credsFile} or custom provider detected in ${dshHome}. Configure your model/subscription inside the DeepSeek Harness Desktop App.`,
      dshHome,
      hasManagedCreds,
      hasSettingsFile,
      resolvedRoute: { provider: route.provider, model: route.model },
      emptyEnvVarsSanitizedByRunner: emptyKeys,
    });
    if (!credsOk) {
      nextSteps.push('Sign in / configure your model or third-party subscription inside the DeepSeek Harness Desktop App.');
    }
  } else {
    checks.push({
      name: 'credentials',
      status: presentKeys.length > 0 ? 'ok' : 'warn',
      detail:
        presentKeys.length > 0
          ? `Configured env key(s): ${presentKeys.join(', ')}`
          : 'No DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY detected in environment (headless mode ignores Desktop GUI credentials).',
      emptyEnvVarsSanitizedByRunner: emptyKeys,
    });
    if (presentKeys.length === 0) {
      nextSteps.push('Set DEEPSEEK_API_KEY in the plugin settings dialog or switch DSH_RUNNER_MODE=sdk to reuse Desktop App credentials.');
    }
  }

  // 6. Docker sandbox availability (optional unless sandboxMode === 'docker')
  const dockerImage = env.DSH_DOCKER_IMAGE || null;
  let dockerOk = false;
  try {
    const dRes = await runExec('docker', ['info'], { timeoutMs: 5000 });
    dockerOk = dRes.exitCode === 0;
  } catch {
    dockerOk = false;
  }
  checks.push({
    name: 'docker',
    status: sandboxMode === 'docker' ? (dockerOk && dockerImage ? 'ok' : 'error') : dockerOk ? 'ok' : 'info',
    detail: dockerOk
      ? `Docker daemon reachable. DSH_DOCKER_IMAGE=${dockerImage || '(not set)'}`
      : sandboxMode === 'docker'
        ? 'sandboxMode="docker" requires a running Docker daemon.'
        : 'Docker not available (optional; current sandboxMode="worktree").',
  });
  if (sandboxMode === 'docker' && (!dockerOk || !dockerImage)) {
    nextSteps.push('Start Docker and set DSH_DOCKER_IMAGE to a container image with @deepseek-ai/dsh installed.');
  }

  const ready = !checks.some((c) => c.status === 'error');
  return {
    ready,
    runnerMode,
    sandboxMode,
    readBoundary:
      sandboxMode === 'docker'
        ? 'container-isolated'
        : runnerMode === 'sdk'
          ? 'host-readable (sdk desktop profile; approval/request auto-rejected)'
          : 'host-readable (dsh workspace-write fences writes only, not reads)',
    checks,
    nextSteps,
  };
}
