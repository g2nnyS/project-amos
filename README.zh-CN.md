<h1 align="center">Project Amos</h1>

<p align="center">
  <strong>Agent Mandate &amp; Oversight System · 智能体授权与监管系统</strong><br>
  告别写到上千行却管不住模型越界的 <code>AGENTS.md</code>，也告别让你坐在屏幕前麻木狂按回车的 80 次 Approve 弹窗。
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p align="center">
  <img src="docs/assets/amos-hero.zh-CN.svg" alt="为什么需要 Project Amos：把人类治理与运行期执行拆开" width="100%">
</p>

> **如果你也被“提示词管不住越界、手动点 Approve 点到麻木”困扰过，欢迎在右上角给 Project Amos 点一颗 ⭐ Star —— 让更多受困于此的开发者看到这个方向。**

---

## 为什么做 Amos？（一眼看懂区别）

| 方案 | 规则怎么拦 | 怎么审批 | 上下文开销 | 跨工具与留痕 |
| --- | --- | --- | --- | --- |
| **千行 `AGENTS.md`** | 靠模型自觉，Debug“上头”时照样越界 | 无前置拦截，出事后才发现 | 每轮全量挤占上下文，冲淡当前任务 | 散落各仓库的手写 Markdown |
| **手动 Approve 弹窗** | 靠人眼逐条核对参数 | 连点几十次后审批疲劳，沦为盲按回车 | 低 | 每次会话临时点击，难追溯 |
| **Codex `Approve for me`** | 沙箱内放行，越界时模型审查 | 模型代审越界请求 | 低 | 仅限 Codex 生态 |
| **Project Amos** | **管理模式下先裁决已接入工具调用**：`deny` 直接拦，审查器无权覆盖 | **满足前置条件的需确认操作由独立配置的审查器对照当前需求逐次审查**，改需求即作废 | **只按当前文件与任务注入相关规范**，不把整套规则硬塞进每轮对话 | 一套本地控制台同时管 **Pi 与 OpenCode**，支持审批发布、回滚与审计 |

---

## Amos 能帮你做什么

Amos 是一个本地运行的 AI Coding Agent 治理与运行期门禁工具，把“人定规则”和“Agent 执行”拆开：

- **集中管规则**：在本地控制台统一维护全局与单仓规则；修改可先模拟测试，再经人类审批发布。
- **执行前拦截与代审**：启用受管模式后，已接入并归一化的工具调用在执行前先过规则——`deny` 直接阻断，符合前置条件的 `confirm` 对照当前需求逐次审查，获准的动作记录执行结果。
- **按需提示不废话**：开发规范只按当前任务与路径片段注入上下文，既省 Token，也不影响硬规则判断。
- **每次决策可追溯**：写入脱敏审计日志并回传客户端运行状态，不支持的工具和黑盒命令会显式记下盲区。

> **当前阶段与安全边界**：目前为 **Harness 层 MVP**。默认客户端处于只记录、不阻断的观察模式（`log-only`）；在项目中显式开启 `managed` 或继承已显式启用的全局管理模式后才启用执行前拦截。该能力运行在客户端插件层（未提供 OS 沙箱、独立 OS 身份隔离或完整拦截，审计不可视为防篡改记录）。真实模型审查联调仍待验收。详见[安全模型](docs/security-model.md)与[运行期状态](docs/go-no-go.md)。

---

## 快速上手

首个预览版（版本号 `0.1.0-preview.1`）推荐从源码启动本地 Web 控制台。目前尚未发布可直接安装的 npm 包。

### 1. 安装控制面板

- Git、**Node.js 26 或更高版本**、npm。以下命令适用于 macOS / Linux 的 POSIX Shell；Harness 探测需要 `sh`。Windows 桌面包已有构建，但完整安装接入流程尚未验证。
- 自行安装并完成 **Pi** 或 **OpenCode** 的模型认证，先确认助手能正常运行。Oh My Pi 可通过项目级方式复用 Pi 适配器，详见[探测指南](docs/harness-discovery-usage.md)。
- 只有可选 Tauri 桌面构建需要 Rust。Codex、Claude Code、DeepSeek Harness 目前仅支持探测安装状态，尚未接入 Amos 治理。

将源码克隆到一个长期保留的本机目录（插件会引用其中的编译产物）：

```bash
git clone https://github.com/g2nnyS/project-amos.git
cd project-amos
# 预览标签发布前可切换至候选分支：
# git switch dev
node --version
npm ci
npm run console
```

