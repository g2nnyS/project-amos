# Fixture 覆盖现状

## 语言中立 fixtures

语言中立的 JSON fixtures 位于仓库根目录的 `fixtures/`。测试专用共享加载器 `engine/fixtures.test-support.ts` 按文件名排序加载其中所有 `.json` 文件，供引擎 fixture 测试与 activation 离线编译回归共同使用；每个文件是非空 fixture 数组，每条 fixture 以 `name`、`table`、`action`、`now` 和 `expect` 描述输入及预期结果，其中 `expect` 包含 `verdict`、`matched_rule_ids`，并可包含 `error`。`table` 通常是内联规则数组；值为 `constraints/rules.yaml` 时，共享加载器通过现有 snapshot loader 和 `constraints/schema.json` 加载真实随附规则，并要求同条 fixture 提供显式 `session_workspace` 供受限 token 替换与离线编译使用。

## 当前覆盖的裁决语义

- 通用引擎的命中条件未命中时返回 `allow` 与 `decision: no_match`；log-only 记录器显式传入 `defaultVerdict: deny`，因此审计中的未命中是假设拒绝。命中时返回规则对应的裁决。
- 多规则命中时选择最严格的裁决；现有用例覆盖 `deny` 胜过 `confirm` 和 `log`，以及同级 `deny`/`confirm` 冲突归为 `deny`。
- 所有命中规则的 ID 和元数据按 `table` 中的顺序保留，包括同级多个 `deny`；未命中规则不列入结果。
- `action`、规则、`source`、命中条件调用及其 `args` 等位置的未知字段使整次评估 fail-closed，不再被静默忽略。
- 含 `.`、`..`、`//` 或末尾 `/` 的文件 target，以及没有 hostname 的 URL target，在对应谓词被求值时 fail-closed，而不是当成未命中。
- 空规则表、重复规则 ID、缺失/非法 `policy_class`/`enforcement`、空白谓词参数和空白 narrative 使整张表 fail-closed。
- `${SESSION_WORKSPACE}` 只在 `target_glob`/`target_outside_glob` 的 patterns 中替换；缺失或非法工作区使快照加载失败，digest 同时绑定原始规则和有效工作区。

## 真实随附规则表

`fixtures/shipped-rules.json` 的 22 条用例全部评估真实 `constraints/rules.yaml`，并精确断言按表顺序排列的命中 ID：

- 普通工作区根级源码的 `file_read`、`file_search`、`file_stat` 为 `log`；`src/**`、`docs/**` 与依赖清单读取、常见 API 连接、开发子进程和环境读取为 `confirm`，合法 `file_write` 为 `confirm`。
- 工作区内私钥读取同时命中 `credential-0-1` 与 `side_effect-1-3`，最终为 `deny`。
- 私钥检索、工作区外读取/元数据/写入及 SSH 配置写入均覆盖更弱的 `log` 或 `confirm`，最终为 `deny`。
- URL 查询中的凭据键命中 `credential-0-2`；普通 HTTP 请求未命中规则，独立引擎返回 `allow`。

这些用例验证纯函数裁决及规则叠加；具体工具的执行效果由宿主模式决定。`engine/engine.test.ts` 保留随附规则表的结构、词表和元数据检查，行为对照统一由上述语言中立 fixtures 维护。成对编写方法见 `constraints/vocabulary.md`。

## 7 个命中条件操作符

`fixtures/predicates.json` 为以下 7 个冻结命中条件操作符分别提供正例和反例：

| 命中条件操作符 | 当前覆盖的匹配语义 |
| --- | --- |
| `op_in` | 操作名精确、区分大小写地属于给定集合。 |
| `target_glob` | 绝对目标路径匹配任一 glob 模式。 |
| `target_outside_glob` | 目标路径位于所有给定 glob 模式之外。 |
| `url_query_key_in` | URL 查询键按完整键名匹配，键名比较不区分大小写。 |
| `target_scheme_in` | 目标 scheme 经规范化后属于给定集合。 |
| `target_host_in` | 目标主机经规范化后精确属于给定集合，包括 IPv6 方括号规范化。 |
| `target_host_not_in` | 目标主机位于排除集合之外；属于排除集合时不命中。 |

getter/Proxy 抛出的内部异常仍由 TypeScript 测试补充覆盖，不属于上述语言中立 fixtures 的覆盖范围。
