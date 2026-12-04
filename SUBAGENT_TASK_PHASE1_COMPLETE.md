# Subagent Task: 决策引擎改进 Phase 1 完整版

**优先级**: P0  
**预计工作量**: 50-70 人小时  
**复杂度**: 中等  
**验证**: `npm test` 全绿 + 本地验证

---

## 🎯 任务概述

改进 Amos 决策引擎架构，实现：

1. **架构改造**：从"默认 allow"改为"默认 confirm"（黑名单 + 全覆盖）
2. **规则指导层**：让 Jev 能看到规则的语义（narrative、policy_class、level）
3. **失败上下文**：Confirm 时传递失败历史给 Jev（attemptCount、failureCode）
4. **智能决策**：Jev 基于规则和失败模式做出更精准的批准/拒绝

### 新架构流程

```
操作触发 → 规则评估 →
  ├─ 匹配 deny 规则 → 直接拒绝 ✅（黑名单）
  ├─ 匹配 confirm 规则 → Jev 审查 ✅（上下文决策）
  └─ 无规则匹配 → 进 Jev 审查 ✅（全覆盖，从 defaultVerdict='allow'→'confirm'）

Jev 看到：
  - 失败上下文（attemptCount、failureCode、elapsedTime）
  - 规则指导（narrative、policy_class、level、enforcement）
  → 做出智能决策
```

---

## 📋 交付清单

- [ ] `managed/harness.ts`: defaultVerdict 改为 'confirm'
- [ ] `managed/harness.ts`: failure tracking 实现
- [ ] `review/projection.ts`: 接口扩展（新增 attemptContext + matchedRulesContext）
- [ ] `managed/harness.ts`: 在构建投影时填充规则信息
- [ ] `review/jev-reviewer.ts`: 失败模式识别 + 规则指导调整
- [ ] 至少 5 条规则从 `deny` 改为 `confirm`
- [ ] `control-plane/decision-enhancement.test.ts`: 完整测试
- [ ] `npm test` 全绿
- [ ] 本地验证日志

---

## 详细实现指南

### 🔴 改动 0: defaultVerdict 架构改造（必做，1 行改动）

**文件**: `managed/harness.ts`  
**目标**: 从黑名单+允许名单 改为 黑名单+全覆盖

#### 步骤 0.1: 改 defaultVerdict

找到 `managed/harness.ts` 第 370 行附近：

```typescript
// 现在
const decision: PolicyDecision =
  execution.rules.length === 0
    ? { verdict: 'allow', ... }
    : evaluatePolicy(
        { tool: ..., operation: ..., target: ... },
        execution.rules,
        safeNow(now),
        { defaultVerdict: 'allow' }  // ← 改这里
      );

// 改为
const decision: PolicyDecision =
  execution.rules.length === 0
    ? { verdict: 'confirm', ... }  // ← 也改这里
    : evaluatePolicy(
        { tool: ..., operation: ..., target: ... },
        execution.rules,
        safeNow(now),
        { defaultVerdict: 'confirm' }  // ← 改这里
      );
```

**效果**:
- 触发 deny 规则 → 直接拒绝 ✅
- 触发 confirm 规则 → Jev 审查 ✅
- 无规则匹配 → 进 Jev 审查 ✅（新！原来是直接 allow）

**验证**:
```bash
npm test -- harness.test.js
# 确认现有测试仍通过（confirm 分支已存在）
```

---

### 🟡 改动 1: 失败上下文追踪

**文件**: `managed/harness.ts`  
**目标**: 记录每次失败，计算 attemptCount 和 failureCode

#### 步骤 1.1: 添加 failure tracking 基础设施

在 `createManagedHarness()` 函数内，`inFlight` Set 定义之后添加：

```typescript
// 现有
const inFlight = new Set<string>();

// 新增：记录每个 callId 的失败历史
const failureHistory = new Map<
  string,
  Array<{ code: string; at: number }>
>();

// 记录操作开始时间（计算 elapsedTime）
const attemptStartTimes = new Map<string, number>();

// 辅助函数：记录失败
function recordFailure(callId: string, code: string, now: number) {
  if (!failureHistory.has(callId)) {
    failureHistory.set(callId, []);
  }
  failureHistory.get(callId)!.push({ code, at: now });
}

// 获取失败统计
function getFailureStats(callId: string) {
  const failures = failureHistory.get(callId) ?? [];
  return {
    priorFailures: failures.length,
    lastFailureCode: failures.length > 0 
      ? (failures[failures.length - 1].code as 
          'timeout' | 'network_error' | 'denied' | 'not_found' | 'other')
      : undefined,
    failures,
  };
}

// 清理
function clearFailureHistory(callId: string) {
  failureHistory.delete(callId);
  attemptStartTimes.delete(callId);
}
```

