# 安全策略

## 安全模型与已知边界

`dsh-orchestrator` 共享核心版本 **0.2.0**，采用最小权限默认配置。

- **角色边界**。宿主 manager 默认只负责规划、调度、验收与合并，所有代码执行与返修均由 `dsh` 在隔离 worktree 中完成。
- **SDK 默认模式**。默认通过 `dsh --profile sdk` 的 JSON-RPC stdio 复用桌面端登录凭据，并沿用 DSH 默认配置与默认模型。SDK 模式会自动拒绝审批请求，且不直接强制 `permissionMode`，因此不能把 SDK 模式当作强写入边界。
- **Headless 模式**。设置 `DSH_RUNNER_MODE=headless` 时使用 `dsh --profile headless --json --permission-mode workspace-write --approval-policy never`。需要 Docker 隔离时必须使用 headless 模式。
- **环境变量清洗**。启动 `dsh` 前剥离无关宿主机密钥，例如 `GITHUB_TOKEN`、`AWS_*`、`GOOGLE_*` 和 `SSH_AUTH_SOCK`，并过滤空字符串密钥。
- **路径与 Symlink 门禁**。Gate 校验 `allowedPaths` 和 `forbiddenPaths`，拒绝指向 worktree 外的软链接，并在发现安全越界时短路跳过验证命令。
- **受保护分支**。默认拒绝直接合入 `main`、`master`、`prod` 和 `production`。
- **批量 Gate 与指纹**。`dsh_gate_batch({runId, taskIds?}) -> results` 批量产出验收结果并记录工作树指纹。合并前校验指纹，防止过期 Gate 结果合入。遇到限流时应退避重试并减小批次。
- **独立只读评审**。每个任务并行运行相互独立的宿主只读 Verifier，至少由两名不同 reviewer 评审，覆盖 `contract` 与 `integration` 两类 focus，且所有评审均为 `APPROVE` 后才能合并。
- **Attestation 边界**。宿主通过 `dsh_record_review` 记录的 attestation 仅说明宿主完成了该次评审，不是身份证明，也不是独立的密码学证明，不能替代身份与权限校验。

### 宿主 `.git` 与容器隔离

非容器模式下，`dsh` 以当前 OS 用户身份运行，宿主仓库与 `.git` 仍可被访问。不向 worker 传 `--add-dir` 挂载宿主 `.git` 只是减少暴露，不等于隐藏。不要在非容器模式下假设宿主 `.git` 不可访问。

只有 Docker 容器模式会真正把任务 worktree 单独挂载到 `/workspace`，不挂载宿主 `.git` 目录，并启用 `--read-only`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--pids-limit 256` 与非 root UID/GID。

启用 Docker 时必须同时设置以下环境变量。

```bash
DSH_RUNNER_MODE=headless
DSH_SANDBOX_MODE=docker
DSH_DOCKER_IMAGE=<pinned-dsh-image>
DSH_DOCKER_NETWORK=<restricted-network>
```

宿主侧 `verifyCommands` 仍在宿主上执行，即使 `dsh` 运行在 Docker 中也不会被容器隔离。请只使用可信的验证命令，并在 Gate 中审查任务提交的命令内容。

### 关于 `dsh` 读取权限

DeepSeek Harness（`dsh`）仍处于开发者预览阶段，未经独立安全审计。`workspace-write` 模式只限制写入到 worktree，不限制读取当前 OS 用户可访问的其他宿主机文件。处理敏感仓库或不可信任务时，应使用 `DSH_RUNNER_MODE=headless` 加 Docker 容器隔离。

## 报告漏洞

请勿在公开 issue 中披露安全漏洞或泄露凭据。请通过仓库维护者的私下渠道提交复现步骤与受影响版本。
