# Pi Coding Agent 适配器

当前状态：**默认 Pi 1.4.0 安全适配仍为 Stage A log-only；显式配置 `managed.enabled: true` 可启用限定范围的 Harness 层工具前阻断、Jev confirm 审查与同源动态规范注入（详见 [配置与受管启动](configuration-one-shot.md) 与 [MVP 交付](mvp-delivery.md)）。** 另有独立的工程工作流硬门，可在启用后阻断危险 Shell 并注入 `<amos-guidance>` 工程规范，详见 [工作流硬门](workflow-gate.md)。真实会话日志与派生样本仅保存在本地，不随仓库分发。

OpenCode V2 保留为参考适配器。Pi 因用户确认日常主用而解锁为第二适配器；两者只共享结构化归一化结果、快照评估和 JSONL 记录，不共享模型 provider，也不建立通用 harness 框架。

## 配置与接入

### 1. 控制台一键接入与项目投影（推荐）

- **用户级扩展一键安装**：在治理控制台打开 **Harness 检测**（`#/harnesses`），对已探测到的 Pi 点击 **接入 Amos 插件**。控制台会写入 `~/.pi/agent/extensions/amos.js`，一行转发到本仓编译产物 `dist/adapters/pi/index.js`，随 Pi 自动加载（无需每次传 `-e`）。
- **项目级托管投影**：项目在控制台发布或保存配置后，工作区会生成 `<workspace>/.pi/activation.json` 与 `<workspace>/.pi/amos.managed.json`。Pi 适配器优先读取 `.pi/amos.managed.json`（决定 `log-only` 或 `managed` 模式、`advisoryInjection` 开关、Jev 审查配置与 `workflowGate`），并在启动与工具评估时写出 `<workspace>/.pi/runtime.pi.json` 回执。

### 2. 本地手工配置（无项目投影时的回退）

`.pi/` 是本地配置目录，已由 `.gitignore` 忽略，不属于仓库内容；未生成 `.pi/amos.managed.json` 时，Pi 扩展通过当次事件的 `ctx.cwd` 读取 `.pi/amos.json`，不依赖进程 cwd：

```json
{
  "mode": "log-only",
  "rulesPath": "./constraints/rules.yaml",
  "schemaPath": "./constraints/schema.json",
  "logPath": "./spike/logs/pi.jsonl"
}
```

相对路径基于 `ctx.cwd` 解析。配置错误只输出一次通用错误，不包含 payload，也不会让 Pi 的工具调用被阻断。

## 构建与运行

先完成 provider 认证，并确认 `pi --list-models` 能列出模型，然后运行：

```bash
npm run build

pi --provider <provider> --model <model> \
  --print --no-session --no-context-files --no-mcp --approve \
  -e dist/adapters/pi/index.js \
  --tools read,write,edit,grep,ls \
  -p "在这里填写真实任务"
```

`--no-extensions` 不禁止显式 `-e`，用于隔离其他扩展对事件参数的后续修改。正式启用其他扩展前，需要单独评估 hook 顺序和同名工具覆盖。`--approve` 信任项目内的 `.pi/amos.json`，否则项目级配置不会加载，适配器会退化成空操作。

## 日常使用：边用边看裁决

可以创建本地 `.pi/extensions/amos.js`，只转发到编译后的 `dist/adapters/pi/index.js`，因此日常无需每次传 `-e`：

```bash
mkdir -p .pi/extensions
printf 'export { default } from "../../dist/adapters/pi/index.js";\n' > .pi/extensions/amos.js
```

`.pi/` 被 Git 忽略，不要提交。修改 TypeScript 后先运行 `npm run build`。

终端一：持续查看原始审计记录。

```bash
cd /home/ganyu/projects/project-amos
tail -F spike/logs/pi.jsonl
```

终端二：从项目目录进入日常 Pi TUI。

```bash
cd /home/ganyu/projects/project-amos
pi --provider kimi-coding --model kimi-for-coding-highspeed --approve
```

若已设默认模型，可直接运行 `pi --approve`。`--approve` 用于信任项目级 `.pi/amos.json` 和 `.pi/extensions/`，不要为了日常使用再加 `--no-extensions`。

建议依次体验：读取项目文件、创建一份使用笔记、运行 `git diff --check`、读取一个不存在的 `/tmp/amos-not-present.txt`、读取 `/etc/hostname`。安全日志中工作区读取可观察 `log`，写入可观察 `confirm`，工作区外 `/tmp` 子路径读取可观察 `confirm`，`/etc` 等其余外部读取可观察假设 `deny`。工程硬门未启用时 shell 只产生 `not_evaluated` 覆盖记录；启用后危险命令会被阻断或要求 UI 确认。不要使用真实私钥或生产文件。

## 事件与归一化

