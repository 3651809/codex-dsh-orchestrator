# Review & Escalation Checklist

When acting on Layer 1 (`dsh_gate_batch` / `dsh_gate_check`) and Layer 2 (independent read-only verifier) outcomes:

- Run one `contract` review and one `integration` review per task; verifiers are independent and read-only.
- Record **every actual review pair, including disagreements**, via `dsh_record_review` before `dsh_merge`. Never invent verdicts. Merge only when `dsh_record_review` returns APPROVED.
- If no reviews are available, escalate: re-plan, reassign to DeepSeek with a revised contract, or report the blocker to the user.

## Choose `APPROVE` when
- All `allowedPaths` / `forbiddenPaths` / symlink checks passed and every `verifyCommand` exited `0`.
- The contract review confirms every `acceptanceCriteria` and explicit interface is satisfied.
- The integration review confirms the diff is minimal, clean, follows repository conventions, and introduces no dead code, stray debug prints, hardcoded secrets, or unrelated refactors.

## Choose `REVISE` (via `dsh_revise`) when
- A concrete bug, missing edge case, failing test, or missing requirement can be stated in 2–6 precise bullet points.
- `retryCount < maxRetries`.
- Include the exact file path and line/symbol to fix so `dsh` spends minimal tokens resuming the existing `sessionId`.

## Choose `ESCALATE` when
- `retryCount >= maxRetries` and the task still fails.
- The failure reveals a flaw in the task contract or cross-module architecture; re-plan or reassign to DeepSeek with a revised contract.
- `dsh` hit repeated policy denials (`AUTO_REVIEW_DENIED` / permission error) that require human judgment or a different sandbox boundary.
- A merge conflict occurs in `dsh_merge`.
- No verifier reviews are available (never bypass with invented verdicts).
