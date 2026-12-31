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
| **Project Amos** | **Rules gate supported tool calls in managed mode**: `deny` blocks and the reviewer cannot override it | **A separately configured reviewer evaluates eligible `confirm` actions against your live request**; changing your request invalidates old grants | **Injects only task- and file-relevant conventions** instead of dumping the full playbook every turn | One local console for **Pi &amp; OpenCode**, with proposals, versions, rollback, and audit logs |

---

## What Amos gives you

Amos is a local governance and pre-execution gating system for AI coding agents that separates human policy control from agent execution:

- **Manage rules in one place**: curate global baselines and per-repo policies in a local console, simulate verdicts before publishing, and approve changes explicitly.
- **Gate actions before they run**: in managed mode, supported, normalized tool calls hit your rules first — `deny` blocks before execution, eligible `confirm` calls are checked against your live request, and explicitly permitted actions produce execution records.
- **Save context window**: engineering conventions are injected on demand for the active file and task, without altering hard rules.
- **Keep an honest trail**: sanitized audit logs and client receipts show what actually happened, explicitly flagging unsupported tools and opaque shells.

> **Current stage & security boundary**: **Harness-layer MVP**. Installed adapters start in observe-only `log-only` mode; pre-execution blocking turns on only when you enable `managed` mode on a project or it inherits an explicitly enabled global managed mode. Amos enforces at the client plugin layer without an OS sandbox, a separate OS identity or complete mediation; local audit records are not tamper-proof. Real-model reviewer acceptance is still open. See [Security Model](docs/security-model.md) and [Runtime Status](docs/go-no-go.md).

---

## Quick start

The recommended distribution for the first preview (version `0.1.0-preview.1`) is a source checkout and the local browser console. Amos is not yet published as an installable npm package.

### 1. Install the control panel

- Git, **Node.js 26 or newer** and npm. Use a POSIX shell on macOS or Linux for the steps below; Harness detection requires `sh`. Windows desktop builds exist, but the full Windows installation flow is not yet verified.
- Install and authenticate at least one supported coding assistant, **Pi** or **OpenCode**, separately. Check that it starts and can use your chosen model before integrating Amos. Oh My Pi can use the Pi adapter via its project-level compatibility path; see [the detection guide](docs/harness-discovery-usage.md).
- Rust is only needed for the optional Tauri desktop build. Codex, Claude Code and DeepSeek Harness are detected but not governed by Amos today.

Clone to a permanent directory you own (the installed plugins reference its compiled files):

```bash
git clone https://github.com/g2nnyS/project-amos.git
cd project-amos
# Before a preview tag is published, evaluate the candidate:
# git switch dev
node --version
npm ci
npm run console
```

Before running `npm ci`, uncomment `git switch dev` if testing the current candidate before publication. For a published preview, check out its release tag instead. Keep this terminal running.

### 2. Open and sign in to the console

Open the address printed by the service, normally `http://127.0.0.1:4310`. Do not substitute `localhost` or expose the service to the network.

The default state directory is `${XDG_STATE_HOME:-$HOME/.local/state}/amos-governance`. Open its `human.token` file locally and paste the token into the console's human-token sign-in form (or use it to set a 12–1024 character login password). The token remains a recovery login method. Tauri-launched services authorize password setup automatically. The separate `agent.token` is for the agent API, not human login or approval. Keep tokens out of model prompts, URLs, chat and Git. Use agent credentials only for authorized local API calls.

On a first run, the console opens the built-in global rules project. The service creates its state directory and credentials automatically; no separate database setup is required. If the default port is occupied, stop the existing service or restart the console on another port using `npm run console:serve -- --port 4311`. Do not run two services against the same state directory. See [Local Governance](docs/local-governance.md) for custom state directories and private SSH forwarding.

### 3. Connect Pi or OpenCode

In **Harnesses** (`#/harnesses`), refresh detection if needed and choose **Connect the Amos plugin** for your installed client. Review the exact write preview and confirm:

