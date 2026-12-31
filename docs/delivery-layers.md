# Delivery layers and Core SDK boundary

Status: **current**. This document defines the product framing and the enforced
module boundary. It does not change runtime semantics; `decisions.md` and
`go-no-go.md` still govern what is implemented.

## Positioning

Amos is a **Runtime Authorization & Governance Layer**: it governs what an agent
is allowed to do *before* the tool call executes. It is not a framework that an
agent must be rewritten into, and it is not a sandbox.

Three delivery surfaces solve the same problem for different adopters:

| Layer | Who it is for | What it is | Current state |
| --- | --- | --- | --- |
| **Amos Core SDK** | Teams embedding governance in their own agent runtime | A TypeScript microkernel: L1 deterministic gate (`engine/`), L2 bounded judgment (`decision/`, `review/`), L3 integrity/one-shot contracts (`review/authority.ts`, `decision/grant.ts`, `storage/snapshot.ts`) | **Implemented**, importable, but not yet published as a separately versioned package |
| **Zero-code integration** | Anyone running an existing agent | Host adapters that gate calls without touching agent source: Pi (`adapters/pi/`), OpenCode V2 (`adapters/opencode-v2/`), and the shared normalization/audit layer (`adapters/shared/`) | **Pi and OpenCode adapters implemented**; MCP proxy and credential-broker wrappers are **planned, not implemented** |
| **Control plane** | Teams that need centralized audit, versioned policy, real human approval | Node service + Vue console: proposals, versions, rollback, publication, harness discovery (`control-plane/`, `web/`, `src-tauri/`) | **Implemented** (local, single-host) |

The point of the split is that adopting Amos never requires editing agent source,
and never requires running the console. Pick a host adapter for the fast path;
drop to the Core SDK only when you own the runtime.

## What "Core SDK" means in this repository

The boundary is not a new package yet; it is an enforced dependency contract
(tested in `check/core-boundary.test.ts`). The microkernel must stay host- and
product-agnostic:

1. **Kernel may not depend on adapters or product surfaces.** No production
   module outside `adapters/` may import `adapters/*`, `control-plane/*`,
   `web/*`, `src-tauri/*`, `managed/live-probe.ts`, or the `@earendil-works/*`
   host SDK. The kernel cannot know what Pi or the console are.
2. **Kernel gets no ambient I/O.** `engine/` stays a pure function over an
   injected clock (already enforced). `decision/`, `review/`, `storage/` may use
   `node:crypto`, `node:fs`, and `node:path`, but must not read `process.env`,
   import the host SDK, or open sockets. Everything a host must supply travels
   through explicit options.
3. **Evidence structures are the SDK's public contract.** `storage/jsonl.ts`
   (audit entry v2), `host/journal.ts` (authorization/result entries),
   `review/projection.ts` (bounded review projection), and
   `decision/types.ts` (typed facts) are the frozen surface. Changing a field
   there is a breaking SDK change, not an internal edit.
4. **Capabilities are declared, not assumed.** Each adapter advertises what it
   can actually mediate (`adapters/shared/runtime-report.ts`); an adopter reads
   that instead of inferring enforcement from configuration.

Anything that needs a host-specific fact belongs in the adapter, not the kernel.
The one accepted kernel→product edge is the `managed/live-probe.ts` test harness,
which is why the boundary test names it as an exception.

## What this framing does not claim

- Not an OS sandbox, not complete mediation, not tamper-proof audit. See
  [`go-no-go.md`](go-no-go.md) and [`security-model.md`](security-model.md).
- Default adapters remain `log-only`; `managed` is explicit opt-in.
- The Core SDK is a source-level boundary today. Publishing a versioned package
  (export map, semver on the evidence types above) is a follow-up, not done.
- **Planned, not implemented**: MCP interceptor proxy, delegation/credential
  broker (E2B-style), and any transport that would let a non-Pi host inherit
  the managed gate without a native adapter. These are roadmap items and must
  not be described as available.