在预览标签尚未发布时，执行 `npm ci` 前取消 `git switch dev` 这一行的注释，体验候选版本；预览发布后则检出对应发布标签。启动后保持终端运行。

### 2. 打开控制台并登录

打开服务在终端打印的地址，默认是 `http://127.0.0.1:4310`。不要换成 `localhost`，也不要把服务暴露到公网。

默认状态目录为 `${XDG_STATE_HOME:-$HOME/.local/state}/amos-governance`。在本机打开其中的 `human.token`，复制到控制台的「使用人类令牌」登录表单，或使用它授权设置 12–1024 字符的登录密码。设密后仍可用该令牌恢复登录。Tauri 桌面端自启动服务会自动完成设密授权。另一个 `agent.token` 仅用于 Agent API，不能作为人类登录或审批凭据。令牌不得进入模型提示词、URL、聊天或 Git；Agent 凭据仅用于获准的本地 API 调用。

首次启动会自动创建状态目录与凭据，无需另装数据库。登录后默认进入内置全局规则项目。若端口被占用，可停止原有服务，或使用 `npm run console:serve -- --port 4311` 更换端口。同一状态目录不能同时运行两个服务。自定义数据目录与私有 SSH 隧道见[本地治理控制台](docs/local-governance.md)。

### 3. 接入 Pi 或 OpenCode

在控制台进入「**Harness 检测**」（`#/harnesses`），必要时刷新，找到已安装的客户端并点击「接入 Amos 插件」。确认界面列出的写入内容和位置：

| 客户端 | 会修改的配置 |
| --- | --- |
| Pi | 用户级扩展 `~/.pi/agent/extensions/amos.js`，指向已编译的 Amos 适配器 |
| OpenCode | 在 `$XDG_CONFIG_HOME/opencode/opencode.jsonc`（默认 `~/.config/opencode/opencode.jsonc`）中追加 Amos 插件项 |

这一步是用户级安装，对所有项目有效。已有配置先做好备份。Amos 保留其他插件项。接入预览区分 `fresh`（未安装）、`installed`（已安装）、`outdated`（需更新）和 `conflict`（冲突）：确认后可原地更新过时的 Amos 插件项，但不会覆盖无关的冲突内容。接入后重启助手，并保留源码构建目录。如果探测不到客户端，确认其命令在控制台服务进程的 `PATH` 内，且 `sh` 可用。

「已接入」仅表示检测到插件文件，不代表规则正在拦截。全新安装默认是 `log-only`（仅记录）。初次体验只用单独的测试项目，不要开启全局管理模式。

### 4. 创建测试项目并发布第一份规则

请在独立、可丢弃的目录体验，避免使用生产项目或真实凭据。另开终端：

```bash
demo="$(mktemp -d)"
printf 'Amos preview sandbox\n' > "$demo/README.md"
printf 'Synthetic fixture; not a real secret\n' > "$demo/preview.key"
cd "$demo"
pwd -P
```

1. 在控制台点击「新建项目」，命名并填写 `pwd -P` 打印的已存在绝对路径。
2. 进入「编辑草稿」（`#/editor`）。新安装且尚未发布全局基线时，选择「内置示例」。先阅读其中的规则，不要将示例当作完整安全防护。已有全局基线的用户可从「当前规则」开始，仅添加该工作区所需的补充规则，不要重复定义继承的规则 ID。
3. 点击「检查草稿」，再进入「模拟草稿」。使用内置示例且已选用对应规则时，试跑 `fs / file_read / <workspace>/README.md`、`fs / file_read / <workspace>/preview.key` 和 `fs / file_write / <workspace>/README.md`（把 `<workspace>` 替换成测试目录绝对路径），预期分别为 `log`、`deny` 与 `confirm`。模拟不执行工具，也不授予权限。
4. 点击「提交审批」，在「申请」中审阅修改差异，再由人类点击「批准并发布」。控制台会创建新版本并写入项目配置。
5. 保持项目处于「仅记录」模式。在测试目录重新启动已完成模型配置的助手（`pi` 或 `opencode`），要求它使用原生文件读取工具读取上面两个合成文件，不通过 Shell。回到「项目概况」（`#/boundary`）查看最近加载回执；如有可用的观察日志，也可在「调用记录」中查看。服务启动时可自动探测已配置的有效观察日志，也可显式指定 `--audit-log` 路径；没有有效来源时显示不可用。详见[本地治理控制台](docs/local-governance.md)。此时 `deny` 只是观察裁决，工具仍可能实际执行。