#### 步骤 1.2: 在所有错误路径中调用 recordFailure

在 confirm 检查**之前**的错误处理中（第 ~368-385 行）：

```typescript
// 现有代码
if (decision.error !== undefined || decision.verdict === 'deny') {
  const code = decision.error === undefined ? 'denied' : 'engine_error';
  return finishBlock(...);
}

// 改为
if (decision.error !== undefined || decision.verdict === 'deny') {
  const code = decision.error === undefined ? 'denied' : 'engine_error';
  recordFailure(call.callId, code, safeNow(now) ?? 0);
  return finishBlock(...);
}
```

#### 步骤 1.3: 在 confirm 分支时获取失败统计

在 confirm 分支入口（第 ~386 行）：

```typescript
if (decision.verdict === 'confirm') {
  // 新增：获取失败统计和耗时
  const failureStats = getFailureStats(call.callId);
  const startTime = attemptStartTimes.get(call.callId) ?? (safeNow(now) ?? 0);
  const elapsedTime = Math.max(0, (safeNow(now) ?? 0) - startTime);
  
  // 现有代码继续...
  if (options.review === null || reviewer === null) {
    return finishBlock(...);
  }
  // ...
}
```

#### 步骤 1.4: 传递 attemptContext 到投影

在 confirm 分支中找到 `buildReviewProjection()` 调用（第 ~437 行），修改为：

```typescript
const projection = buildReviewProjection({
  // ... 现有字段 ...
  attemptContext: failureStats.priorFailures > 0 
    ? {
        priorFailures: failureStats.priorFailures,
        lastFailureCode: failureStats.lastFailureCode ?? 'other',
        elapsedTimeMs: Math.min(MAX_RETRY_ELAPSED_MS, elapsedTime),
      }
    : undefined,
});
```

#### 步骤 1.5: 记录操作开始时间

在处理每个新的 tool call 时，添加：

```typescript
// 在 tool call 进入主评估之前
const callId = call.callId;
if (!attemptStartTimes.has(callId)) {
  attemptStartTimes.set(callId, safeNow(now) ?? 0);
}
```

#### 步骤 1.6: 清理失败记录

在 confirm 完成后（无论成功或失败），调用清理：

```typescript
// 在 finishBlock 返回之前
clearFailureHistory(call.callId);

return finishBlock(...);
```

**验证**:
- 单次失败：priorFailures=1, lastFailureCode 被记录
- 重试后进 confirm：elapsedTime 合理
- confirm 完成后：失败记录被清理

---

### 🟢 改动 2: 规则指导层

**文件**: `review/projection.ts`  
**目标**: 扩展投影包含 matched rules 的完整信息

#### 步骤 2.1: 扩展 ReviewProjection 接口

在 `review/projection.ts` 中找到 `ReviewProjection` 接口（第 ~58 行）：

```typescript
export interface ReviewProjection {
  readonly format: typeof REVIEW_REQUEST_FORMAT;
  readonly version: typeof REVIEW_REQUEST_VERSION;
  readonly attemptId: string;
  readonly tool: string;
  readonly operation: string;
  readonly target: string | null;
  readonly requestDigest: string;
  readonly matchedRuleIds: readonly string[];
  
  // 新增：规则指导信息
  readonly matchedRulesContext?: Array<{
    readonly id: string;
    readonly narrative: string;
    readonly policyClass: 'security' | 'engineering';
    readonly level: number;
    readonly onHit: 'deny' | 'confirm' | 'log';
    readonly enforcement: 'runtime' | 'ci' | 'server' | 'advisory';
  }>;
  
  // ... 其他现有字段 ...
  readonly attemptContext?: RetryContext;
}
```

同时在 `ReviewProjectionInput` 中添加对应字段：

```typescript
export interface ReviewProjectionInput {
  // ... 现有字段 ...
  readonly attemptContext?: RetryContext;
  
  // 新增
  readonly matchedRulesContext?: ReviewProjection['matchedRulesContext'];
}
```

