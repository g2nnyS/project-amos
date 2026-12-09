# Security model and current guarantees

Status: **limited Harness-layer MVP implemented; general runtime enforcement and OS
isolation remain unavailable.** The default adapters remain log-only; the Pi
`managed.enabled` path is an explicit opt-in Harness-layer gate. The managed
`confirm` reviewer is Jev (`review/jev-reviewer.ts`). This document separates
guarantees implemented in the repository from the deployment architecture
required before `deny` or `confirm` can be described as a general security boundary.

## Threat model

Protected assets include credentials, files outside an approved workspace, network
destinations, release credentials, policy files, and audit records.

The relevant adversary controls an agent's prompts, tool inputs, and any code it can
execute inside its assigned sandbox. It may use symlinks, path races, unknown tools,
shell, patches, or alternate harness entry points. It may attempt to inject text into
review surfaces or make a probabilistic classifier return an unsafe answer.

Out of scope: a compromised kernel, a compromised supervisor, host root, a malicious
human approver, and hardware compromise.

## Current guarantees

The executable tests are the authoritative description of each behavior.

- The engine is pure, uses an injected clock, fails closed, and applies
  `deny > confirm > log > allow`; only `predicate`, `on_hit`, and `ttl` select a
  verdict. See `engine/engine.test.ts`.
- The managed Pi path intercepts normalized `tool_call`s: deterministic deny blocks,
  confirm stops for Jev plus a one-use grant, and `tool_result` records execution.
  Jev cannot lift a deny or widen scope. See `managed/harness-requirement.test.ts` and
  `review/jev-reviewer.test.ts`.
- Execution and advisory injection consume the same verified activation snapshot;
  failed replacement retains the last good snapshot, and initial failure is
  fail-closed. See `activation/store.test.ts` and `activation/compiler.test.ts`.
- Audit records and projections omit raw file contents, command text, requirement
  text, URL secret values, and hostile payloads. See `storage/audit-review.test.ts`
  and `decision/combine.test.ts`.
- The workflow gate is a separate engineering guardrail; it is not a security
  boundary. See [workflow-gate.md](workflow-gate.md).

These are same-UID Harness-layer guarantees for the normalized tools actually
mediated. They do not add an OS sandbox, complete mediation, or tamper-proof audit.

## Not yet guaranteed

The following remain open until a separate enforcement milestone:

- Complete mediation. Harness flags, extensions, shell, and unregistered tools can
  bypass a plugin hook.
- Separation between the agent and the policy/audit trust root. Files in the project
  workspace are writable by the same execution domain.
- Execution-time filesystem identity. Lexical normalization does not resolve symlinks,
  bind mounts, hard links, or check/use races.
- Tamper-resistant audit. Appending JSONL is not an immutability or remote-retention
  guarantee.
- One-time HMAC authorization bound to the exact action, session, snapshot/epoch,
  requirement version and expiry. The managed path implements this for the
  normalized tools it mediates; it is a same-UID Harness-layer gate without OS
  isolation or complete mediation.
- A real OS sandbox or trusted mediator that performs side effects on the agent's
  behalf.

Until those are implemented and adversarially tested, the product must be described
as a policy-matching and observation prototype, not a hard security boundary.

The standalone [local governance console](local-governance.md) adds persistent rule
proposals, capability-authenticated human governance review, and atomic version
publication. These are not runtime action approvals: publishing does not change
harness configuration, enable adapter enforcement, or establish a separate OS
trust domain. Same-UID processes can still access its credentials and database.

## Target shape: Approve for me

The target security shape is the Codex Approve for me trio, not a plugin mode
and not a stronger claim than that product makes. A host sandbox stops a
boundary crossing first. `on-request` means in-sandbox work proceeds and a
crossing waits. A separate reviewer (Jev on the current managed path) may approve
or deny only that stopped confirm-class escalation. The reviewer cannot expand the
writable root, enable network, weaken a protected path, or lift a `deny`. Level 0
denies are not eligible. Humans edit rules through the existing multi-dimensional
table; the agent cannot publish them. Engineering guardrails and advisory injection
stay outside this trio.