| Client | What is changed |
| --- | --- |
| Pi | User extension `~/.pi/agent/extensions/amos.js`, forwarding to the built Amos adapter |
| OpenCode | An Amos plugin entry in `$XDG_CONFIG_HOME/opencode/opencode.jsonc` (default `~/.config/opencode/opencode.jsonc`) |

Installation is user-wide. Back up an existing configuration before proceeding. Amos preserves unrelated entries and refuses conflicting content. The preview distinguishes `fresh`, `installed`, `outdated` and `conflict`: an outdated Amos entry can be updated in place after confirmation, while an unrelated conflicting entry is never overwritten. Restart the assistant after connecting. Keep the build directory in place. If the assistant is not detected, check that its command is on the service's `PATH` and `sh` is available.

**Connected** means plugin files were detected, not that enforcement is active. On a fresh install the default is `log-only`. Leave global management off while evaluating a single test project.

### 4. Create a test project and publish the first policy

Use an expendable workspace containing only synthetic files, not production code or credentials. In another terminal:

```bash
demo="$(mktemp -d)"
printf 'Amos preview sandbox\n' > "$demo/README.md"
printf 'Synthetic fixture; not a real secret\n' > "$demo/preview.key"
cd "$demo"
pwd -P
```

1. In the console, select **New project**, name it and enter the existing absolute path printed by `pwd -P`.
2. Open **Draft editor** (`#/editor`). For a fresh installation without a published global baseline, load **Built-in example**. Inspect the sample rules before adopting them; they are examples of supported rules, not complete protection. On an existing installation, start from **Current rules** and add only the supplementary rules your workspace needs; do not duplicate inherited IDs.
3. Click **Check draft**, then **Simulate draft**. With the built-in example and its relevant rules selected, try `fs / file_read / <workspace>/README.md`, then `fs / file_read / <workspace>/preview.key` and `fs / file_write / <workspace>/README.md` (replace `<workspace>` with the absolute directory). These should produce `log`, `deny` and `confirm` respectively. A simulation does not execute anything or grant permission.
4. Click **Submit for review**. Review the diff in **Requests**, then **Approve and publish** as the human operator. A new version is created and the project configuration is written locally.
5. Keep the project's mode in **Log only** and restart the selected coding assistant in the demo directory (`pi` or `opencode` using your already configured model). Ask it to read the two synthetic files with its native file-read tool, not a shell, and inspect **Project overview** (`#/boundary`) for the latest load report. If available, inspect **Call log** as well. At startup the service can discover existing configured observation logs or accept explicit `--audit-log` paths; if no valid source is found, observations are marked unavailable. See [Local Governance](docs/local-governance.md). The denied fixture is only a recorded hypothetical verdict in this mode; the tool may still execute.

Amos writes `.pi/activation.json` and `.pi/amos.managed.json` into a registered workspace, and the adapters report `.pi/runtime.pi.json` or `.pi/runtime.opencode.json`. A current `loaded` report is evidence that the client loaded the current configuration; `stale`, `never`, `invalid` or `loaded-unverified` is not. Reload the assistant and check the mode and version again before trusting any enforcement claim. Rule changes take effect on reload, not retroactively in running sessions.

### 5. Try managed mode (experimental, optional)

Stay in the synthetic workspace. Switch **only this project** to managed mode from its overview/home controls, then start a fresh assistant session and verify the load report shows managed enforcement. Do not turn this on globally for a first trial: workspaces without a local override can inherit the active global mode.

Repeat the two native file-read calls above. The ordinary file should be readable and the synthetic `preview.key` read should be blocked with the corresponding rule in the runtime evidence. For the seed policy, a write to the demo README is a `confirm` action, not an automatic allow. Check the actual tool result and audit; a model's description of what happened is not evidence.

To try automatic review of `confirm`, configure the shared **Review service (Jev)** in Settings (`#/settings`), test the connection, and configure the required policy and valid calibration for the reviewer. Requirement egress must be explicitly authorized before sending task text to a review service. Without a valid reviewer, consent or calibration, `confirm` remains blocked; the reviewer cannot override `deny` or expand authorization. See [Managed startup](docs/configuration-one-shot.md) and [Jev integration](docs/jev-integration.md) for the prerequisites. The optional live probe must actually pass; a skipped probe is not a successful test. Until you have verified behavior in your own environment, keep managed mode confined to disposable projects.