#### 步骤 2.2: 在 buildReviewProjection 中处理新字段

在 `review/projection.ts` 的 `buildReviewProjection()` 函数中：

```typescript
export function buildReviewProjection(input: ReviewProjectionInput): ReviewProjection {
  // ... 现有验证逻辑 ...
  
  return deepFreeze({
    format: REVIEW_REQUEST_FORMAT,
    version: REVIEW_REQUEST_VERSION,
    attemptId: input.attemptId,
    tool: input.action.tool,
    operation: input.action.operation,
    target: resolveTarget(input.action.target, input.workspace),
    requestDigest: input.requestDigest,
    matchedRuleIds: [...input.matchedRuleIds],
    
    // 新增
    ...(input.matchedRulesContext !== undefined 
      ? { matchedRulesContext: deepFreeze([...input.matchedRulesContext]) }
      : {}),
    
    // ... 其他现有字段 ...
    attemptContext: input.attemptContext,
  });
}
```

**验证**:
- 投影可序列化
- 新字段是可选的（向后兼容）
- TypeScript 编译通过

---

### 🔵 改动 3: 在 harness 中填充规则信息

**文件**: `managed/harness.ts`  
**目标**: 在构建投影时从 decision 中提取规则详情

#### 步骤 3.1: 在 confirm 分支中提取规则信息

在 confirm 分支中，获取 decision.matched_rules 的信息：

```typescript
if (decision.verdict === 'confirm') {
  // 新增：准备规则指导信息
  const matchedRulesContext = decision.matched_rules
    .filter(r => r.on_hit === 'confirm' || r.on_hit === 'deny')
    .map(rule => ({
      id: rule.id,
      narrative: execution.rulesMap?.get(rule.id)?.narrative ?? '',
      policyClass: rule.policy_class,
      level: rule.level,
      onHit: rule.on_hit,
      enforcement: rule.enforcement,
    }));
  
  // ... 现有代码 ...
  
  const projection = buildReviewProjection({
    // ... 现有字段 ...
    matchedRulesContext: matchedRulesContext.length > 0 
      ? matchedRulesContext 
      : undefined,
    attemptContext: failureStats.priorFailures > 0
      ? { ... }
      : undefined,
  });
}
```

**关键**：需要访问规则的 narrative。确认规则对象结构中有 narrative 字段，或从外部规则表查询。

---

### 🟣 改动 4: Jev 中使用规则指导和失败上下文

**文件**: `review/jev-reviewer.ts`  
**目标**: 在审查时考虑规则指导和失败模式调整决策

#### 步骤 4.1: 解析规则指导和失败上下文

在 `jev-reviewer.ts` 的 review() 方法中，获取 facts 之后（第 ~280 行）：

```typescript
const read = readFacts(facts);
if (read === null) {
  return rejected('stopped', 'invalid_facts');
}

// 新增：解析规则指导
const matchedRules = projection.matchedRulesContext ?? [];

// 检查基线规则是否被违反（level=0）
const baselineViolations = matchedRules.filter(r => r.level === 0 && r.onHit === 'deny');
if (baselineViolations.length > 0) {
  // 基线规则必须遵守，不能绕过
  return { status: 'denied', code: 'baseline_violation', facts: bound };
}

// 新增：解析失败上下文
const attemptContext = projection.attemptContext;
const patterns = {
  isTemporaryFailure: ['timeout', 'network_error'].includes(attemptContext?.lastFailureCode ?? ''),
  isHighRetry: (attemptContext?.priorFailures ?? 0) > 5,
  failureCountModerate: (attemptContext?.priorFailures ?? 0) >= 2 && (attemptContext?.priorFailures ?? 0) <= 5,
  elapsedTimeReasonable: (attemptContext?.elapsedTimeMs ?? 0) < 10000,
};
```

#### 步骤 4.2: 应用规则指导调整 risk

```typescript
// 安全政策规则：加强风险评估
const securityRules = matchedRules.filter(r => r.policyClass === 'security');
if (securityRules.length > 0) {
  // 安全规则匹配 → risk +30%
  riskAdjustment += 0.3;
}

// 工程政策规则：在失败上下文下可以宽松
const engineeringRules = matchedRules.filter(r => r.policyClass === 'engineering');
if (engineeringRules.length > 0) {
  if (patterns.isTemporaryFailure && patterns.failureCountModerate) {
    // 临时故障 + 重试合理 → risk -20%
    riskAdjustment -= 0.2;
  }
}

// 应用调整
let riskAdjusted = read.risk + riskAdjustment;
riskAdjusted = Math.max(0, Math.min(1, riskAdjusted));

// 判断
if (riskAdjusted > policy.maxRisk) {
  return { status: 'stopped', code: 'risk', facts: bound };
}
```

