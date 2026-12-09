# Engineering workflow gate

Status: **opt-in workflow guardrail, not a security boundary.** It is separate from the
security adapters' Stage A `log-only` mode. Enabling it may block a dangerous shell
command or hold work for engineering review; that does not turn Amos into complete
mediation or a trusted execution boundary.

## What it guarantees

The executable behavior lives in `workflow/`, `adapters/*/workflow-gate.test.ts`,
`injector/`, and `review/engineering-review.ts`. The gate:

- selects advisory engineering rules from the session-pinned snapshot;
- assesses a closed subset of shell commands before execution and fails toward
  confirmation or denial for unknown syntax, shells, prefixes, and command forms;
- runs fixed local change checks when completion review is enabled;
- optionally sends a filtered diff to Jev for advisory engineering review;
- optionally compares a model-authored shell action with the harness-captured human
  requirement, and may only tighten the deterministic verdict;
- never logs shell command text, file contents, credentials, or the raw diff.

It runs only behind a harness seam that can actually stop or tighten the call. A
completion review can request one repair continuation and is advisory (soft-block);
`experimental.idle` is an experimental OpenCode API. Branch protection and CI remain
the merge authority.

The root `opencode.jsonc` keeps `workflowGate.shellGate` enabled and
`workflowGate.enabled` false by default; `check/config-invariants.test.ts` enforces
that shape. Configuration validation and defaults live in `workflow/config.ts`.

## Explicit non-guarantees

- The shell classifier is deliberately a closed subset. Expansions, substitutions,
  globs, braces, heredocs, compound syntax, `cd`, assignments, PowerShell, custom shells,
  and non-empty shell command prefixes are opaque and fail toward confirmation/denial.
- Redirect containment is lexical; there is no symlink, hard-link, bind-mount, or TOCTOU
  protection.
- Safe git/npm entries still trust repository configuration and package scripts. Running
  repository scripts can execute project-defined code by design.
- Disabled extensions, alternate harness entry points, `pi.exec`, extension code, MCP
  tools, and a compromised harness remain outside this gate.
- Jev is a probabilistic semantic sensor. A "pass" is not proof of correctness or safety
  and does not authorize merge or release.
