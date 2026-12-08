# P1: project activation and shared projections

Status: implemented in `activation/` and wired to the governance console
(`control-plane/activation.ts`) and adapters (`adapters/shared/activation-guidance.ts`,
Pi `managed.enabled`, OpenCode explicit managed path). Publication writes
`<workspace>/.pi/activation.json` (`amos-unified-rule-catalog` v2) with both the
enforcement and advisory projections. Ordinary adapters remain Stage A `log-only`
by default, and overall runtime security remains NO-GO (not an OS sandbox). See
[Current decisions](decisions.md) and [Configuration & Managed Startup](configuration-one-shot.md).

The product direction is human-maintained rules and bounds, with system decisions
and an independent reviewer where needed rather than routine human action
approvals. This prerequisite slice gives that future host one explicit project
activation set. It does not implement the reviewer before an execution boundary.

## Contract

One activation snapshot feeds enforcement and advisory injection; the payloads are
distinct but share identity, version, and digest. The compiler validates the closed
schema, binds identity and version, and derives the runtime/execution views.
`activation/store.ts` retains last-good state on a failed replacement and fails
closed on initial failure. `activation/compiler.test.ts` and
`activation/store.test.ts` are the executable contract.

Legacy snapshot archives, their digest formula and JSONL formats are not changed.
No new fields are added to the strict rule/action schemas. Required integration
checks remain `npm run typecheck` and `npm test` from the worktree root.

The next execution slice is a real host boundary: first demonstrate that a
stopped request has no side effects without any reviewer. Only then can a
separate security reviewer consume a bound, stopped confirm request. This module
and its passing tests are not evidence that that boundary already exists.
