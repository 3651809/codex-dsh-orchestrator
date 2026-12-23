#!/usr/bin/env node
import readline from 'node:readline';
import { runDoctor } from './doctor.mjs';
import { Orchestrator } from './orchestrator.mjs';

const SERVER_INFO = {
  name: 'dsh-orchestrator',
  version: '0.2.0',
};

const TOOLS = [
  {
    name: 'dsh_doctor',
    description:
      'Check local prerequisites (Node.js, Git, writable PLUGIN_DATA, dsh --profile sdk or headless, Desktop App credential store / API key presence, and optional Docker sandbox) without exposing secret values.',
    inputSchema: {
      type: 'object',
      properties: {
        runnerMode: {
          type: 'string',
          enum: ['sdk', 'headless'],
          description: 'Optional runner mode to validate against (default: sdk).',
        },
        sandboxMode: {
          type: 'string',
          enum: ['worktree', 'docker'],
          description: 'Optional sandbox mode to validate against.',
        },
      },
    },
  },
  {
    name: 'dsh_init_run',
    description:
      'Initialize a new DAG orchestration run in a Git repository with a dedicated integrationBranch and least-privilege DeepSeek Harness defaults (sdk mode by default, reusing ~/.dsh Desktop App login).',
    inputSchema: {
      type: 'object',
      required: ['repoPath', 'tasks'],
      properties: {
        repoPath: { type: 'string', description: 'Path to the Git repository.' },
        runId: { type: 'string', description: 'Optional safe slug identifier for this run.' },
        baseBranch: { type: 'string', description: 'Base branch to branch from (default: main).' },
        integrationBranch: {
          type: 'string',
          description: 'Dedicated target branch for merged subtasks (never main/master).',
        },
        sandboxMode: {
          type: 'string',
          enum: ['worktree', 'docker'],
          description: 'Isolation mode (default: worktree; docker requires DSH_RUNNER_MODE=headless).',
        },
        permissionMode: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: 'DSH permission preset (default: workspace-write; sdk mode auto-rejects approval/request).',
        },
        approvalPolicy: {
          type: 'string',
          enum: ['never', 'ask'],
          description: 'DSH approval policy for unattended runs (default: never).',
        },
        maxConcurrency: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional maximum concurrent DSH workers (positive integer, no upper cap). When omitted, concurrency is automatic: it tracks the peak DAG width and grows as tasks become READY.',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['id', 'goal'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              goal: { type: 'string' },
              contextFiles: { type: 'array', items: { type: 'string' } },
              allowedPaths: { type: 'array', items: { type: 'string' } },
              forbiddenPaths: { type: 'array', items: { type: 'string' } },
              verifyCommands: { type: 'array', items: { type: 'string' } },
              acceptanceCriteria: { type: 'array', items: { type: 'string' } },
              maxRetries: { type: 'integer', minimum: 0, maximum: 5 },
              timeoutSeconds: { type: 'integer', minimum: 10, maximum: 3600 },
            },
          },
        },
      },
    },
  },
  {
    name: 'dsh_dispatch',
    description:
      'Create isolated Git worktrees for READY subtasks and launch dsh --profile sdk (or headless) workers with sanitized env variables.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        taskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of READY task IDs; defaults to all READY tasks (subject to maxConcurrency).',
        },
      },
    },
  },
  {
    name: 'dsh_status',
    description:
      'Get concise status, retry counts, gate flags, and structured summaries for all subtasks in a run (without loading raw NDJSON logs).',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        waitSeconds: {
          type: 'integer',
          minimum: 0,
          maximum: 300,
          description: 'Optional long-poll wait until any running task changes state.',
        },
      },
    },
  },
  {
    name: 'dsh_gate_check',
    description:
      'Run Layer 1 deterministic verification inside a subtask worktree: allowed/forbidden path checks, symlink escape detection, and verifyCommands.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'taskId'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        commandTimeoutSeconds: { type: 'integer', minimum: 5, maximum: 600 },
      },
    },
  },
  {
    name: 'dsh_gate_batch',
    description:
      'Run Layer 1 deterministic verification in parallel for multiple subtasks in a run. Defaults to all AWAITING_GATE tasks.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        taskIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of AWAITING_GATE task IDs to verify in parallel; defaults to all AWAITING_GATE tasks.',
        },
        commandTimeoutSeconds: { type: 'integer', minimum: 5, maximum: 600 },
      },
    },
  },
  {
    name: 'dsh_record_review',
    description:
      'Record Layer 2 independent reviews for a gate: requires at least 2 distinct read-only independent reviewer IDs and both contract and integration focuses.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'taskId', 'attempt', 'gateId', 'reviews'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        attempt: { type: 'integer', minimum: 1 },
        gateId: { type: 'string' },
        reviews: {
          type: 'array',
          minItems: 2,
          description:
            'At least 2 reviews from distinct read-only independent reviewer IDs; both "contract" and "integration" focuses are required.',
          items: {
            type: 'object',
            required: ['reviewer', 'focus', 'verdict', 'summary'],
            properties: {
              reviewer: { type: 'string', description: 'Distinct read-only independent reviewer ID.' },
              focus: { type: 'string', enum: ['contract', 'integration'] },
              verdict: { type: 'string', enum: ['APPROVE', 'REVISE', 'ESCALATE'] },
              summary: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'dsh_get_diff',
    description:
      'Return a bounded diff stat and patch (including untracked files) for a subtask worktree so the read-only dsh-verifier subagent can inspect it.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'taskId'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        statOnly: { type: 'boolean' },
        files: { type: 'array', items: { type: 'string' } },
        maxBytes: { type: 'integer', minimum: 1000, maximum: 100000 },
      },
    },
  },
  {
    name: 'dsh_revise',
    description:
      'Send concise, actionable revision feedback to a subtask using the same persisted session (session/resume in sdk mode, or --session-id in headless mode).',
    inputSchema: {
      type: 'object',
      required: ['runId', 'taskId', 'feedback'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        feedback: { type: 'string' },
        extraFiles: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'dsh_merge',
    description:
      'Merge a subtask branch into integrationBranch (never directly into main/master) only after BOTH the Layer 1 deterministic gate and Layer 2 independent review approval, then remove its temporary worktree.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'taskId'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        squash: { type: 'boolean' },
        commitMessage: { type: 'string' },
      },
    },
  },
  {
    name: 'dsh_abort',
    description: 'Terminate running DSH worker processes and optionally remove temporary worktrees.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        taskId: { type: 'string' },
        cleanupWorktree: { type: 'boolean' },
      },
    },
  },
];

