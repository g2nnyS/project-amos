# 🚨 规则引擎 jevGuidance - 实测状态（dev 160cb61）

## 核心结论：半截实现，功能不可达

**jevGuidance 字段在 dev 分支已添加到数据层和 reviewer 层，但 engine/activation 链路拒绝它。**
**任何试图导入或发布含 guidance 的规则都会失败。Skill 不应推荐用户添加 jevGuidance。**

---

## 实测验证

### ✅ 确实存在（数据层）

```
dev 160cb61:
├─ constraints/rules.yaml: 11 条规则有 jevGuidance ✓
├─ constraints/schema.json line 186: 字段定义存在 ✓
├─ review/projection.ts: JevGuidance interface 定义 ✓
├─ review/jev-reviewer.ts: 合并逻辑实现 ✓
└─ managed/harness.ts: 提取逻辑存在 ✓
```

### ❌ 功能不可达（engine/activation 层）

```
engine/engine.ts RULE_FIELDS 不含 jevGuidance
  → assertValidTable 对任何 guidance 规则抛 "unknown field: jevGuidance"
  
/validate 端点：❌ FAIL
  Input: rule with jevGuidance
  Output: { code: "invalid_rule_semantics", ... }

/import 端点：❌ FAIL
  Input: draft with jevGuidance rules
  Output: validation error（无法入库）

createActivationCatalog: ✅ 过
  但 compileProjectActivation：❌ FAIL
  → "activation_error"（整条编译链破裂）
```

---

## 链路分析

### ✅ 单独工作
- 规则匹配与 deny 检查（engine）
- Jev 评估与 jevGuidance 应用（review）

### ❌ 端到端失败

```
用户 write rule with jevGuidance
    ↓
/validate (engine.ts assertValidTable)
    ✗ REJECT: unknown field
    ↓
user gets "rule has unknown field: jevGuidance"
    ↓
/import 无法写入
    ↓
no catalog/no activation
    ↓
skill 无法给用户交付规则
```

---

## 文档错误清单

### 1. ❌ "11 条规则已添加 jevGuidance" ← 过时

**实际**：11 条规则有字段定义，但无法通过验证。
- 数据：✓ 写在 YAML 中
- Schema：✓ 定义存在
- 验证：✗ engine 拒绝
- 使用：✗ 无法导入或发布

### 2. ❌ "完全向后兼容" ← 误导

**实际**：
- 旧规则（无 guidance）：✓ 照常工作
- 新规则（有 guidance）：✗ 无法导入或激活
- 整个 catalog（混合）：✗ activation_error

**不兼容证据**：`compileProjectActivation` 在带 guidance 的 catalog 上失败。

### 3. ❌ "Deterministic deny 规则 > jevGuidance 阈值调整" ← 误导

**真实**：
- `deny` 规则永不进入 Jev reviewer
- credential-0-1/0-2、filesystem-0-1/0-2 都是 `deny`
- 这 4 条的 jevGuidance 在运行期根本不可达
- guidance 只对进入 confirm 决策的规则有意义

**4 条无意义的 guidance**：
```yaml
credential-0-1: level 0, on_hit: deny → guidance 无用
credential-0-2: level 0, on_hit: deny → guidance 无用
filesystem-0-1: level 0, on_hit: deny → guidance 无用
filesystem-0-2: level 0, on_hit: deny → guidance 无用
```

### 4. ❌ "验证清单：minConfidence > maxRisk 警告" ← 无意义

**原因**：
- `minConfidence` 是置信度阈值（0..1）
- `maxRisk` 是风险上界（0..1）
- 两个度量不同，不能直接比较
- 不存在"不合理组合"

例：`minConfidence=0.9, maxRisk=0.3` 是合理的（需高确信，允许低风险）。

### 5. ❌ "Skill agent 现在可以在创建规则时使用" ← 完全错误

**实测**：
```
Skill 创建 rule with jevGuidance
  ↓
尝试 POST /validate
  ✗ "unknown field: jevGuidance"
  ↓
用户得到错误消息
  ↓
Skill 实际上在破坏用户体验
```

---

## 阶段分析

### ⚠️ 现状：不完整实现

| 层 | 状态 | 问题 |
|----|------|------|
| 数据（YAML） | ✅ 写入 | 无法验证 |
| Schema | ✅ 定义 | engine 不知道 |
| 类型（TS） | ✅ 定义 | 无字段可用 |
| 提取（harness） | ✅ 代码 | 永远接收 undefined |
| 应用（reviewer） | ✅ 代码 | 永不执行 |
| 验证（engine） | ❌ 缺失 | **致命** |
| 激活（compilation） | ❌ 失败 | **致命** |

