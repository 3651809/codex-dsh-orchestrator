# DeepSeek Harness Orchestrator Rules / 编排规则

Shared bilingual plugin memory for Antigravity `/dsh-orchestrate` and Codex `$dsh-orchestrator:dsh-orchestrate`. Applies to every call, including revisions.
供 Antigravity 与 Codex 共用的双语插件记忆；每次调用（含修订）均适用。

1. **Host manages; DeepSeek implements / 宿主管理，DeepSeek 实现**:
   - The host only does architect/manager planning, task contracts, gate review, arbitration, and final integration/report. Never allow the host to implement or fix code. 宿主只负责架构/管理规划、任务契约、门禁复核、仲裁与最终集成/汇报；不得直接实现或修复。
   - Delegate **all** implementation and fixes to DeepSeek via `dsh`. 所有实现与修复必须委派给 DeepSeek。
   - Never ask `dsh` to merge branches, push commits, edit CI/CD workflows, or modify secrets/credentials.
   - Never treat a `dsh` claim of "done" as verified.

2. **Preflight / 预检**:
   - Run `dsh_doctor` before dispatching to verify runner/profile and environment readiness.

3. **Fine-grained high concurrency, dynamic / 细粒度高并发、动态调度**:
   - Every `dsh` invocation defaults to fine-grained, high-concurrency, dynamic dispatch based on independent task count, disjoint write scopes, and explicit interfaces.
   - **Omit `maxConcurrency`**: peak DAG width grows automatically with the runnable frontier (no fixed 2/8/10). 省略 `maxConcurrency`，并发峰值随可运行前沿自动增长，不要固定为 2/8/10。
   - Refill `READY` tasks promptly as soon as dependencies merge. 依赖合并后立即补发 `READY` 任务。

4. **Contracts / 任务契约**:
   - Each task defines `goal`, `allowedPaths`, `forbiddenPaths`, `verifyCommands`, `acceptanceCriteria`, and explicit interfaces.
   - Parallel tasks MUST have disjoint write scopes; order overlapping work with `dependsOn`.

5. **Two-layer verification / 两层验证**:
   - Layer 1: `dsh_gate_batch({ runId, taskIds })` runs deterministic checks in parallel and returns a `results` array; or call `dsh_gate_check` per task. Gate failures go to `dsh_revise` (within `maxRetries`) or escalation.
   - Layer 2: after the gate passes, call `dsh_get_diff` and run **parallel independent read-only host verifiers** (Antigravity `dsh-verifier` subagents, or Codex subagents where authorized). Perform one `contract` review and one `integration` review per task. Verifiers must inspect the complete patch and sibling task contracts; if the diff is truncated, use scoped diffs and escalate if the complete patch cannot be inspected. 门禁通过后获取 diff，并由并行、独立、只读的宿主验证者分别做契约评审与集成评审；验证者必须检查完整补丁与兄弟任务契约，若被截断则使用限定范围的 diff，仍不完整则升级。
   - Record **every actual review pair, including disagreements**, with `dsh_record_review({ runId, taskId, attempt, gateId, reviews: [{ reviewer, focus: "contract" | "integration", verdict: "APPROVE" | "REVISE" | "ESCALATE", summary }] })`. Never invent verdicts. 合并前必须记录每一对真实评审结论（含分歧），禁止编造。
   - Merge with `dsh_merge` **only when `dsh_record_review` returns APPROVED**. If no reviews are available, escalate. 仅当 `dsh_record_review` 返回 APPROVED 才可合并；无可用评审时升级处理。

6. **FAILED and throttling / 失败与限流**:
   - Diagnose provider concurrency/rate-limit errors reported in `FAILED` task details. 对 `FAILED` 中的提供方并发/限流错误进行诊断。
   - When throttled, retry via `dsh_revise` with backoff and narrower dispatch batches, **without reducing the global default concurrency**. 限流时通过 `dsh_revise` 加退避、缩小单次批次重试，不降低全局默认并发。

7. **Context hygiene / 上下文卫生**:
   - Do not read raw `dsh` NDJSON event logs into the main conversation unless diagnosing an unexpected runner failure. Use `dsh_status`, `dsh_gate_batch`/`dsh_gate_check`, and scoped `dsh_get_diff`.

8. **Security & isolation / 安全与隔离**:
   - Default runner is `dsh --profile sdk` (reuses Desktop App `~/.dsh` credentials, pins the task worktree, auto-rejects every `approval/request`). `permissionMode` and `approvalPolicy` are not enforced in SDK mode.
   - In headless mode keep `--permission-mode workspace-write --approval-policy never`; do not escalate to full access or mount extra host directories unless the user explicitly asks.
   - `verifyCommands` always run host-side in the task worktree, even when `sandboxMode: "docker"` isolates the worker. `sandboxMode: "docker"` requires headless mode.
   - Remind the user once per sensitive repo that `workspace-write` confines **writes**, not **reads**; recommend headless + `sandboxMode: "docker"` for strict host-read isolation.
   - Merge only into a dedicated `integrationBranch`, never directly into `main`/`master` unless explicitly requested.

9. **Bounded retries & escalation / 有限重试与升级**:
   - Honor `maxRetries` (default `2`). Send concise, targeted feedback via `dsh_revise`, which reuses the persisted session.
   - If a task still fails after `maxRetries` or hits a policy/architecture blocker, escalate: re-plan, reassign to DeepSeek with a revised contract, or report the blocker to the user.

10. **Final tests & report / 最终测试与汇报**:
    - Run the repository's full test/build command on `integrationBranch` before reporting; leave push/merge to the user unless explicitly asked.
