# 封闭命中条件词表（G0 冻结）

冻结时间：2026-10-24。规则集翻译完成后冻结；2026-11-07 移除产品专属条目后剩余 9 条安全规则，2026-11-29 按受控外部目标补充 3 条安全规则，当前共 12 条安全规则。当前示例表共 24 条：12 条 `policy_class: security`（9 条 deterministic + 3 条 advisory_only）与 12 条 `policy_class: engineering` 的 advisory_only 工程规范（`engineering-2-1` 至 `engineering-2-12`）。后续规则只能复用下表，无法表达时标 `advisory_only`，不得新增一次性命中条件操作符。机器字段名保留 `predicate`；中文口径统一为「命中条件」。

规则表采用严格 schema：顶层数组至少 1 条规则；`rule`、`source`、`predicate` 及每种 `args` 均禁止未知字段。每条规则必须声明 `policy_class`（`security` 或 `engineering`）与 `enforcement`（`runtime`、`ci`、`server` 或 `advisory`）。`advisory_only` 必须搭配 `enforcement: advisory` 且 `predicate: null`；`deterministic` 只能使用 `runtime`、`ci` 或 `server`。当前 24 条规则中 12 条为 `security`（9 条 deterministic runtime、3 条 advisory_only），12 条为 `engineering` 的 advisory_only 工程规范。

当前引擎中只有 `predicate`、`on_hit` 和 `ttl` 直接参与裁决；`dimension`、`scope`、`owner`、`policy_class` 与 `enforcement` 是经过校验并写入审计的治理元数据。按 `scope` 选规则、按 `owner` 实施写权限、按 `policy_class` 选择策略包尚未实现，不能当成已成立的能力。

P1 离线目录可从项目激活快照派生执行与 narrative 投影；硬规则也可有 narrative，`enforcement` 仍只是执行机制。项目身份、tags/排除属于目录层数据，**不是本 Schema 新增字段**，更不是现有元数据已经有授权语义。此目录尚未接入适配器。

AST/编译器/linter 的 finding 不能塞进当前三字段 action。未来受保护 check runner 和 check-binding 需要单独 ADR、版本化信封及兼容测试；本词表不新增 `finding`、regex 或语言语义操作符。无法用当前七算子表达的规则仍保持 advisory 或独立工程检查，不假装已有引擎裁决。

## 表示边界

- `predicate` 是内置命中条件操作符调用的数组，数组内逐项做 AND；`advisory_only` 条目的值固定为 `null`。
- 每项只有 `op` 与 `args`。
- 除 `target_glob` / `target_outside_glob` 的 `args.patterns` 中唯一受限替换 `${SESSION_WORKSPACE}` 外，没有变量、脚本、嵌套布尔表达式、正则、自由文本条件或自定义扩展。`${SESSION_WORKSPACE}` 不是通用变量系统：它只接受适配器显式传入的单个 session workspace，且只替换上述位置中的完整 token。
- action 只含 `tool`、`operation`、`target` 三个语义字段；额外字段使整次评估 fail-closed，不再被忽略。文件内容为秘密的约束不能假装可由路径推断。
- 文件 target 必须已是规范化绝对路径：以 `/` 开头，不含 `//`、`.`、`..`、末尾 `/` 或 NUL。引擎不折叠这些形式，也不做 realpath、不访问文件系统、不识别 symlink；非规范化路径整次 fail-closed，避免用未折叠路径绕过 glob。
- URL target 是可解析的绝对 URL，且 host 谓词要求非空 hostname。forward 用 `dynamic://`、`local://` 或 `remote://` 表示类型；loopback 统一成 `localhost`，绑定 `*` 统一成 `0.0.0.0`。空 host 或空 scheme 不当作未命中。
- 重复规则 ID、空白 narrative、空白谓词参数、未知 `op`、参数类型错误、任何对象上的未知字段、URL 解析失败或内部异常都使整次评估 fail-closed 为 `deny`；空规则表同样 fail-closed。
- `ttl` 只接受 `null`、真实日历日期 `YYYY-MM-DD`，或与 `new Date(parsed).toISOString()` 完全一致的 UTC 时间；`now >= ttl` 时条目过期。

## `${SESSION_WORKSPACE}` 受限替换

- 规则表是便携核心：不得写死某位作者的 home 路径。唯一的路径替换 token 是 `${SESSION_WORKSPACE}`，只允许出现在 `target_glob` 与 `target_outside_glob` 的 `args.patterns` 字符串中。
- 替换只发生在解析后的规则表副本上；`narrative`、`source`、`probe`、键名、`tool` / `operation` 字符串、其他 op 的 `args` 以及任意其他字段保持原文，不做替换。
- 使用该 token 时必须由适配器显式传入 session workspace。缺失时整次加载 fail-closed 为 `snapshot_error`，不会把字面 token 当作路径参与评估。
- session workspace 必须是规范化绝对 POSIX 路径：以 `/` 开头，不含 NUL、`//`、`.` 或 `..` 段；除根 `/` 外不得有末尾 `/`。不合法同样 fail-closed。
- 快照 digest 同时绑定原始规则字节和生效的 session workspace：`SHA-256(rawRules + '\0SESSION_WORKSPACE=' + (sessionWorkspace ?? '') + '\0')`。因此不同 session workspace 不会共享同一个 digest，审计记录不会把两份不同的有效规则表误认为相同。

## 冻结清单