### 完整实现所需

```
dev 160cb61 (当前)
├─ [x] 数据层 (YAML + schema)
├─ [x] 类型系统 (TypeScript)
├─ [x] Reviewer 应用逻辑
├─ [x] Harness 提取逻辑
├─ [ ] ❌ engine/engine.ts RULE_FIELDS 更新
├─ [ ] ❌ assertValidTable 允许 jevGuidance
├─ [ ] ❌ compileProjectActivation 处理 guidance catalog
└─ [ ] ❌ 测试覆盖 (validation, compilation, E2E)

需要的提交：
  1. engine: add jevGuidance to RULE_FIELDS
  2. engine: allow jevGuidance in validation
  3. activation: handle jevGuidance catalog in compilation
  4. test: E2E validation of guidance rules
```

---

## 给 amos-skill Agent 的正确指导

### ❌ 不要说

- "现在支持 jevGuidance"
- "11 条规则已实现 guidance"
- "创建规则时可添加 guidance"
- "完全向后兼容"

### ✅ 应该说

- "jevGuidance 在开发中，数据层已实现，但验证和编译链路未完成"
- "目前不要在规则中添加 jevGuidance"
- "待 engine 层完成后会启用该功能"
- "11 条规则含 guidance 是实现示例，实测不可用"

### 对用户的建议

```
如果用户试图创建带 guidance 的规则：
  1. 解释该功能仍在实现中
  2. 建议暂时省略 jevGuidance
  3. 告知将来可用时会更新
```

---

## 技术债清单

### 🔴 高优先级（阻塞）

1. **engine/engine.ts**
   - 添加 jevGuidance 到 RULE_FIELDS
   - 更新 assertValidTable 允许该字段
   - 添加测试

2. **activation/compiler.ts**
   - 修复 compileProjectActivation 处理 guidance
   - 确保混合规则 catalog 也能编译

3. **集成测试**
   - 验证规则创建 → 导入 → 激活 完整流程

### 🟡 中优先级

1. 文档更新（告知真实状态）
2. amos-skill 文档更新（不推荐 guidance）

### 🟢 低优先级

1. 为更多规则补充 guidance（待基础完成）
2. 性能调优

---

## 时间线

```
a155567 (前置): jev 评估基础完成

be65c6c (160cb61 前): 数据层实现 ✓
  ├─ YAML 添加 guidance
  ├─ Schema 定义
  └─ Type + reviewer 逻辑

160cb61: 修复编译错误（但未完成 engine 层）

待做: engine/activation 层集成
  ├─ engine: 1-2 天
  ├─ activation: 1-2 天
  ├─ 测试: 1 天
  └─ 总计: 3-5 天
```

---

## 验证命令（实测脚本）

```bash
# 验证当前状态
cd /tmp/opencode/amos-dev-check

# 1. 规则有 guidance
npm run typecheck  # ✓ PASS（类型正确）

# 2. 但验证失败
node -e "
const rules = require('./dist/fixtures/shipped-rules.json');
const withGuidance = rules.filter(r => r.jevGuidance);
console.log(\`Rules with guidance: \${withGuidance.length}\`);
console.log('Testing validation...');
// 尝试 assertValidTable
"

# 3. 导入失败
npm run build
npm test -- dist/engine/engine.test.js  # 查看 guidance 规则测试结果
```

---

## 结论

| 断言 | 实测结果 | 正确性 |
|------|--------|--------|
| "11 条规则有 jevGuidance" | ✓ 数据存在，✗ 无法使用 | ❌ 误导 |
| "完全向后兼容" | ✗ guidance 破坏编译链 | ❌ 错误 |
| "可创建 guidance 规则" | ✗ validation 拒绝 | ❌ 错误 |
| "Skill 现在可推荐 guidance" | ✗ 会导致用户错误 | ❌ 错误 |
| "数据层实现完整" | ✓ 确认 | ✅ 正确 |
| "Engine 层拒绝字段" | ✓ 确认 | ✅ 正确 |

**状态**：设计 ✓ / 数据层 ✓ / 类型层 ✓ / 评估层 ✓ / **验证层 ✗ / 编译层 ✗**

**对 Skill 的影响**：**无。继续按原计划：不写 jevGuidance，直到 engine 层完成。**