已注册的工作区中会生成 `.pi/activation.json` 与 `.pi/amos.managed.json`，客户端则回传 `.pi/runtime.pi.json` 或 `.pi/runtime.opencode.json`。`loaded` 且模式、版本匹配才代表已加载当前配置；`stale`、`never`、`invalid` 或 `loaded-unverified` 都不能当成已强制生效。重新加载助手并核对实际模式和版本。新发布规则在重新加载后生效，不会追溯改变运行中的会话。

### 5. 体验受管模式（实验功能，可选）

仍在上面的合成测试项目内，从首页或项目配置将**该项目**切换为 `managed`（管理模式），重新启动助手，核对加载回执显示管理模式已生效。不要一开始改全局管理模式：没有本地覆盖的项目可能继承它。

再次通过原生文件读取工具读取两份文件：普通 README 应可读取，合成 `preview.key` 应被对应规则阻断。内置示例中对 README 的写入命中 `confirm`，不会直接放行。请核对实际工具结果和审计记录，不要以模型自己说「我没有执行」作为证据。

如要体验 `confirm` 自动审查，请在「设置」（`#/settings`）中配置全局「审查服务（Jev）」并测试连接，同时配置所需审查策略与有效校准证据。将任务文本发给审查服务前必须显式授权其外发。没有有效审查器、授权或校准时，`confirm` 保持阻断；Jev 不能覆盖 `deny` 或扩大权限。具体前置条件见[受管启动指南](docs/configuration-one-shot.md)和[Jev 接入](docs/jev-integration.md)。真实探针必须实际通过，跳过不能算验收成功。在自己环境验证之前，请仅在可丢弃的项目启用管理模式。

## 日常使用

