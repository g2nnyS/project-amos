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
| **Project Amos** | **规则先于模型执行**：`deny` 直接拦，任何模型都无权覆盖 | **需确认操作由独立审查器对照你当前需求单次放行**，改需求即作废，告别反复弹窗 | **只按当前文件与任务注入相关规范**，不把整套规则硬塞进每轮对话 | 一套本地控制台同时管 **Pi 与 OpenCode**，支持审批发布、回滚与审计 |

---

## Amos 能帮你做什么

Amos 是一个本地运行的 AI Coding Agent 治理与运行期门禁工具，把“人定规则”和“Agent 执行”拆开：

- **集中管规则**：在本地控制台统一维护全局与单仓规则；修改可先模拟测试，再经人类审批发布。
- **执行前拦截与代审**：启用受管模式后，工具调用在执行前先过规则——`deny` 直接阻断，`confirm` 对照你当前需求单次审查放行，`allow` 记账执行。
- **按需提示不废话**：开发规范只按当前任务与路径片段注入上下文，既省 Token，也不影响硬规则判断。
- **每次决策可追溯**：写入脱敏审计日志并回传客户端运行状态，不支持的工具和黑盒命令会显式记下盲区。

> **当前阶段与安全边界**：目前为 **Harness 层 MVP**。默认客户端处于只记录、不阻断的观察模式（`log-only`）；在项目中显式开启 `managed` 后才启用执行前拦截。该能力运行在客户端插件层（未提供 OS 沙箱，也未覆盖所有外部副作用）。详见[安全模型](docs/security-model.md)与[运行期状态](docs/go-no-go.md)。

---

## 安装与验证

需要 Node.js 26 与 npm（如打包桌面端另需 Rust 工具链）：

```bash
npm ci
npm run typecheck
npm test
```

可选的真实浏览器验收：

```bash
npm run e2e:smoke   # 需本机 Chromium
```

---

## 启动治理控制台

```bash
npm run console        # 构建并启动控制台
npm run console:serve  # 直接启动已有构建
npm run service        # 仅构建并启动后台 API
```

启动后按以下两步进入：

- 打开终端输出的 `http://127.0.0.1:4310`（保持 `127.0.0.1` 地址，勿改用 `localhost`）。
- 用状态目录里 `human.token` 中的人类令牌登录，也可按提示设置登录密码（Tauri 桌面端自启动会自动完成设密授权；设密后仍可随时用令牌登录）。

状态目录默认位于 `${XDG_STATE_HOME:-$HOME/.local/state}/amos-governance`，包含 `governance.sqlite`、`human.token` 与 `agent.token`（权限 `0600`，切勿贴入聊天或日志；同一目录同时只允许一个服务实例）。自定义端口、数据目录或远程 SSH 隧道见[本地治理控制台](docs/local-governance.md)。

---

## 编写与发布规则

1. **选定范围**：在内置 Global Project 中维护所有仓库共用的规则；单个仓库需要补充策略时，再创建对应工作区项目。
2. **编辑或导入规则**：在控制台表单添加条件（拒绝 / 需确认 / 仅记录 / 仅建议），或直接导入 YAML 策略文件。
3. **发布前模拟**：用内置预设样例对草稿或已发布版本试跑一次，直接看规则命中和裁决结果（不真执行工具）。
4. **审批并发布**：提交提案、核对差异后点批准并发布，配置会同步写出到项目工作区生效。
5. **版本与回滚**：随时查看历史、导出 YAML/JSON、发起回滚提案，或在控制台翻看脱敏审计与观察日志。

### 用 `amos-skill` 让编码助手帮写规则

不想手写 YAML 时，可让你的编码助手加载 [`amos-skill`](https://github.com/g2nnyS/amos-skill)（放到客户端 skills 目录或直接让助手阅读其 `SKILL.md`）：

1. 助手会自动读取当前规则 Schema 与既有策略，为你生成完整的 YAML 规则草案。
2. 助手会帮你完成格式校验，并用正反例动作模拟验证规则是否误伤或漏拦。
3. 经你同意后，助手可用独立令牌代提提案；**最终的审批与发布仍完全由你在控制台确认。**

详细接口与指南见[本地治理控制台](docs/local-governance.md) · [前端说明](web/README.md) · [`amos-skill`](https://github.com/g2nnyS/amos-skill)。

---

## 接入 Agent 客户端（Pi / OpenCode）

1. **一键安装插件**：在控制台打开 **Harness 检测**（`#/harnesses`），对检测到的 **Pi**（Oh My Pi 同样兼容）或 **OpenCode** 点击 **接入 Amos 插件**。界面会先预览修改路径与内容，冲突文件不会静默覆盖。装好后默认仅做观察记录，不影响现有习惯。
2. **开启项目拦截**：在具体项目中发布规则，按需切换为 `managed` 模式后，工具执行前会正式启用拦截与规范注入，控制台也会显示各客户端当前规则是否已同步生效（`loaded` / `stale` / `never`）。

详细配置与说明见 [Harness 探测指南](docs/harness-discovery-usage.md) · [配置与受管启动](docs/configuration-one-shot.md) · [Pi 适配器说明](docs/pi-adapter.md) · [工作流硬门](docs/workflow-gate.md)。

---

## 可选桌面应用

```bash
npm run tauri:dev    # 开发模式（需 Rust 工具链）
npm run tauri:build  # 生产构建
```

浏览器控制台是目前的主力支持路径。macOS 产物在尚未配置签名与公证前仅限本地开发测试，请勿直接分发。详见 [src-tauri/README.md](src-tauri/README.md)。

---

## 集成到你自己的 Harness

Amos 的定位是 **Runtime Authorization & Governance Layer**（运行期授权与治理层），交付形态分三层：零改代码的宿主适配器（上面的 Pi / OpenCode）、面向自研运行时的 **Core SDK**、以及可选的控制面。详见[交付分层与 Core SDK 边界](docs/delivery-layers.md)。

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