## Everyday use

- **Global rules vs project rules:** publish a shared baseline in the built-in Global Project; projects inherit its active restrictions even before their own local publication and can add stricter supplementary rules. They cannot weaken active global rules. The runtime mode is separate: projects may inherit or explicitly choose log-only, managed or disabled.
- **Change rules:** edit the current policy, validate and simulate the draft, submit for review, and publish as a human. Publishing a policy is not approval of an individual stopped action. Submitted proposals are immutable.
- **Roll back:** choose a prior version in **Versions**, generate a rollback proposal, review and publish it as a new version. Reload the assistant to pick it up; do not edit the generated configuration or reset the database by hand.
- **Review behavior:** use the project load report, rule simulation, governance change log and configured observation logs. Unsupported or opaque actions are coverage gaps, not proof of mediation.
- **Let an agent draft rules:** load [amos-skill](https://github.com/g2nnyS/amos-skill) from your client's skills directory or ask your assistant to read its `SKILL.md`. It can inspect the schema, draft YAML, validate it, simulate matching and non-matching actions, and submit a proposal with the scoped agent credential if authorized. Import full policy documents through the console/API before proposal creation so injection configuration is preserved. Human approval and publication stay in the console.

## Pause, update or remove Amos

- **Pause enforcement:** switch the project to log-only or disabled (including its local override where necessary); check global defaults if you want to pause all projects. Reload every affected assistant and verify the effective mode. Stopping the console alone does not remove installed plugins or previously published projections.
- **Update from source:** stop affected sessions and the console, back up the entire private state directory while stopped, check out the intended newer revision, run `npm ci` and `npm run console` again (the latter rebuilds the checkout). Alternatively rebuild with `npm ci && npm run build`. Open the same Harnesses plugin dialog to review and confirm an `outdated` plugin's path/options update, especially after moving the checkout; conflicting content is still refused. Restart the assistant, review configuration compatibility and recheck the client load report before enabling managed mode.
- **Uninstall:** stop the affected assistants. Remove only the Amos extension installed at `~/.pi/agent/extensions/amos.js` for Pi, or remove only the Amos plugin entry from OpenCode's config after backing it up. Preserve other extensions, credentials and config. Remove any manually installed project-level Amos extension too, if you added one. Preserve the state directory, audits and project projections for recovery; after disabling the plugin, these files alone do not enforce policy. Only delete the source checkout once no plugin references it. There is no automatic uninstaller in the current preview.
- **Recover:** back up and restore the complete state directory, not just a live SQLite database file. Keep owner-only directory/file permissions (`0700`/`0600` on POSIX). Do not remove a database or token file to work around a startup error. [Backup and recovery](docs/local-governance.md#备份与恢复) explains the supported procedure.

## Verify a development checkout

```bash
npm ci
npm run typecheck
npm test
npm run check:gate
npm run check:instructions
```

Optional browser acceptance: `npm run e2e:smoke` (requires local Chromium). See [CI](https://github.com/g2nnyS/project-amos/actions), [runtime status](docs/go-no-go.md) and [live probe prerequisites](docs/configuration-one-shot.md#5-真实探针). Successful builds and scripted-model tests do not prove real-model review quality or operating-system isolation.

---

## Optional desktop app

```bash
npm run tauri:dev    # development; requires Rust toolchain
npm run tauri:build  # production bundles
```

The browser console is the primary supported path. Desktop bundles are currently development builds without signing/notarization and should not be redistributed. See [src-tauri/README.md](src-tauri/README.md).

---

## Integrate into your own harness

Amos is a **Runtime Authorization & Governance Layer** with three delivery surfaces: the zero-code host adapters (Pi / OpenCode, used above), a host-agnostic **Core SDK** (source-level boundary, not a separately published package) for runtimes you own, and the optional control plane. See [Delivery Layers & Core SDK boundary](docs/delivery-layers.md).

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
