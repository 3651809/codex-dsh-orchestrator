# DeepSeek Harness Orchestrator for Codex（`codex-dsh-orchestrator`）

Codex 专用发行版，版本 **0.2.0**。宿主侧管理器默认只做架构规划、DAG 拆分、验收与合并，所有任务执行与返修都交给 DeepSeek Harness（`dsh`）。

完整流程是宿主管理器规划 DAG，`dsh` 在隔离工作树中执行与返修，宿主批量运行确定性验收，再由独立只读验收器并行评审，全部通过后安全合入集成分支。

本项目源自共享核心 [antigravity-dsh-orchestrator](https://github.com/3651809/antigravity-dsh-orchestrator)，本仓库仅维护 Codex 宿主发行。

## 前置依赖

- **Node.js >= 22**，用于构建、运行测试和本地工具。
- **Git**，需要支持 `git worktree`。
- **Codex CLI**，确保 `codex` 在系统 PATH 中可用。
- **DeepSeek Harness 桌面软件或 CLI**，确保 `dsh` 在系统 PATH 中可用。
- 需要容器隔离时安装 **Docker**。

插件安装在 Codex 宿主侧，`dsh` 侧无需额外安装插件。

## 安装与构建

```bash
git clone https://github.com/3651809/codex-dsh-orchestrator.git
cd codex-dsh-orchestrator
```

推荐构建到用户级目录，获得持久本地安装。

```bash
node scripts/build-codex.mjs --user
codex plugin marketplace add ~/.codex/dsh-marketplace
codex plugin add dsh-orchestrator@dsh-local
```

Windows PowerShell 需要解析后的绝对路径。

```powershell
node scripts/build-codex.mjs --user
codex plugin marketplace add (Resolve-Path "$HOME/.codex/dsh-marketplace").Path
codex plugin add dsh-orchestrator@dsh-local
```

也可以直接在仓库内构建。

```bash
npm run build:codex
codex plugin marketplace add ./dist/codex
codex plugin add dsh-orchestrator@dsh-local
```

Windows PowerShell 中，仓库内构建后应使用 `codex plugin marketplace add (Resolve-Path ./dist/codex).Path`。

`npm run build:codex` 会把本地 marketplace 写到 `dist/codex`，其中的 server 路径是本机绝对路径。安装后请保留该目录，移动目录后需要重新构建并重新安装。改用上面的 `--user` 方式可获得更稳定的本地路径。若设置了 `CODEX_HOME`，`--user` 构建会写入 `$CODEX_HOME/dsh-marketplace`。

## 调用

安装后新建 Codex 线程，使用命名空间技能名 `$dsh-orchestrator:dsh-orchestrate` 启动编排。

```text
$dsh-orchestrator:dsh-orchestrate 拆分并实现该需求，每步验收通过后再合入集成分支。
```

Codex 侧数据目录默认是 `~/.codex/dsh-orchestrator`。如果设置了 `PLUGIN_DATA`，则使用该目录。

## SDK 模式与登录

默认通过 `dsh --profile sdk` 的 JSON-RPC stdio 复用本机 DeepSeek Harness 桌面端已经登录的凭据（`~/.dsh` / `%USERPROFILE%\.dsh`），通常不需要再单独配置 `DEEPSEEK_API_KEY`。

SDK 模式沿用 DSH 默认配置与默认模型设置。可选覆盖环境变量包括 `DSH_PROVIDER`、`DSH_MODEL`、`DSH_REASONING_EFFORT`、`DSH_MAX_TOKENS` 和 `DEEPSEEK_API_KEY`。如果 `settings.yaml` 未指定默认模型，则使用 `deepseek-official` / `deepseek-v4-flash`。

SDK 模式会自动拒绝来自 `dsh` 的审批请求，并沿用 DSH 默认权限配置，不直接强制 `permissionMode`。如果需要固定 headless 参数或 Docker 隔离，请设置 `DSH_RUNNER_MODE=headless`。Docker 隔离只有在 `DSH_RUNNER_MODE=headless` 下生效。

常见问题可按以下顺序排查。

1. 调用 `dsh_doctor` 或运行 `npm run doctor` 查看环境检查结果。
2. 打开 DeepSeek Harness 桌面端确认已登录且能正常对话。
3. 确认 `dsh` 已注册到系统 PATH，并可在终端中直接运行。
4. 检查 `~/.dsh/settings.yaml` 中的默认模型与凭据配置。
5. 需要排查 SDK 通信时先改用 headless 模式对比，确认问题来自登录、模型路由还是运行模式。

## 11 个工具

| 工具 | 作用 |
| --- | --- |
| `dsh_doctor` | 检查本地环境与依赖，不输出密钥值。 |
| `dsh_init_run` | 创建 Run 与独立 `integrationBranch`，默认拒绝直接合入 `main`、`master`、`prod` 或 `production`。 |
| `dsh_dispatch` | 为就绪任务创建隔离工作树并交给 `dsh` 执行，也用于在依赖解锁后补充派发。 |
| `dsh_status` | 查看 Run、DAG 节点与任务状态。 |
| `dsh_gate_check` | 单任务确定性验收，检查路径白名单、禁止路径、符号链接逃逸和验证命令，并生成工作树指纹。 |
| `dsh_gate_batch` | 批量验收，调用形式为 `dsh_gate_batch({runId, taskIds?}) -> results`。省略 `taskIds` 时覆盖该 Run 中可验收任务。 |
| `dsh_get_diff` | 获取任务工作树变更供验收。 |
| `dsh_revise` | 通过 `dsh` 对未通过任务返修，并在可用时复用原会话。 |
| `dsh_record_review` | 记录宿主只读评审，调用形式为 `dsh_record_review({runId, taskId, attempt, gateId, reviews: [{reviewer, focus: 'contract' \| 'integration', verdict: 'APPROVE' \| 'REVISE' \| 'ESCALATE', summary}]})`。 |
| `dsh_merge` | 在验收全部通过后合入集成分支并清理工作树，验收指纹过期时拒绝合并。 |
| `dsh_abort` | 中止 Run 并清理相关工作树。 |

## 并发调度

- 自动并发峰值等于 DAG 层宽，会随就绪与运行中的任务数增长，没有固定上限。
- 可选显式限制并发，使用调用参数 `maxConcurrency` 或环境变量 `DSH_MAX_CONCURRENCY`。
- 依赖解锁后由 `dsh_dispatch` 在任务就绪时补充派发，让流水线持续填充。

## 验收与合并

1. 使用 `dsh_gate_batch` 批量运行确定性验收，返回逐任务 `results`。遇到限流时采用退避重试，并减小 `taskIds` 批次后再调用，必要时降低 `maxConcurrency`。
2. 验收通过后，每个任务并行启动相互独立的宿主只读验收器，至少由两名不同评审者评审，覆盖 `contract` 与 `integration` 两类 focus，并通过 `dsh_record_review` 记录结果。
3. 所有评审都为 `APPROVE` 后才能合并。出现 `REVISE` 时交回 `dsh` 返修，出现 `ESCALATE` 时交由宿主处理。
4. 合并前校验验收工作树指纹，防止过期验收结果合入。
5. 宿主记录的评审声明只表示宿主侧完成了该评审，不是身份证明。

## 安全边界

- 非容器模式下，宿主仓库与 `.git` 对当前 OS 用户仍可访问，不能依赖工作树隔离隐藏宿主 `.git`。
- 启动 `dsh` 前会剥离无关宿主机密钥，例如 `GITHUB_TOKEN`、`AWS_*`、`GOOGLE_*` 和 `SSH_AUTH_SOCK`。
- `workspace-write` 只限制写入，不限制读取宿主机文件。敏感仓库或不可信任务请使用 `DSH_RUNNER_MODE=headless` 加 `DSH_SANDBOX_MODE=docker` 启用容器隔离。
- Docker 模式只挂载当前任务工作树，不挂载宿主 `.git` 目录，从而真正隐藏宿主仓库其他文件。宿主侧 `verifyCommands` 仍在宿主上运行，不受 Docker 隔离保护。

更多细节见 [SECURITY.md](./SECURITY.md)。

## 本地测试

```bash
npm test
npm run doctor
```

测试覆盖 DAG 拓扑与环检测、环境变量清洗、越界与符号链接门禁、批量验收与指纹校验、评审记录、完整编排闭环、主分支保护、Codex marketplace 构建以及 MCP stdio 协议往返。
