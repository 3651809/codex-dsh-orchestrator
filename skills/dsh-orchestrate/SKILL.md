---
name: dsh-orchestrate
description: >-
  Plan a fine-grained task DAG in Antigravity (/dsh-orchestrate) or Codex
  ($dsh-orchestrator:dsh-orchestrate), preflight with
  dsh_doctor, delegate ALL implementation and fixes to DeepSeek Harness
  (default dsh --profile sdk reusing Desktop App credentials, or headless mode)
  in separate Git worktrees with dynamic high concurrency and least-privilege
  settings, run parallel deterministic gates (dsh_gate_batch) and independent
  read-only verifier reviews, record actual reviews before merging, revise via
  persisted sessions, and merge approved branches into an integration branch.
  Use when the user invokes /dsh-orchestrate (Antigravity) or
  $dsh-orchestrator:dsh-orchestrate (Codex), or asks to
  delegate coding subtasks to DeepSeek Harness under host supervision.
---

# DeepSeek Harness Orchestration Runbook

Shared runbook for Antigravity `/dsh-orchestrate` and Codex `$dsh-orchestrator:dsh-orchestrate`. Plugin memory applies to every call.

The host is **architect/manager only**: planning, task contracts, gate review, arbitration, and final integration/report. Never allow the host to implement or fix code. **Delegate ALL implementation and fixes to DeepSeek** (`dsh`). Host 只负责规划、契约、门禁复核、仲裁与最终集成/汇报；不得直接实现或修复；实现与修复全部委派给 DeepSeek。

> Tool names below are exposed by the bundled `dsh-orchestrator` MCP server (namespaced as `dsh-orchestrator_*` when installed as a plugin).

## Workflow

Keep the workflow concise; use status/gate summaries and scoped diffs instead of raw logs.

### 0. Preflight
- Run `dsh_doctor` before initializing or dispatching to verify the runner/profile and environment.

### 1. Explore & Plan the DAG (Host)
- Inspect the repository structure, existing tests, and target interfaces first.
- Break the request into a **fine-grained, acyclic DAG** of cohesive subtasks following [references/task-decomposition.md](./references/task-decomposition.md).
- Each task MUST declare explicit interfaces and:
  - `id` (lowercase slug, e.g. `task-01-schema`)
  - `dependsOn` (array of prerequisite task IDs)
  - `goal` (single clear outcome)
  - `allowedPaths` (strict minimal globs; disjoint across parallel tasks)
  - `forbiddenPaths` (always protect `.github/**`, `.env*`, lockfiles unless needed)
  - `verifyCommands` (exact targeted checks to run in the worktree)
  - `acceptanceCriteria` (concrete, checkable bullets)
- Briefly show the task breakdown table to the user before dispatching if the plan is large or touches high-risk areas; for straightforward requests, proceed directly.

### 2. Initialize the Run
Call `dsh_init_run`:
- Use a dedicated `integrationBranch` (e.g. `dsh/feat-<slug>`), **never** `main` or `master`.
- Default `sandboxMode` to `"worktree"` (or `"docker"` if the user requested strict host-read isolation; Docker requires headless mode). Note that `dsh`'s `workspace-write` fences writes only, not reads.
- Default runner is SDK (`dsh --profile sdk`): it auto-rejects every `approval/request`; `permissionMode` and `approvalPolicy` are not enforced in SDK mode. In headless mode, keep `permissionMode: "workspace-write"` and `approvalPolicy: "never"` (least privilege).
- **Omit `maxConcurrency`**: dispatch defaults to fine-grained, high concurrency that grows dynamically with the runnable frontier (no fixed 2/8/10). 省略 `maxConcurrency`，并发随可运行前沿动态增长。

### 3. Dispatch Ready Subtasks
- Call `dsh_dispatch` with all currently `READY` task IDs; dynamic concurrency scales with independent, disjoint-scope tasks.
- Each task runs in its own isolated Git worktree with sanitized environment variables (no unrelated host tokens).
- Poll or wait with `dsh_status` (`waitSeconds` supported) until tasks reach `AWAITING_GATE`, `FAILED`, or `ESCALATED`.
- Refill `READY` tasks promptly whenever a dependency is merged. 依赖合并后立即补发 `READY` 任务。
- For `FAILED` tasks, diagnose provider concurrency/rate-limit errors. When throttled, retry via `dsh_revise` with backoff and narrower dispatch batches, without reducing the global default concurrency. 对 `FAILED` 诊断提供方并发/限流错误；限流时通过 `dsh_revise` 加退避、缩小单次批次重试，不降低全局默认并发。

### 4. Layer 1: Deterministic Gate (`dsh_gate_batch` / `dsh_gate_check`)
For tasks in `AWAITING_GATE`:
1. Prefer `dsh_gate_batch({ runId, taskIds })`: it runs deterministic checks in parallel and returns a `results` array (one entry per task). Use `dsh_gate_check` for a single task.
2. This validates:
   - Changed/untracked files stay inside `allowedPaths` and outside `forbiddenPaths`.
   - No symlinks escaping the worktree root.
   - All `verifyCommands` exit `0`; these run host-side in the task worktree even in Docker mode.
3. If the gate **fails**:
   - Do **not** invoke verifiers yet.
   - If `retryCount < maxRetries`, call `dsh_revise` with the concise failure list (it reuses the exact `sessionId`; headless mode repeats policy flags).
   - Otherwise escalate: re-plan, reassign to DeepSeek with a revised contract, or report the blocker.

### 5. Layer 2: Independent Read-Only Verification
When Layer 1 passes:
1. Call `dsh_get_diff` (`statOnly: false`, scoped if large).
2. Run **parallel independent read-only host verifiers**:
   - Antigravity: `dsh-verifier` subagents.
   - Codex: read-only subagents where authorized.
   - Run one `contract` review and one `integration` review per task; each verifier receives the task contract (`goal`, `acceptanceCriteria`, `allowedPaths`), sibling task contracts for consumed/provided interfaces, the gate result, and the complete patch. Reviewers must inspect the complete patch and sibling contracts; if the diff is truncated, use scoped diffs and escalate if the complete patch cannot be inspected. 每个任务分别做一次契约评审和一次集成评审。
3. Follow [references/review-checklist.md](./references/review-checklist.md) to act on the verdicts:
   - Record **every actual review pair, including disagreements**, by calling `dsh_record_review({ runId, taskId, attempt, gateId, reviews: [{ reviewer, focus: "contract" | "integration", verdict: "APPROVE" | "REVISE" | "ESCALATE", summary }] })` with the verifiers' actual verdicts. Never invent verdicts.
   - **`APPROVE`**: merge with `dsh_merge` **only when `dsh_record_review` returns APPROVED**, clean up the worktree, and immediately dispatch newly `READY` tasks.
   - **`REVISE`**: if `retryCount < maxRetries`, send the verifier's exact actionable instructions via `dsh_revise`.
   - **`ESCALATE`** or no verifier review available: stop retrying and re-plan, reassign to DeepSeek with a revised contract, or report the blocker to the user. 无可用评审时升级处理，禁止编造结论。

### 6. Final Integration & Delivery
- Once all tasks are `MERGED`, run the repository's full test/build command on `integrationBranch` in the host.
- Report a concise summary table (task ID, status, retries, merged commit, risks/follow-ups).
- Leave pushing or merging `integrationBranch` into `main` to the user unless they explicitly asked you to do so.

## Recovery & Cleanup
- On cancellation or stuck tasks, call `dsh_abort` to kill active worker processes and clean up temporary worktrees.
