# Integrate Amos into Your Own Harness

If you are building or maintaining an agent harness and want to integrate Amos's governance snapshots, pre-execution gating, and dynamic `<amos-guidance>` injection directly, follow the same five-step contract used by the built-in Pi (`adapters/pi/`) and OpenCode V2 (`adapters/opencode-v2/`) adapters.

## 1. Load the Console-Published Workspace Artifacts

In the target project's workspace root, load the two files written by the governance console on publication:

- **Host projection (`<workspace>/.pi/amos.managed.json`)**: call `readHostProjection(workspace)` from `adapters/shared/host-projection.ts`. When no local projection exists, it may compile the control plane's workspace-independent `global-fallback.json` (`amos-global-fallback`) for this workspace and return the same projection shape. It validates the `amos-managed-host-projection` v2 contract via descriptor checks (`O_NOFOLLOW`) and returns `{ status: 'ready', projection }` with:
  - `harness`: `{ enabled, mode: 'log-only' | 'managed', advisoryInjection }`
  - `activation`: `{ snapshotPath, projectId }`
  - `managed` review settings, `workflowGate`, and `configDigest`
  - If `status === 'error'`, **fail closed** rather than falling back to unverified config.
- **Activation snapshot (`<workspace>/.pi/activation.json`)**: call `loadActivationRuntime({ snapshotPath, projectId, workspace })` (`adapters/shared/activation-guidance.ts`) or `createActivationRuntime(snapshot, { projectId, workspace })` (`activation/runtime.ts`). It verifies the `amos-unified-rule-catalog` v2 digests and project/workspace identity, returning an immutable `ActivationRuntime` that exposes both `runtime.execution('runtime')` and `runtime.injectorSession(now)`.

## 2. Normalize Tool Events into Closed Action Envelopes

Before a tool runs, translate your harness's native tool payload into the closed 3-field action `{ tool, operation, target }` (see `adapters/pi/normalize.ts` and `adapters/opencode-v2/normalize.ts`):

- Map operations to the canonical vocabulary: `file_read`, `file_write`, `file_search`, `file_list` (plus `file_mkdir` / `file_delete` if your host mediates directory/delete operations).
- Normalize file targets to lexical absolute paths within the session workspace; never include file contents, shell command text, URL secret values, or raw prompts in the action envelope or audit log.
- For unsupported tools, opaque shell commands (`shell_input`), or unparseable payloads:
  - In `log-only` mode, emit an explicit coverage record (`not_evaluated`, `unknown_payload`, or `parse_error`).
  - In `managed` mode, block them — never treat an unevaluated tool as an implicit `allow`.

## 3. Wire Pre-Execution Evaluation and the Managed Gate

- **In `log-only` mode**: evaluate `runtime.execution('runtime').rules` with `evaluatePolicy(action, rules, { now })` (`engine/engine.ts`) or `createLogOnlyRecorder` (`adapters/shared/log-only.ts`), and append the sanitized decision record to your JSONL log without interrupting the tool call.
- **In `managed` mode**: create a gate with `createHarnessGate` (`managed/harness.ts`), passing the verified `ActivationRuntime`, an `auditPath` outside the workspace, a versioned requirement registry (`createRequirementRegistry` in `decision/requirement-registry.ts`), and the Jev managed reviewer (`createJevManagedReviewer` in `review/jev-reviewer.ts`):
  - **Pre-tool hook**: call `const decision = await gate.preCall({ callId, action })`.
    - `deny` (or any engine, snapshot, or requirement state error) returns `{ action: 'block' }` before the tool executes.
    - `confirm` holds execution, builds a minimal bounded projection (`tool`, `operation`, workspace-relative `target`, matched rule IDs, requirement digest), invokes the Jev reviewer, verifies the response against the active `ReviewerPolicy` and requirement version, and consumes a single-use HMAC grant before returning `{ action: 'allow' }`.
    - `allow` writes the authorization journal entry first (`host/journal.ts`) and returns `{ action: 'allow' }`.
  - **Post-tool hook**: call `gate.recordResult(callId, 'executed' | 'failed' | 'cancelled')` so the audit journal pairs every authorized call with its outcome.
  - **User prompt hook**: capture the human prompt into `RequirementRegistry` from the trusted user-input channel only (never from tool outputs or model text); a requirement update bumps the version and automatically invalidates in-flight reviews and unconsumed grants.

## 4. Inject Session-Pinned `<amos-guidance>` Blocks

When `harness.advisoryInjection` is enabled, create one injector session per harness session via `const injector = runtime.injectorSession(now)` (`activation/injector.ts`, `injector/session.ts`):

- **On user turns**: select active conventions using prompt tokens, task tags, and active path hints, render the bounded XML block (`<amos-guidance policy="..." digest="..." mode="advisory">`), append it to the system or turn context, and call `commit` once emitted so rules are deduplicated across the session.
- **On write/edit tool calls**: derive the target path's area and attach path-matched conventions to the tool result or next turn context.
- **Preserve non-interference**: advisory selection, prompt tokens, and character budgets must never filter `runtime.execution('runtime')` or alter a gate verdict; if injection fails, log or drop the advisory block and keep enforcement unchanged.

## 5. Write the Runtime Receipt and Register Harness Discovery

- **Runtime receipt (`<workspace>/.pi/runtime.<harness>.json`)**: when the snapshot loads and when tool calls are evaluated, atomically write a v2 receipt (`format: "amos-harness-runtime"`, `version: 2`, `projectId`, `activationDigest`, `epoch`, `policyVersion`, `configDigest`, `harness`, `mode: "enforcing" | "log-only" | "disabled"`, `loadedAt`, `lastToolAt`; see `control-plane/runtime-status.ts`). The console reads this receipt to report whether the harness has loaded the current policy and configuration.
- **Console detection & one-click install**: to list your harness in `#/harnesses`, add its binary probe and plugin marker check to `control-plane/harness-discovery.ts`, and add its idempotent user-level config installer to `control-plane/harness-plugin-install.ts`.
