# Documentation index

`AGENTS.md` is the only auto-loaded instruction file. This index is the
allow-list of specifications an agent may read on demand. Anything not listed
here is not a current specification.

| Document | Status | Purpose |
| --- | --- | --- |
| [decisions.md](decisions.md) | current | Implemented semantics, boundaries, and open NO-GO state. |
| [delivery-layers.md](delivery-layers.md) | current | Delivery surfaces (Core SDK / zero-code adapters / control plane) and the enforced module boundary. |
| [go-no-go.md](go-no-go.md) | current | Current runtime stage and what must not be claimed. |
| [security-model.md](security-model.md) | current | Threat model, guarantees, and explicit non-guarantees. |
| [workflow-gate.md](workflow-gate.md) | current | Engineering shell gate, requirement assessment, and advisory injection. |
| [jev-integration.md](jev-integration.md) | current | Jev sensor boundary, requirement lifecycle, and egress rules. |
| [strict-harness.md](strict-harness.md) | current | Memory-only strict host boundary and unsupported entrypoints. |
| [policy-bounded-autonomy.md](policy-bounded-autonomy.md) | current | Bounded autonomy contract and its declared limits. |
| [project-activation.md](project-activation.md) | current | Activation snapshot compilation, identity binding, and last-good state. |
| [supervisor-core.md](supervisor-core.md) | current | Process-local supervisor fences and trust assumptions. |
| [product-design.md](product-design.md) | current | Product target; implemented state is governed by decisions and go-no-go. |
| [configuration-one-shot.md](configuration-one-shot.md) | human | Operator configuration and managed startup guide. |
| [local-governance.md](local-governance.md) | human | Console installation, data layout, API, and recovery guide. |
| [pi-adapter.md](pi-adapter.md) | human | Pi adapter setup and observed behavior. |
| [harness-integration.md](harness-integration.md) | human | Contract for wiring Amos into another harness. |
| [harness-discovery-usage.md](harness-discovery-usage.md) | human | Console harness discovery and plugin installation guide. |
| [cryptography-guide.md](cryptography-guide.md) | human | Comparison of snapshot signing algorithms. |
| [rsa4096-signing.md](rsa4096-signing.md) | human | RSA-4096 signing examples and key management notes. |
| [improvements-production-ready.md](improvements-production-ready.md) | human | Proposed snapshot and Jev audit improvements, not a release decision. |
| [implementation-summary.md](implementation-summary.md) | human | Implementation notes on signing and audit trails; go-no-go.md governs readiness. |
| [instruction-audit.md](instruction-audit.md) | historical | Instruction inventory, enforcement conversion, and ablation evidence. |

## Reading budget

- Start from `AGENTS.md`; read a current specification only when the task
  changes or depends on that boundary.
- `human` documents are operator guides. Do not treat them as agent policy.
- Historical verification logs, completion reports, ADRs, and old plans are not
  retained; current semantics live in the `current` documents and executable
  tests. Use `git log` when history is genuinely needed.
