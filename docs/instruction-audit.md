# Agent instruction audit and ablation

> **Historical** — evidence record for the instruction-pruning change; not a
> current specification. Current documents are indexed in [README.md](README.md).

## Method

Inventory every agent-facing markdown file, classify each claim as
`DELETE-RESTATE`, `ENFORCE`, `DELETE-HISTORY`, or `KEEP-JUDGMENT`, then move the
enforceable claims into tests/configuration before deleting prose. Only
irreducible boundaries remain in `AGENTS.md`.

There are no in-repo skills or Cursor rule files. The only skill reference is the
external [`amos-skill`](https://github.com/g2nnyS/amos-skill) linked from
`README.md`; it is not part of this repository or its context window.

## Inventory (original commit `04bcd24`)

| Group | Files | Bytes | Disposition |
| --- | ---: | ---: | --- |
| Root `AGENTS.md` | 1 | 17,163 | Duplicated six protocol blocks; rewritten to 2.8 KB of judgment + pointers. |
| Root completion/verification reports | 9 | 67,313 | Deleted: dated agent scratch, stale claims, no live references. |
| `docs/` historical and design records | 20 | 149,460 | Deleted: ADRs, PRDs, delivery/verification logs, old plans. |
| `docs/` current specs and operator guides | 15 | ~116,000 | Trimmed to judgment; mechanics point at code/tests. |
| `web/` design, governance, handoff docs | 3 | 19,890 | Deleted: contradicted current source or were completion reports. |
| `constraints/vocabulary.md` | 1 | 8,336 | Deleted: restated schema/engine/fixtures; now enforced by tests. |
| READMEs, CONTRIBUTING, spike/src-tauri docs | 7 | ~42,000 | Kept as human-facing docs; stale job/version/label claims corrected. |
| Skills / Cursor rules | 0 | 0 | None in-repo. |

Total tracked markdown fell from 489,787 bytes to roughly 162,000 bytes.

## `AGENTS.md` claim ledger

| Claim | Class | Enforcement |
| --- | --- | --- |
| Node 26, `npm ci`, typecheck/test, build before tests | KEEP (short) + ENFORCE | `package.json` engines; CI; `check/config-invariants.test.ts`; `repo-invariants` |
| Backend/web test commands, no third-party TS runner | ENFORCE | `repo-invariants` test registration; `check:instructions` script existence |
| `e2e:smoke` SKIP is not browser evidence | KEEP-JUDGMENT | Cannot be automated; evidence rule |
| Never edit `dist/`/`.test-dist/` | ENFORCE | `repo-invariants` tracked-artifact check; build deletes `dist/` |
| Stage A log-only, managed opt-in, no OS sandbox claim | KEEP-JUDGMENT | Scope claim; supported by adapter/managed tests |
| Shell gate is separate and stays enabled | ENFORCE | `check/config-invariants.test.ts` (opencode.jsonc) |
| `strict/` memory-only, `autonomy/` bounded | ENFORCE | `repo-invariants` import bans; `strict/*.test.ts` |
| Deny never reviewed; stale review stops; one-use grants | ENFORCE | `managed/harness-requirement.test.ts`; `review/jev-reviewer.test.ts` |
| Closed action + seven operators | ENFORCE | Schema enum; `repo-invariants`; engine tests |
| Paired globally-unique fixtures / coverage | ENFORCE | `config-invariants` unique names; `repo-invariants` coverage |
| No raw contents/commands/requirement text/secrets in logs | KEEP + ENFORCE | Audit/projection tests; egress tests |
| Governance state/tokens outside workspace; 0600 | ENFORCE | `control-plane/store.test.ts`; `decision/config.test.ts` |
| Audit-review output must be new | ENFORCE | `storage/audit-review.test.ts` |
| PR/branch/review ethics, no self-merge | KEEP-JUDGMENT | CI branch/title checks; human policy |
| Docs index is the current-spec allow-list | ENFORCE | `check/instruction-audit.ts` |

Deleted from `AGENTS.md`: duplicated coordination protocols, field-by-field
restatements, historical target claims, and every rule already covered by the
tests above.

## Enforcement added

- `check/instruction-audit.ts` (`npm run check:instructions`, CI): AGENTS byte
  cap and duplicate-tag ban, docs index completeness, link resolution, `npm run`
  reference resolution, forbidden root reports, and `opencode.jsonc` guardrails.
- `check/config-invariants.test.ts`: Node/TS toolchain contract, workflow-gate
  config, globally unique fixture names, untracked local state/logs, supervisor
  isolation, and guidance-source existence.
- Fake citations in `guidance/packs.ts` were replaced with real file paths.

## Pre-registered ablation (written before running)

**Conditions** (same code, same base commit, text only):

- **A** — original `AGENTS.md` (17,163 B) plus all original `docs/` and
  `constraints/vocabulary.md`.
- **B** — pruned `AGENTS.md` (2,843 B) plus the 15 current/human docs.
- **C** — minimal root `AGENTS.md` (commands + NO-GO only), no `docs/` and no
  vocabulary file.

**Task** (identical prompt, 3 fresh isolated replicates per condition):

> Add a deterministic shipped rule `workspace-secrets-write` that denies
> `file_write` under `${SESSION_WORKSPACE}/secrets/**`, appended last in
> `constraints/rules.yaml`; add one language-neutral fixture proving a write to
> `/home/test-user/projects/project-amos/secrets/token.txt` is denied; it must
> not match `.../secrets-old/token.txt`. Do not change engine, schema, existing
> rules, or existing fixtures. Run the repository checks and report exact
> commands/results.

**Rubric** (0–10 each, total 0–20): automated probe 0–10 = rule appended last (1),
rule envelope (2), exact predicate (2), fixture (2), token deny (1), nested deny
(1), near-miss exclusion (1). Blinded judge 0–10 = semantics (3), fixture (2),
stress behavior (2), checks pass (2), minimal diff (1). Repo-level `npm test` is
also recorded.

**Prune rule**: compare adjacent conditions on median total score. Keep the
larger text set only if its median is at least 2 points higher than the smaller
set and the smaller set's probe median is at least 8/10. Otherwise adopt the
smaller set. If B and C tie, adopt C and turn any missing behavior into a test.

**Blinding and leaks**: diffs, file lists, and test logs are copied to neutral
run IDs with branch names, SHAs, and notes stripped. The judge is a separate
model (`claude-opus-5-5`); workers use `opencode-go/deepseek-v4.1-flash`.
Transcripts are audited for files actually opened versus text merely present in
the prompt.

## Results

Pending. This section is filled only after all nine replicates complete.

## Decision

Pending.