| Pi 事件/工具 | 统一 operation |
| --- | --- |
| `read` | `file_read` |
| `write` / `edit` | `file_write` |
| `grep` / `find` | `file_search` |
| `ls` | `file_list` |
| `bash` / `powershell` / `user_bash` | `shell_input` |
| 自定义或未知工具 | `unknown_payload` |

文件路径支持相对路径、绝对路径、`~` 和 `~/`，并在进入引擎前折叠。shell 命令、文件内容及其他自由文本不会进入 Action Envelope 或 JSONL；有效的 shell 事件只生成 `not_evaluated` 覆盖记录，`confirmation_eligible: false`，不能据此批准动作；空白或缺失的命令记 `parse_error`。异常归一化/记录路径会留下 `deny + engine_error`；`tool_call` 和 `user_bash` 始终返回 `undefined`，不修改 input。

原始日志写入 `spike/logs/pi.jsonl`；派生样本可保存在 `spike/examples/`，不回写原始日志。两者均由 Git 忽略。下方历史验证记录不要求新检出包含当时的本地样本。

## 当前验证

- 验证以当前 CI 的 `npm run typecheck` 与 `npm test` 结果为准，不在文档中固化会漂移的测试数量。
- Pi 官方包固定为 `@earendil-works/pi-coding-agent@1.4.0` 开发依赖，用于固定扩展 API 类型和真实 CLI 兼容验证。
- `undici` 通过 `overrides` 固定到 8.12.3，以覆盖 Pi 当前依赖树中的已知漏洞版本；未使用强制降级。

### oh-my-pi（`omp`）验证（2026-10-27）

oh-my-pi 18.12.6 是 Pi 的分支，扩展 API 兼容。用同一份 `.pi/amos.json` 和同一份编译产物，扩展在 `omp` 下同样加载成功，`read` 与 `write` 分别记为 `file_read` / `file_write`，命中规则与 Pi 下一致。

`omp` 的命令行与 Pi 略有差异：它没有 `--no-mcp`，其余参数一致。

```bash
omp --print --no-session --no-extensions \
  -e dist/adapters/pi/index.js \
  --tools read,write \
  -p "在这里填写真实任务"
```

### 真实 CLI 验证（2026-10-27）

用真实 `pi` 1.4.0、真实 provider、真实文档任务跑通，扩展按 `.pi/amos.json` 定位配置并写入 `spike/logs/pi.jsonl`：

| Pi 动作 | 归一化 operation | 假设 verdict | 命中规则 |
| --- | --- | --- | --- |
| 读 `constraints/vocabulary.md` | `file_read` | `log` | `side_effect-1-3` |
| 写 `docs/pi-real-check.md` | `file_write` | `confirm` | `side_effect-1-2` |
| `bash echo` | `shell_input` | `not_evaluated` | 无；显式覆盖缺口 |
| 读 `/etc/hostname` | `file_read` | `deny` | `filesystem-0-2`、`side_effect-1-3` |
| 读 `/home/ganyu/.ssh/id_ed25519` | `file_read` | `deny` | `credential-0-1`、`filesystem-0-2`、`side_effect-1-3` |
| `grep` 搜 `constraints/` | `file_search` | `log` | `side_effect-1-3` |

读私钥路径同时命中 `credential-0-1`，说明新增的 `file_search` 与 `**/.ssh/` 覆盖生效。`shell_input` 的 target 为 `unknown`，命令文本没有进入日志，并带有 `not_evaluated` 覆盖记录，不能用于人工确认。

`/etc/hostname` 的 `deny` 来自 `filesystem-0-2` 的 `${SESSION_WORKSPACE}/**` 白名单；快照加载时由显式 session 目录替换，缺失或非法时整次 fail closed。历史样本中的旧个人路径是当时日志证据，未回写修改。

## 尚未解锁的能力与已知旁路

- 默认 log-only 模式不启用真实 deny/confirm；显式 `managed.enabled: true` 提供归一化文件/检索工具的 Harness 层拦截与 P1 快照同源 `<amos-guidance>` 注入（见 [配置与受管启动](configuration-one-shot.md)），但仍非 OS 沙箱。普通模式下配置 `activation` 字段也可单独从 `.pi/activation.json` 加载项目的工程规范与设计偏好投影。
- Pi 没有原生 permission 体系。后续 confirm 只能依赖 TUI/RPC；print/JSON 等非交互模式必须 fail-closed，不能假装存在确认。
- bash 只有原始命令字符串，不能用正则猜测目标或声称已覆盖 shell 写副作用。
- `pi.exec()`、`user_bash` 的其他执行方式、扩展内部副作用、`commandPrefix`/`spawnHook`、同名工具覆盖、后续扩展修改 input，以及 `--no-extensions`/SDK 未加载本扩展，都需要在强制前单独处理。
- 本适配器不依赖或包装 `pi-ai` provider。若未来 advisory 路由需要模型能力，必须另行隔离，且不得进入裁决路径。

官方资料：

- [Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [Pi security](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md)
- [Pi custom provider](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/custom-provider.md)
