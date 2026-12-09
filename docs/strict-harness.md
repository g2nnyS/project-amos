# Restricted strict Harness

Status: **experimental, controlled Pi SDK entrypoint; staged memory workspace only.**
The ordinary Pi/OpenCode plugins remain Stage A observers with optional engineering
guardrails. Installing a plugin or setting `mode: "strict"` does not turn them into a
trusted execution boundary.

## Boundary

The adversary controls model output, tool names and arguments, and imported file text.
The controlled host exposes only a closed structured tool set operating on private
in-memory string files. Shell, MCP, extensions, native filesystem executors, generated
code, and automatic change application are absent. Symlinks, hard links, mounts, and
native paths never reach the host. Audit is mandatory, policy is pinned, and advisory
text cannot alter an execution decision or a staged result.

The implementation is `strict/runtime.ts` and the controlled Pi entrypoint is
`adapters/pi/strict.ts`; their tests are authoritative for the tool subset, budgets, and
fail-closed behavior.

## Applying changes

`changes()` returns a host-only change plan. No tool applies that plan to disk, runs
tests, installs packages, loads generated code, or restarts a Harness. Exporting or
applying the plan is an explicit human/host operation outside this restricted session.
Do not automatically execute or trust generated code because it passed this gate.

This restriction is intentional: adding arbitrary Shell or native filesystem writes
would require a new boundary design and adversarial evidence, not another allowlist
entry. Human operations outside the Harness are outside the declared protection scope.

## Unsupported entrypoints

- The ordinary Pi extension rejects explicit strict requests by blocking its tool and
  user-shell paths with `amos_strict_requires_controlled_host`.
- The OpenCode Promise plugin rejects strict setup. A rejected plugin load is not proof
  that the whole OpenCode service stopped; use no strict-safety claim for that host.
- Disabling an ordinary plugin does not disable this controlled host: it is a separate
  programmatic entrypoint, not a plugin discovered from the project.

## Verification and limits

Focused tests must establish that denied requests produce no staged changes or read
disclosure, and that the controlled Pi session cannot reach native tools or discover
hostile project resources. Unit tests alone do not establish host/OS isolation.

The repository's wider runtime-enforcement NO-GO remains in force. Native disk mutation,
Shell/network mediation, durable authenticated approvals, tamper-resistant audit, trusted
control-plane deployment, and strict OpenCode integration are not provided by this pass.
Security-sensitive changes still require human review before merge or deployment.
