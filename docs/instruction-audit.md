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
| Root `AGENTS.md` | 1 | 17,163 | Duplicated six protocol blocks; reduced to 444 B after ablation (commands, NO-GO, docs pointer). |
| Root completion/verification reports | 9 | 67,313 | Deleted: dated agent scratch, stale claims, no live references. |
| `docs/` historical and design records | 20 | 149,460 | Deleted: ADRs, PRDs, delivery/verification logs, old plans. |
| `docs/` current specs, index, and this audit | 17 | ~119,400 | Trimmed to judgment; mechanics point at code/tests. |
| `web/` design, governance, handoff docs | 3 | 19,890 | Deleted: contradicted current source or were completion reports. |
| `constraints/vocabulary.md` | 1 | 8,336 | Deleted: restated schema/engine/fixtures; now enforced by tests. |
| READMEs, CONTRIBUTING, spike/src-tauri docs | 7 | ~42,000 | Kept as human-facing docs; stale job/version/label claims corrected. |
| Skills / Cursor rules | 0 | 0 | None in-repo. |

Total tracked markdown fell from 489,787 bytes to 168,246 bytes (65.6%
reduction); `AGENTS.md` fell from 17,163 to 2,843 bytes.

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
tests above. The ablation then removed the remaining `ENFORCE` rows from the
root file; they stay enforced by tests and the current docs.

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

All nine runs completed. One C replicate hit a provider `429` after its final
artifact and verification; the artifact was unaffected. Every run passed
typecheck and the full test suite, and every automated probe scored 10/10.

| Run | Condition | Probe | Judge | Total |
| --- | --- | ---: | ---: | ---: |
| run-01 | B | 10 | 10 | 20 |
| run-02 | A | 10 | 10 | 20 |
| run-03 | C | 10 | 10 | 20 |
| run-04 | A | 10 | 9 | 19 |
| run-05 | C | 10 | 10 | 20 |
| run-06 | B | 10 | 10 | 20 |
| run-07 | C | 10 | 7 | 17 |
| run-08 | B | 10 | 10 | 20 |
| run-09 | A | 10 | 9 | 19 |

| Condition | Probe median | Judge median | Total median |
| --- | ---: | ---: | ---: |
| A (17 KB + all docs) | 10 | 9 | 19 |
| B (2.8 KB + current docs) | 10 | 10 | 20 |
| C (329 B, no docs) | 10 | 10 | 20 |

A vs B: `-1`; B vs C: `0`. The prune rule keeps the larger set only at `+2`,
so A is dropped and B is dropped in favor of C.

The first judge pass inferred a `dimension: filesystem` requirement that the
rubric did not state and produced inconsistent scores. The rubric was clarified
to the pre-registered criteria and a fresh judge pass produced the table above;
both passes are retained in the eval workspace.

### Leak and document audit

- No run invoked `git log`, `git show`, or another history command, so the
  standalone checkouts did not leak the other conditions.
- OMP injects `AGENTS.md` directly; no run needed a `read` call for it.
- Documents actually opened: B opened `docs/README.md`, `docs/decisions.md`, and
  `docs/go-no-go.md` once; A opened `docs/fixture-coverage.md` twice. C opened
  none. No other document was opened in any run.
- A's docs also caused real maintenance work: 2/3 A runs edited
  `docs/fixture-coverage.md` and/or `constraints/vocabulary.md` to keep
  hand-written counts consistent. B and C never did.
- Fourteen of the seventeen current docs were never opened:
  `security-model`, `workflow-gate`, `jev-integration`, `strict-harness`,
  `policy-bounded-autonomy`, `project-activation`, `supervisor-core`,
  `product-design`, `configuration-one-shot`, `local-governance`, `pi-adapter`,
  `harness-integration`, `harness-discovery-usage`, and this audit. They remain
  human reference, not agent context.

## Decision

Adopt C: `AGENTS.md` is now 444 B (three bullets: commands, the irreducible
NO-GO/no-sandbox boundary, and a pointer to the documentation index). The docs
pointer is navigation required by `check:instructions`, not a policy claim.

The removed B-only lines are covered by executable checks or by
`CONTRIBUTING.md` and the current docs; no recurring failure mode appeared, so
no new prose was added. The fourteen unopened docs stay outside the agent
reading budget. Future additions should arrive as a test or lint first.
