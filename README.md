<h1 align="center">Project Amos</h1>

<p align="center">
  <strong>Agent Mandate &amp; Oversight System</strong><br>
  Stop praying your coding agent reads a 1,000-line <code>AGENTS.md</code> — and stop mashing Enter on 80 manual "Approve?" popups per session.
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <img src="docs/assets/amos-hero.svg" alt="Why Project Amos: Separate Human Governance from Agent Execution" width="100%">
</p>

> **If brittle prompt rules or approval fatigue sound all too familiar, please consider giving Project Amos a ⭐ Star on GitHub — it helps more builders discover and stress-test this direction.**

---

## Why Amos? (At a glance)

| Approach | Boundary enforcement | Approvals | Context overhead | Cross-tool &amp; audit |
| --- | --- | --- | --- | --- |
| **Monolithic `AGENTS.md`** | Relies on model goodwill; ignored when debugging goes off the rails | None until something breaks | Floods every turn with every rule | Copy-pasted markdown files per repo |
| **Manual "Approve?" popups** | Depends on a human reading every prompt carefully | Fatigue sets in fast; humans end up mashing Enter | Low | Ad-hoc per-session clicks, hard to trace |
| **Codex `Approve for me`** | Sandbox inside workspace; model reviews out-of-bounds calls | Model reviews escalated calls | Low | Limited to Codex CLI |
| **Project Amos** | **Rules run before the model**: `deny` blocks outright and no model can override it | **An isolated reviewer checks `confirm` actions once against your live request**; changing your request invalidates old grants | **Injects only task- and file-relevant conventions** instead of dumping the full playbook every turn | One local console for **Pi &amp; OpenCode**, with proposals, versions, rollback, and audit logs |

---

## What Amos gives you

Amos is a local governance and pre-execution gating system for AI coding agents that separates human policy control from agent execution:

- **Manage rules in one place**: curate global baselines and per-repo policies in a local console, simulate verdicts before publishing, and approve changes explicitly.
- **Gate actions before they run**: in managed mode, tool calls hit your rules first — `deny` blocks before execution, `confirm` is checked once against your live request, and `allow` runs with a journal entry.
- **Save context window**: engineering conventions are injected on demand for the active file and task, without altering hard rules.
- **Keep an honest trail**: sanitized audit logs and client receipts show what actually happened, explicitly flagging unsupported tools and opaque shells.

> **Current stage & security boundary**: **Harness-layer MVP**. Installed adapters start in observe-only `log-only` mode; pre-execution blocking turns on only when you enable `managed` mode on a project. Amos enforces at the client plugin layer without an OS sandbox and does not mediate every external side effect. See [Security Model](docs/security-model.md) and [Runtime Status](docs/go-no-go.md).

---

## Quick start

### 1. Install the control panel

Requires Node.js 26 and npm:

```bash
npm ci
npm run console
```

Open the printed `http://127.0.0.1:4310` URL (keep `127.0.0.1` rather than switching to `localhost`). Sign in with the token in `human.token`, or set a login password when prompted (Tauri-launched services authorize password setup automatically; token login always remains available).

State defaults to `${XDG_STATE_HOME:-$HOME/.local/state}/amos-governance`, holding `governance.sqlite`, `human.token`, and `agent.token` (`0600` owner-only—never paste tokens into chat or logs; one service instance per state directory). For custom ports, directories, or SSH tunnels, see [Local Governance](docs/local-governance.md).

The browser console is the primary supported path. To use a native window instead, build the optional desktop shell (requires the Rust toolchain):

```bash
npm run tauri:dev    # development
npm run tauri:build  # production bundles
```

Desktop bundles are unsigned preview builds and should not be redistributed until signing and notarization are configured. See [src-tauri/README.md](src-tauri/README.md).

### 2. Connect your harness

1. Open **Harness Detection** (`#/harnesses`) in the control panel.
2. Find **Pi** (also compatible with Oh My Pi) or **OpenCode** and click **Connect the Amos plugin**.
3. Review the preview: the dialog shows the exact file and content before writing, and existing conflicting files are never overwritten.
4. Reload your harness. The plugin starts in observe-only `log-only` mode; one install covers every project.
5. To turn on enforcement, publish a project and switch it to `managed` mode. The console shows each client's live sync status (`loaded` / `stale` / `never`).

After pulling new code or moving the checkout, run `npm ci && npm run build` and reopen the same dialog to update the plugin entry in place.

Guides: [Harness Discovery](docs/harness-discovery-usage.md) · [Configuration & Managed Startup](docs/configuration-one-shot.md) · [Pi Adapter Guide](docs/pi-adapter.md) · [Workflow Gate](docs/workflow-gate.md).