const orchestrator = new Orchestrator();

async function dispatchTool(name, args = {}) {
  switch (name) {
    case 'dsh_doctor':
      return runDoctor(args);
    case 'dsh_init_run':
      return orchestrator.initRun(args);
    case 'dsh_dispatch':
      return orchestrator.dispatch(args);
    case 'dsh_status':
      return orchestrator.status(args);
    case 'dsh_gate_check':
      return orchestrator.gateCheck(args);
    case 'dsh_gate_batch':
      return orchestrator.gateBatch(args);
    case 'dsh_record_review':
      return orchestrator.recordReview(args);
    case 'dsh_get_diff':
      return orchestrator.getDiff(args);
    case 'dsh_revise':
      return orchestrator.revise(args);
    case 'dsh_merge':
      return orchestrator.merge(args);
    case 'dsh_abort':
      return orchestrator.abort(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(raw) {
  if (!raw.trim()) return;
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }

  // Notifications have no id and expect no response.
  if (req.id === undefined || req.id === null) {
    return;
  }

  try {
    switch (req.method) {
      case 'initialize':
        sendResult(req.id, {
          protocolVersion: req.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      case 'ping':
        sendResult(req.id, {});
        break;
      case 'tools/list':
        sendResult(req.id, { tools: TOOLS });
        break;
      case 'tools/call': {
        const { name, arguments: args } = req.params || {};
        try {
          const data = await dispatchTool(name, args || {});
          sendResult(req.id, {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          });
        } catch (err) {
          sendResult(req.id, {
            isError: true,
            content: [{ type: 'text', text: err?.message || String(err) }],
          });
        }
        break;
      }
      default:
        sendError(req.id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    sendError(req.id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  handleMessage(line).catch((err) => {
    process.stderr.write(`[dsh-orchestrator] unhandled error: ${err?.stack || err}\n`);
  });
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
