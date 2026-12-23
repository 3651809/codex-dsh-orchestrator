#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

/**
 * Deterministic mock of `dsh --profile sdk` JSON-RPC 2.0 stdio runtime.
 * Speaks the exact wire contract:
 *   initialize -> session/resume? -> session/working-directory/set -> session/prompt -> session/wait -> shutdown
 *   Notifications: session.event, session.status
 *   Server->Client request: approval/request (verifies fail-closed rejection!)
 */
const args = process.argv.slice(2);
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

if (!args.includes('--profile') || args[args.indexOf('--profile') + 1] !== 'sdk') {
  process.stderr.write(`mock-dsh-sdk: expected --profile sdk, got ${args.join(' ')}\n`);
  process.exit(1);
}

const dshHome = process.env.DSH_HOME || '';
const auditFile = dshHome ? path.join(dshHome, 'mock-sdk-audit.jsonl') : null;
const sessionsFile = dshHome ? path.join(dshHome, 'mock-sdk-sessions.json') : null;

function loadSessions() {
  if (!sessionsFile || !fs.existsSync(sessionsFile)) return {};
  try {
    return JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  } catch {
    return {};
  }
}

function saveSessions(map) {
  if (!sessionsFile) return;
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
  fs.writeFileSync(sessionsFile, JSON.stringify(map), 'utf8');
}

function audit(entry) {
  if (!auditFile) return;
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.appendFileSync(auditFile, `${JSON.stringify(entry)}\n`, 'utf8');
}

let initialized = false;
let initParams = null;
const resumedSessions = new Set();
const workingDirs = new Map();
const pendingApprovals = new Map();
let nextServerReqId = 1000;
const sessionState = loadSessions();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }

  // Response to server->client request (e.g., approval/request).
  if (frame.id !== undefined && !frame.method) {
    const waiter = pendingApprovals.get(frame.id);
    if (waiter) {
      pendingApprovals.delete(frame.id);
      waiter(frame);
    }
    return;
  }

  const { id, method, params } = frame;
  if (method === 'initialize') {
    initialized = true;
    initParams = params || {};
    audit({
      event: 'initialize',
      provider: initParams.provider,
      model: initParams.model,
      approvalRequests: initParams.approvalRequests,
      dshHome,
      leakedGithubToken: Boolean(process.env.GITHUB_TOKEN),
      leakedAwsSecret: Boolean(process.env.AWS_SECRET_ACCESS_KEY),
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } },
    });
    return;
  }

  if (!initialized && method !== 'shutdown') {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'initialize must complete first' } });
    return;
  }

  if (method === 'session/resume') {
    const sid = params?.sessionId;
    if (!sid || !sessionState[sid]) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: `session not found: ${sid}` } });
      return;
    }
    resumedSessions.add(sid);
    audit({ event: 'session/resume', sessionId: sid });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/working-directory/set') {
    const sid = params?.sessionId;
    const cwd = params?.path;
    workingDirs.set(sid, cwd);
    audit({ event: 'session/working-directory/set', sessionId: sid, path: cwd });
    send({ jsonrpc: '2.0', id, result: { cwd } });
    return;
  }

  if (method === 'session/prompt') {
    const sid = params?.sessionId;
    const blocks = params?.contentBlocks || [];
    const prompt = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    const cwd = workingDirs.get(sid) || process.cwd();
    const isResumed = resumedSessions.has(sid);

    const detected = prompt.includes('MODE:FAIL_FIRST_PASS_REVISE')
      ? 'fail_first_pass_revise'
      : prompt.includes('MODE:APPROVAL_TEST')
        ? 'approval_test'
        : prompt.includes('MODE:CREATE_CLIENT')
          ? 'create_client'
          : sessionState[sid] || 'noop';

    sessionState[sid] = detected;
    saveSessions(sessionState);

    const mode = detected === 'fail_first_pass_revise'
      ? (isResumed ? 'pass_math' : 'buggy_math')
      : detected;

    audit({ event: 'session/prompt', sessionId: sid, mode, isResumed, cwd });
    send({ jsonrpc: '2.0', id, result: { messageId: `msg-${Date.now()}` } });

    // Simulate turn asynchronously so session/wait observes it cleanly.
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId: sid, status: 'running' } });

      const finish = (turnKind, text) => {
        send({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: sid,
            event: {
              type: 'assistant/message',
              message: { role: 'assistant', content: [{ type: 'text', text }] },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: sid,
            event: { type: 'turn/end', reason: { kind: turnKind } },
          },
        });
        send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId: sid, status: 'idle' } });
      };

      if (mode === 'approval_test') {
        const reqId = nextServerReqId++;
        pendingApprovals.set(reqId, (resp) => {
          audit({ event: 'approval_response', sessionId: sid, outcome: resp.result?.outcome });
          const outcome = resp.result?.outcome || 'rejected';
          if (outcome === 'rejected') {
            send({
              jsonrpc: '2.0',
              method: 'session.event',
              params: {
                sessionId: sid,
                event: { type: 'turn/end', reason: { kind: 'error', code: 'APPROVAL_REJECTED', message: 'Rejected by host' } },
              },
            });
            send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId: sid, status: 'idle' } });
          } else {
            finish('completed', 'Allowed unexpectedly');
          }
        });
        send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'approval/request',
          params: { sessionId: sid, toolName: 'dangerous_shell', reason: 'Needs host escalation' },
        });
        return;
      }

      if (mode === 'buggy_math') {
        fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'src/math.mjs'), 'export function add(a, b) { return a - b; }\n', 'utf8');
      } else if (mode === 'pass_math') {
        fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'src/math.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
      } else if (mode === 'create_client') {
        fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(cwd, 'src/client.mjs'),
          'import { add } from "./math.mjs";\nexport const sumTwo = (a, b) => add(a, b);\n',
          'utf8'
        );
      }

      const report = { status: 'done', summary: `SDK mock mode: ${mode}`, filesChanged: [], testsRun: [], notes: '' };
      finish('completed', `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``);
    }, 30);
    return;
  }

  if (method === 'session/wait') {
    const sid = params?.sessionId;
    // Wait until mock session emits idle status (poll simply for test determinism).
    const check = () => {
      if (pendingApprovals.size > 0) {
        setTimeout(check, 20);
        return;
      }
      setTimeout(() => {
        send({ jsonrpc: '2.0', id, result: {} });
      }, 120);
    };
    setTimeout(check, 40);
    return;
  }

  if (method === 'shutdown') {
    audit({ event: 'shutdown' });
    send({ jsonrpc: '2.0', id, result: {} });
    setTimeout(() => process.exit(0), 20);
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
});