---

## Author and publish rules

1. **Pick a scope**: keep shared baseline rules in the built-in Global Project, and create workspace projects only where a repository needs extra rules.
2. **Edit UI or import YAML**: configure rules in the console (deny / confirm / log / advisory-only) or import a YAML policy file.
3. **Simulate first**: test drafts or published policies against preset tool calls without running real tools.
4. **Approve & publish**: submit a proposal, inspect the diff, and publish to update the project workspace files.
5. **Operate versions & audit**: inspect version history, export YAML/JSON, create rollback proposals, or browse audit and observation logs.

### Let your coding agent help with `amos-skill`

Instead of writing YAML by hand, point your coding agent at [`amos-skill`](https://github.com/g2nnyS/amos-skill) (install it in your client's skills folder or have the agent read its `SKILL.md`):

1. Your agent inspects the active schema and existing baseline, then drafts a complete policy YAML.
2. It validates the draft and runs simulation checks on matching and non-matching actions to catch false positives early.
3. With your permission, it submits a proposal using `agent.token`; **final approval and publication always stay with a human in the console.**

Details & API contracts: [Local Governance](docs/local-governance.md) · [Console README](web/README.md) · [`amos-skill`](https://github.com/g2nnyS/amos-skill).

---

## Verify the checkout

Run the same checks as CI from the repository root:

```bash
npm ci
npm run typecheck
npm test
```

Optional browser acceptance test:

```bash
npm run e2e:smoke   # requires a local Chromium executable
```

---

## Integrate into your own harness

Amos is a **Runtime Authorization & Governance Layer** with three delivery surfaces: the zero-code host adapters (Pi / OpenCode, used above), a host-agnostic **Core SDK** for runtimes you own, and the optional control plane. See [Delivery Layers & Core SDK boundary](docs/delivery-layers.md).

To wire Amos gating, Jev review, and dynamic guidance into a custom agent harness, follow the five-step contract used by the built-in Pi and OpenCode adapters:

1. Read `.pi/amos.managed.json` and `.pi/activation.json` from the workspace, failing closed on invalid files.
2. Normalize tool calls into `{ tool, operation, target }` before execution, strip sensitive payloads, and block unmodeled tools/opaque shells in `managed` mode.
3. Evaluate rules before execution (`log-only` records verdicts; `managed` blocks `deny`, routes `confirm` to Jev bound to the live requirement version, and journals outcomes).
4. Inject `<amos-guidance>` conventions on demand without ever altering hard-rule verdicts.
5. Write `.pi/runtime.<harness>.json` receipts and register your harness in console discovery.

See the full API, file formats, and exported symbols in [Harness Integration Guide](docs/harness-integration.md).

---

## Command reference

| Command | Purpose |
| --- | --- |
| `npm run console` | Build backend and console, then serve |
| `npm run console:serve` | Serve an existing build |
| `npm run service` | Build and serve API only |
| `npm run build` | Compile backend and console |
| `npm run typecheck` | Typecheck backend and console |
| `npm test` | Build and run all tests |
| `npm run e2e:smoke` | Optional real-browser acceptance run |
| `npm run tauri:dev` | Start the desktop app in development |
| `npm run tauri:build` | Build desktop bundles |

---

## Documentation

- **Using Amos & authoring rules**: [Local Governance](docs/local-governance.md) · [Console README](web/README.md) · [Harness Discovery](docs/harness-discovery-usage.md) · [`amos-skill`](https://github.com/g2nnyS/amos-skill)
- **Adapters & custom integration**: [Harness Integration Guide](docs/harness-integration.md) · [Configuration & Managed Startup](docs/configuration-one-shot.md) · [Pi Adapter Guide](docs/pi-adapter.md) · [OpenCode V2 Seam Notes](spike/README.md) · [Workflow Gate](docs/workflow-gate.md) · [Jev Integration](docs/jev-integration.md)
- **Status and safety**: [Security Model](docs/security-model.md) · [Runtime Status](docs/go-no-go.md) · [Decisions](docs/decisions.md) · [Delivery Layers & Core SDK](docs/delivery-layers.md)
- **Architecture and decisions**: [Product Scope](docs/product-design.md) · [Project Activation](docs/project-activation.md) · [Documentation Index](docs/README.md)
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md)

---

## Inspiration & Support

Inspired by Katelyn Lesse's writing on the engineering challenges of multi-agent systems and the wide-open problem space of agent authorization. If Project Amos resonates with you, consider giving it a ⭐ Star or sharing your use case in Issues.

Licensed under the [Apache License, Version 2.0](LICENSE).