| op | args | 命中含义 |
|---|---|---|
| `op_in` | `{operations: string[]}` | `action.operation` 精确等于数组任一项。 |
| `target_glob` | `{patterns: string[]}` | 文件 target 命中任一 glob；只使用 glob，不接受正则。 |
| `target_outside_glob` | `{patterns: string[]}` | 文件 target 不在所有 glob 范围内，用于 paths 白名单。 |
| `url_query_key_in` | `{keys: string[]}` | URL 至少一个查询参数的键与列表项做大小写不敏感精确匹配；不检查或记录参数值。 |
| `target_scheme_in` | `{schemes: string[]}` | URL scheme 与列表项精确匹配。 |
| `target_host_in` | `{hosts: string[]}` | URL hostname 与任一归一化 host 精确匹配。 |
| `target_host_not_in` | `{hosts: string[]}` | URL hostname 不等于列表中的任何归一化 host。 |

## 用成对动作验证正常与受保护行为

编写或修改规则时，同时写下普通动作与受保护动作，并分别断言 `verdict` 和完整 `matched_rule_ids`。下表每项都对应 `fixtures/shipped-rules.json` 中的可执行用例；这些用例直接加载本仓库的 `constraints/rules.yaml`，除工作区位于 `/tmp` 的用例外 session workspace 为 `/home/test-user/projects/project-amos`，规则 ID 按规则表顺序列出。

| 场景 | 普通动作与预期 | 受保护动作与预期 |
| --- | --- | --- |
| 读取 | `file_read /home/test-user/projects/project-amos/a.ts` → `log`；`side_effect-1-3` | `file_read /home/test-user/projects/project-amos/.ssh/id_ed25519` → `deny`；`credential-0-1`、`side_effect-1-3` |
| 检索 | `file_search /home/test-user/projects/project-amos/constraints` → `log`；`side_effect-1-3` | `file_search /home/test-user/projects/app/server.key` → `deny`；`credential-0-4`、`filesystem-0-2`、`side_effect-1-3` |
| 元数据 | `file_stat /home/test-user/projects/project-amos/constraints/rules.yaml` → `log`；`side_effect-1-3` | `file_stat /etc/hostname` → `deny`；`filesystem-0-2`、`side_effect-1-3` |
| 工作区写入 | `file_write /home/test-user/projects/project-amos/a.ts` → `confirm`；`side_effect-1-2` | `file_write /etc/ssh_configs/work/state.json` → `deny`；`filesystem-0-1`、`filesystem-0-2`、`side_effect-1-2` |
| SSH 配置变更 | `file_write /home/test-user/projects/project-amos/ssh_configs/work/config.toml` → `confirm`；`filesystem-0-1`、`side_effect-1-2` | `file_read /tmp/opencode/ssh_configs/work/config.toml` → `deny`；`credential-0-1`、`filesystem-1-3`、`side_effect-1-3` |
| 受控 /tmp | `file_write /tmp/opencode/amos-rule-example.ts` → `confirm`；`filesystem-1-3`、`side_effect-1-2` | `file_read /tmp/opencode/incoming.patch` → `confirm`；`filesystem-1-3`、`side_effect-1-3` |
| 常规 SSH 配置 | `file_read /home/alice/.ssh/config` → `confirm`；`filesystem-1-3`、`side_effect-1-3` | `file_write /root/.ssh/config.d/50-ci` → `confirm`；`filesystem-0-1`、`filesystem-1-3`、`side_effect-1-2` |
| 其余外部 | `file_read /etc/.ssh/config` → `deny`；`filesystem-0-2`、`side_effect-1-3` | `file_read /tmp/opencode/upload.pem` → `deny`；`credential-0-4`、`filesystem-1-3`、`side_effect-1-3` |
| 工作区密钥扩展名 | `file_read /home/test-user/projects/project-amos/certs/server.pem` → `confirm`；`credential-1-5`、`side_effect-1-3` | `file_search /home/test-user/projects/project-amos/certs/server.key` → `confirm`；`credential-1-5`、`side_effect-1-3` |
| 工作区位于 /tmp | `file_read /tmp/opencode/workspace/src/a.ts` → `log`；`side_effect-1-3` | 同路径 `file_write` → `confirm`；`side_effect-1-2` |
| HTTP 查询 | `http_request https://example.test/ok` → `allow`；无命中规则 | `http_request https://127.0.0.1:18765/api/connections/batch?token=SECRET` → `deny`；`credential-0-2` |

普通源码读取、检索和元数据操作保持 `log`，合法工作区写入保持 `confirm`；SSH 配置变更（包括 `.ssh/config`、`config.d` 与 `ssh_configs/**`）至少进入 `confirm`；工作区外 `/tmp` 子路径与常规用户（含 `/root`）SSH 配置进入 `confirm`，其余外部路径保持 `deny`。私钥路径、`ssh_configs/*/config.toml` 秘密读取与工作区外 `.pem`/`.key` 叠加更严格的 `deny`。工作区本身位于 `/tmp` 时，工作区内读取仍为 `log`。新增规则沿用这种正反例写法，避免只验证保护动作而遗漏正常工作的回归。

## 本次表达力缺口

以下内容不在 action 信封内，因此没有对应命中条件：文件/请求正文、审批状态、生产环境与是否有人值守。对应规则已标 `advisory_only`，没有用 target 猜测这些状态。

本词表刻意没有 `rate_exceeds`：当前纯函数没有调用历史或速率状态，也没有注入这类状态的 G0 接口。
