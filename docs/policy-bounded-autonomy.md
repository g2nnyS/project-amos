# Policy-Bounded Autonomy

Target: **Human-governed. Machine-enforced. Agent-autonomous.**

This document adopts the proposal to remove routine human operation approvals,
without giving a probabilistic reviewer policy or execution authority. It is a
target and bounded implementation contract, not a claim that the complete product
is enforced. Existing Pi/OpenCode security adapters remain Stage A `log-only`.

The current pass implements a **standalone, explicitly bootstrapped prototype**:
capability/delegation checks, four-state deterministic decisions, a persistent
single-parent journal, and one Linux descriptor-bound file-create executor. This
is a narrow part of Phase 1, not completion of all authorization infrastructure,
host integration or long-running unattended autonomy. The executable contract is
`autonomy/contracts.ts`, `autonomy/runtime-manifest.ts`, `autonomy/journal.ts`, and
their tests.

## Required next-delivery completion gate

The requested next delivery is **working Jev-assisted automatic authorization
and enforcing adapter execution**, not another declaration that the standalone
file-create prototype is the complete product. It must establish all of:

- A real stopped, preauthorized confirm-class request can receive bounded Jev
  signals and execute once after deterministic revalidation. A deny cannot be
  overridden; unavailable, stale or insufficient review stays stopped without
  opening a routine human approval dialog.
- Supported adapter tools perform useful real work through the managed host;
  neither a log-only recorder nor rejecting every tool satisfies this gate.
  Native tools, direct shell, plugins/MCP, delegation and alternative execution
  routes must be mediated or made unavailable by the actual host boundary.
- Reviewer attempts, outcomes and execution consumption have durable, bound
  evidence; concurrency, expiry, revocation and crash recovery cannot manufacture
  an extra approval, retry or execution.
- Live adapter and real side-effect/bypass probes demonstrate the claimed
  coverage. Missing host capabilities cannot be hidden behind an enforcement
  configuration flag or described as implemented.

This section is the next delivery's acceptance criterion, not a claim that the
current implementation already passes it. The separate engineering sensor and
advisory injection retain their existing roles.

## 1. Three responsibilities

| Plane | Authority | Not its job |
| --- | --- | --- |
| Governance | Humans maintain rules, architecture/engineering standards, capability bounds, risk budgets and preauthorization | A synchronous queue of routine tool approvals |
| Authorization | Trusted code intersects valid capabilities, delegation, active rules, evidence, budgets and host capabilities | Treating a model score or a rule no-match as a permission grant |
| Decision assistance | An independently scoped, replaceable reviewer supplies structured signals about an already eligible stopped request | Expanding scope, publishing rules, bypassing deny, executing tools or changing thresholds |

The Harness constructs identity-bound actions, enforces the authorization result,
and records the actual execution outcome. Authentication comes from its trusted
integration; natural-language identity claims are not credentials.

Rules describe restrictions and requirements. A capability describes authority.
An action needs both valid authority and compliance with all applicable rules.
The absence of a matching deny does not create a capability.

## 6. Reviewer and workflow work comes later

Jev should be replaceable behind a versioned `DecisionReviewer` contract once the
host boundary and stopped escalation protocol are established. The existing
engineering Jev sensor remains tighten-only and is not repurposed as this reviewer.

Review eligibility, limits, model/version allowlists, evidence freshness and
thresholds come from governance. Reviewer probabilities are not calibrated safety
probabilities by definition. A model/version change requires revalidating the
relevant calibration evidence. Failure, injection-tainted evidence, stale inputs,
conflicting outputs or low confidence cannot become approval.

Deterministically authorized routine operations must not depend on reviewer
availability. A required review failure stays stopped without a routine human
fallback or unlimited retry. The reviewer receives minimal permitted structured
context, not automatically the complete conversation or workspace. Requirement
text egress still needs an explicitly allowed trusted frame.

Workflow authority later needs atomic cross-session/Agent budget reservation,
settlement and revocation. Independent legal operations may still violate an
aggregate bound; the current per-operation limit does not solve that. Temporary
tightening remains a trusted publisher action under prior human authorization,
with finite TTL and no automatic permanent conversion. Agents and reviewers do
not publish rules or remove baseline infrastructure protections.

Existing dynamic norms and engineering guardrails remain in place throughout.
Architecture/engineering taste remains advisory and evidence-driven unless a
reliable, non-bypassable check exists. No new predicate or speculative language
analysis fields are inserted into the old strict schemas.

## 7. Evidence and staged delivery

This pass must establish, rather than assume:

- authorization and execution are separate, and a deny or unavailable capability
  produces no side effect;
- journal evidence is durable and single-parent, and crash recovery cannot replay
  an authorization;
- the executor is descriptor-bound to the declared root and cannot follow links,
  escape the root, or write outside its manifest;
- budgets, TTL, delegation, and capability attenuation are enforced by trusted
  code, not by caller claims.

Compare human review, deterministic-plus-human, deterministic-plus-Jev, and
layered-review variants using identical tasks, authority, risk budgets and
environments. Pre-register risk-specific thresholds before experiments. Measure
human interruptions/time, task throughput and unattended completion **alongside**
false allows and their severity, false denies, actual unauthorized effects,
delegation/budget abuse, failure behavior, latency and total model/maintenance
cost. Auto-approval rate alone is not a success metric.

Pure tests, a model's explanation and one sandbox startup are not substitutes for
real side-effect and adversarial probes. Current implementation coverage and exact
verification commands must be reported separately from this target contract.