- **全局与项目规则**：在全局项目发布共享基线，各工作区在首次本地发布之前即继承已启用的全局限制，可添加更严格的补充规则，不能放宽全局限制。运行模式与规则独立，可继承或单独选择仅记录、管理、停用。
- **修改规则**：从当前规则编辑草稿，校验、模拟、提交审批、人工发布。规则版本发布不等于批准某一次工具调用，已提交的提案不能直接改写。
- **回滚版本**：在「版本」中选择历史版本，生成回滚提案，由人类批准生成新版本，重新加载助手后生效。不要直接编辑生成的配置文件或重置数据库。
- **核对实际行为**：检查客户端加载回执、规则模拟、治理变更记录和已配置的观察日志。未知工具或不透明动作是覆盖缺口，不代表已获得完整拦截能力。
- **让 Agent 帮你编写规则**：加载 [amos-skill](https://github.com/g2nnyS/amos-skill) 到客户端 skills 目录，或让助手直接阅读它的 `SKILL.md`。它可以读取 Schema、起草 YAML、验证格式、模拟命中与不命中的动作，并在获准后使用独立 Agent 凭据提交提案。完整策略文档先经控制台/API 导入再提交，保留注入配置。最终审批和发布始终由人类在控制台完成。

## 暂停、更新与卸载

- **暂停拦截**：把项目改为仅记录或停用（必要时设置项目覆盖）；如需暂停全部项目，也要检查全局默认设置。重启受影响的每个助手并核对实际模式。单独关闭控制台并不会卸载插件或撤回已发布配置。
- **更新源码**：停止相关助手会话与控制台，先备份完整私有状态目录，再检出目标的新版本，重新执行 `npm ci` 和 `npm run console`（后者会重新构建），也可通过 `npm ci && npm run build` 单独构建。重新打开 Harness 检测中的插件接入对话框，若状态为 `outdated`，核对并确认原地更新插件路径与选项，尤其是移动源码目录后；遇到冲突仍拒绝覆盖。重启助手，确认配置兼容并核对客户端加载回执，再开启管理模式。
- **卸载插件**：停止相关助手，仅移除 Pi 的 Amos 用户级扩展 `~/.pi/agent/extensions/amos.js`，或备份并仅移除 OpenCode 配置里的 Amos 插件项。如果手工安装过项目级 Amos 扩展，也需移除它。保留其他插件、凭据、配置，以及用于恢复的状态目录、审计与项目投影；插件卸载后这些文件本身不会拦截工具调用。确认没有插件引用后再删除源码目录。当前预览版没有自动卸载器。
- **备份恢复**：停止服务后完整备份状态目录，不要只复制正在使用的 SQLite 主数据库。保持私有目录和凭据文件权限（POSIX 下为 `0700`/`0600`）。不要通过删除数据库或令牌处理启动错误。详见[备份与恢复](docs/local-governance.md#备份与恢复)。

## 开发验证

```bash
npm ci
npm run typecheck
npm test
npm run check:gate
npm run check:instructions
```

可选的真实浏览器验收：`npm run e2e:smoke`（需要本机 Chromium）。详见 [CI](https://github.com/g2nnyS/project-amos/actions)、[运行期状态](docs/go-no-go.md)和[真实探针前置条件](docs/configuration-one-shot.md#5-真实探针)。构建和模拟模型测试通过不代表真实模型审查质量或 OS 隔离已经验证。

---

## 可选桌面应用

```bash
npm run tauri:dev    # 开发模式（需 Rust 工具链）
npm run tauri:build  # 生产构建
```

浏览器控制台是目前的主力支持路径。桌面产物目前仅用于开发验证；签名、公证与安装验收完成前请勿直接分发。详见 [src-tauri/README.md](src-tauri/README.md)。

---

## 集成到你自己的 Harness

Amos 的定位是 **Runtime Authorization & Governance Layer**（运行期授权与治理层），交付形态分三层：零改代码的宿主适配器（上面的 Pi / OpenCode）、面向自研运行时的 **Core SDK**（源码级边界，尚未独立发布为包）、以及可选的控制面。详见[交付分层与 Core SDK 边界](docs/delivery-layers.md)。

若你想把 Amos 的门禁裁决、Jev 审查与按需规范注入接入自研 Agent Harness，可参照内置 Pi / OpenCode 适配器的五步契约：

1. 读取控制台写出到工作区的 `.pi/amos.managed.json` 与 `.pi/activation.json`（校验失败须 fail-closed）。
2. 在执行前将工具动作归一化为 `{ tool, operation, target }`，脱敏后再记录，未知工具或黑盒命令在受管模式下直接阻断。
3. `log-only` 模式只写观察日志；`managed` 模式通过门禁拦截 `deny`、把 `confirm` 交给绑定当前需求版本的 Jev 审查，并在执行后记录回执。
4. 按需注入 `<amos-guidance>` 工程规范，且绝不干扰硬规则裁决。
5. 写出 `.pi/runtime.<harness>.json` 运行回执，并在控制台注册探测与插件安装逻辑。

完整的导出函数签名、契约与文件名说明见[自建 Harness 接入指南](docs/harness-integration.md)。

---

## 命令速查

| 命令 | 用途 |
| --- | --- |
| `npm run console` | 构建后端与控制台并启动 |
| `npm run console:serve` | 启动已有构建 |
| `npm run service` | 只构建后端并启动治理 API |
| `npm run build` | 编译后端与控制台 |
| `npm run typecheck` | 后端与控制台类型检查 |
| `npm test` | 构建并运行全量测试 |
| `npm run e2e:smoke` | 可选真实浏览器验收 |
| `npm run tauri:dev` | 开发模式启动桌面应用 |
| `npm run tauri:build` | 构建桌面产物 |

---

## 文档索引

- **日常使用与规则**：[本地治理控制台](docs/local-governance.md) · [前端说明](web/README.md) · [Harness 探测](docs/harness-discovery-usage.md) · [`amos-skill`](https://github.com/g2nnyS/amos-skill)
- **客户端与自建接入**：[自建 Harness 接入指南](docs/harness-integration.md) · [配置与受管启动](docs/configuration-one-shot.md) · [Pi 适配器](docs/pi-adapter.md) · [OpenCode V2 笔记](spike/README.md) · [工作流硬门](docs/workflow-gate.md) · [Jev 语义接入](docs/jev-integration.md)
- **安全与项目状态**：[安全模型](docs/security-model.md) · [运行期状态](docs/go-no-go.md) · [当前决策](docs/decisions.md) · [交付分层与 Core SDK 边界](docs/delivery-layers.md)
- **架构与决策记录**：[产品范围](docs/product-design.md) · [项目激活](docs/project-activation.md) · [文档索引](docs/README.md)
- **参与贡献**：[CONTRIBUTING.md](CONTRIBUTING.md)

---

## 灵感来源与支持

本项目受 Katelyn Lesse 关于多 Agent 系统工程挑战以及“Agent 授权（Authorization）仍是大片空白”一文的启发而构建。如果 Project Amos 帮到了你，欢迎点亮一颗 ⭐ Star，或在 Issues 中分享你的使用场景。

采用 [Apache License 2.0](LICENSE) 开源许可。
