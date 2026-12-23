# Task Decomposition Guidelines

Design each subtask so `dsh` can finish it reliably in one isolated worktree without cross-task guesswork:

1. **Fine-grained scope**: Split work into small, independent tasks (typically 1–5 files) so many can run in parallel; group tightly coupled implementation + unit test files together. Avoid giant repo-wide tasks.
2. **Disjoint `allowedPaths` for parallel tasks**: Two tasks running concurrently MUST NOT overlap on the same file; if they do, express the order via `dependsOn`. Fine-grained high concurrency is the default; do not cap parallelism with `maxConcurrency`.
3. **Explicit interfaces**: Declare the exact public symbols/signatures, shared types, or file formats each task owns and consumes so parallel subtasks compose without guessing.
4. **Explicit `forbiddenPaths`**: Default to blocking:
   - `.github/**`
   - `.env`, `.env.*`
   - `**/*.pem`, `**/*.key`
   - Lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`) unless the task explicitly adds/removes a dependency.
5. **Fast, deterministic `verifyCommands`**: Prefer targeted unit tests + typecheck + lint for the modified area; leave full-suite integration tests to the host at Stage 6. Gates may run in parallel via `dsh_gate_batch`.
6. **Testable `acceptanceCriteria`**: Write observable behaviors ("returns 401 when token is revoked"), not vague goals ("improve security"). Every task gets one `contract` and one `integration` review before merge.
7. **Least-privilege defaults**: Never request `--add-dir` for the shared `.git` directory or switch to full access for routine coding subtasks.