The 2026-11-02 [Product Design](product-design.md) makes protected-service-owned
SQLite the sole Amos configuration authority at the GUI stage. A shared project
activation snapshot feeds enforcement and narrative injection; temporary tightening
requires a trusted publisher, human preauthorization, finite TTL and immutable epochs.
Neither the GUI nor SQLite alone supplies isolation. The current YAML/JSON loaders,
shared advisory seed and same-domain JSONL remain unchanged. Current implemented
state and boundaries are in [Decisions](decisions.md) and
[Runtime Status](go-no-go.md).

This shape is not implemented. Ordinary adapters remain log-only; the managed
path adds a Jev reviewer and a one-use grant without OS isolation, and the
`decision/` sensor path may only tighten. Aligning the target does not pass the
enforcement gate.

## Required enforcement architecture

### Restricted staging profile

The experimental controlled Pi host described in [strict-harness.md](strict-harness.md)
uses a smaller execution domain: its only model tools operate on private in-memory
string files, not native paths. Shell, MCP, extensions, native filesystem executors,
and automatic change application are absent. Mandatory audit, pinned policy, and a
closed dispatcher protect that virtual domain. Its guarantees must not be generalized
to the ordinary plugins or to native filesystem/OS enforcement. The requirements below
still apply before expanding to that broader execution domain.

1. A trusted supervisor outside the agent's writable domain loads policy from a
   protected location, owns credentials, and writes audit records.
2. A complete action envelope is produced at the execution boundary. Unsupported or
   incomplete actions are denied, not guessed.
3. Filesystem and network operations are executed through an OS sandbox or protected
   mediator using real object identity. A preflight `realpath()` check is insufficient.
4. Approvals bind the action digest, policy snapshot/epoch, session, expiry, and
   one-time use, with revalidation immediately before execution. The target reviewer
   may resolve an eligible stopped request; without a valid reviewer/human protocol,
   confirm stays stopped. Today's engineering gate still requires its supported UI.
5. Policy and audit storage use a separate OS identity or remote trust anchor. A local
   hash chain without an external anchor only detects accidental edits.
6. Adversarial integration tests cover symlinks, TOCTOU, hard links, shell escapes,
   unknown tools, disabled extensions, policy modification, approval substitution, and
   audit tampering.
7. The protected publisher authenticates SQLite configuration versions and shared
   activation projections; the agent cannot modify the DB, WAL, backups or generated
   native configuration. TTL, rollout and language-check evidence cannot be forged by
   changing project files or by naming a rule in a prompt. Durable audit acknowledgement
   precedes effects; outcome receipts remain distinct from authorization records.

## Policy dimensions

`policy_class` separates security policy from engineering policy. `dimension` identifies
the concrete asset or discipline. `enforcement` records the intended mechanism:

- `runtime` for execution-time policy;
- `ci` for repository checks such as branch naming, tests, and secure coding rules;
- `server` for Git-host or infrastructure controls such as protected branches;
- `advisory` for guidance that is not mechanically enforced.

Branch naming and commit style belong to `engineering`/`delivery` and are enforced in
CI. Protected branches, force-push prevention, secret scanning, and signed releases
belong to security and must be enforced by the Git host or another authority outside
the agent. A branch name is metadata, never an authorization decision.

## Decision-model integration

A probabilistic decision model such as Jev may supply typed semantic facts (intent,
sensitivity, reversibility, risk). It must not own policy or execute actions. The
deterministic engine remains authoritative, the model may only tighten a verdict, and
model failure or low confidence must fail closed when the policy requires an
assessment. The `decision/` sensor path cannot approve a `confirm`; the managed
`confirm` reviewer is `review/jev-reviewer.ts`, which approves at most one stopped
request inside the preapproved policy ceiling. See [jev-integration.md](jev-integration.md).