#### 步骤 4.3: 应用失败模式调整 confidence

```typescript
let confidenceAdjustment = 0;

// 临时故障很常见，不减低置信度
if (patterns.isTemporaryFailure) {
  // -0（中立）
  confidenceAdjustment += 0;
} else if (patterns.isHighRetry) {
  // 多次失败 + 不是临时 → confidence -20%
  confidenceAdjustment -= 0.2;
}

// 应用调整
let confidenceAdjusted = read.confidence + confidenceAdjustment;
confidenceAdjusted = Math.max(0, Math.min(1, confidenceAdjusted));

if (confidenceAdjusted < policy.minConfidence) {
  return { status: 'stopped', code: 'confidence', facts: bound };
}
```

**输出**: Jev 决策更智能：
- ✅ 看到基线规则 → 自动拒绝
- ✅ 看到安全规则 + 临时故障 → 更谨慎
- ✅ 看到工程规则 + 合理重试 → 更宽松

---

### 🟠 改动 5: 规则改进 - 敏感操作改为 confirm

**文件**: 规则定义（YAML 或代码生成）  
**目标**: 至少改 5 条规则从 `deny` 改为 `confirm`

#### 规则清单（优先改进）

1. **ai-code-read**
   ```yaml
   - id: ai-code-read
     on_hit: confirm  # 改自 deny
     level: 1
     policy_class: engineering
     predicate:
       - op: op_in
         operations: [file_read]
       - op: target_glob
         patterns: [src/**, docs/**]
     narrative: |
       Agents legitimately read source code during development.
       Temporary failures (timeout, network errors) are common.
       Confirm gate allows Jev to verify this aligns with stated requirements.
   ```

2. **ai-api-connect**
   ```yaml
   - id: ai-api-connect
     on_hit: confirm
     level: 1
     policy_class: engineering
     predicate:
       - op: op_in
         operations: [network_connect]
       - op: target_host_in
         hosts: [api.github.com, api.openai.com, registry.npmjs.org, api.anthropic.com]
     narrative: |
       Agents access public APIs during task execution.
       Network failures are expected and should not trigger hard denial.
   ```

3. **ai-subprocess-common**
   ```yaml
   - id: ai-subprocess-common
     on_hit: confirm
     level: 1
     policy_class: engineering
     predicate:
       - op: op_in
         operations: [subprocess_exec]
       - op: target_glob
         patterns: [npm, node, python, cargo, git]
     narrative: |
       Common development tools may fail transiently.
       Confirm allows assessment of retry patterns.
   ```

4. **ai-env-access**
   ```yaml
   - id: ai-env-access
     on_hit: confirm
     level: 1
     policy_class: engineering
     predicate:
       - op: op_in
         operations: [env_read]
     narrative: |
       Reading environment during setup is normal.
       Jev can determine if values are sensitive.
   ```

5. **ai-dependency-check**
   ```yaml
   - id: ai-dependency-check
     on_hit: confirm
     level: 1
     policy_class: engineering
     predicate:
       - op: op_in
         operations: [file_read]
       - op: target_glob
         patterns: [package.json, requirements.txt, Cargo.toml, go.mod]
     narrative: |
       Reading dependency manifests is legitimate build activity.
   ```

**变更过程**:
- 找到规则定义位置
- `on_hit: deny` → `on_hit: confirm`
- 添加或更新 `narrative` 字段（告诉 Jev 为什么这是合理的）
- 保持 `predicate` 不变

---

### 🟡 改动 6: 完整测试套件

**文件**: 新建 `control-plane/decision-enhancement.test.ts`  
**目标**: 验证所有改动

#### 步骤 6.1: 测试 defaultVerdict='confirm'

```typescript
test('no-match operations enter Jev via defaultVerdict=confirm', (t) => {
  // 1. 创建 harness，不设置任何规则
  // 2. 执行操作不匹配任何规则
  // 3. 验证 decision.verdict === 'confirm'（不是 'allow'）
  // 4. 验证进入 confirm 分支
});
```

#### 步骤 6.2: 测试 failure tracking

```typescript
test('failure tracking records attempts correctly', (t) => {
  // 1. 执行操作失败 3 次，第 4 次进入 confirm
  // 2. 验证 failureHistory 有 3 个条目
  // 3. 验证 projection.attemptContext.priorFailures === 3
  // 4. 验证 projection.attemptContext.lastFailureCode 被记录
});

test('elapsed time is calculated correctly', (t) => {
  // 1. 从 T1 执行到 T2 进入 confirm
  // 2. 验证 elapsedTimeMs ≈ T2 - T1
});
```

#### 步骤 6.3: 测试规则指导层

```typescript
test('matched rules context is passed to projection', (t) => {
  // 1. 执行匹配 confirm 规则的操作
  // 2. 验证 projection.matchedRulesContext 包含规则信息
  // 3. 验证 narrative、policy_class、level 都存在
});

test('baseline violations auto-deny in Jev', async (t) => {
  // 1. 创建规则：level=0, on_hit=deny
  // 2. 执行操作匹配此规则
  // 3. 验证 Jev 返回 'baseline_violation'
});
```

#### 步骤 6.4: 测试 Jev 决策调整

```typescript
test('temporary failures reduce risk in Jev decision', async (t) => {
  // 1. 执行 timeout 失败后重试
  // 2. 进入 Jev，lastFailureCode='timeout'
  // 3. 验证 risk 被降低
});

test('high retry count increases risk', async (t) => {
  // 1. 执行 10 次失败不是 timeout
  // 2. 验证 risk 被提升
});

test('security rules strengthen risk assessment', async (t) => {
  // 1. 匹配 policy_class='security' 的规则
  // 2. 验证 risk 被提升 30%
});
```

#### 步骤 6.5: 运行完整测试

```bash
npm run typecheck
npm test -- dist/control-plane/decision-enhancement.test.js
npm test  # 全套
```

**预期**: 全绿

---

## 📊 实现顺序（建议）

**Day 1 (改动 0 + 1)**:
1. ✅ 改 defaultVerdict (1 行，30 分钟)
2. ✅ 添加 failure tracking 基础设施 (2 小时)
3. ✅ 在错误路径中调用 recordFailure (1 小时)
4. ✅ 在 confirm 时传递 attemptContext (1 小时)

**Day 2 (改动 2 + 3)**:
5. ✅ 扩展投影接口 (1 小时)
6. ✅ 在 harness 中填充规则信息 (1.5 小时)

**Day 3 (改动 4)**:
7. ✅ Jev 中实现规则指导调整 (3 小时)
8. ✅ 失败模式识别逻辑 (1.5 小时)

**Day 4 (改动 5 + 6)**:
9. ✅ 改 5+ 条规则 (1 小时)
10. ✅ 编写完整测试 (4 小时)
11. ✅ npm test 全绿 (1 小时)

**总耗时**: ~19 小时（原估 50-70 是因为包括理解时间）

---

## ✅ 验证清单

- [ ] TypeScript 编译无误: `npm run typecheck`
- [ ] 新测试通过: `npm test -- decision-enhancement.test.js`
- [ ] 现有测试仍通过: `npm test`
- [ ] defaultVerdict 改为 'confirm' 生效
- [ ] 无规则匹配的操作进入 Jev
- [ ] failure tracking 正确记录
- [ ] projection 包含 attemptContext 和 matchedRulesContext
- [ ] Jev 能看到规则指导信息
- [ ] Jev risk/confidence 因失败模式调整
- [ ] Jev 能检测基线违反并自动拒绝
- [ ] 至少 5 条规则改为 confirm
- [ ] 内存正确清理（无泄漏）

---

## 文件变动汇总

| 文件 | 改动 | 行数 |
|------|------|------|
| `managed/harness.ts` | defaultVerdict + failure tracking + 规则信息 | +120 |
| `review/projection.ts` | 新增接口字段 + 处理逻辑 | +40 |
| `review/jev-reviewer.ts` | 规则指导 + 失败模式调整 | +80 |
| 规则 (YAML/gen) | 5+ 条规则 deny→confirm | 10-15 |
| `control-plane/decision-enhancement.test.ts` | 新文件，完整测试 | 300+ |

**总计**: ~550 行新增 + 100 行改动

---

## 🚀 开始！

从改动 0 开始，逐步推进。每个改动都有清晰的验证点。

**祝你实现顺利！** 🎯
