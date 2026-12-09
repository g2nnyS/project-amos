# AGENTS.md

- Node 26; run `npm ci`, `npm run typecheck`, and `npm test` from the repository
  root. `npm test` builds backend and console before running compiled tests.
- Default adapters are Stage A `log-only`; managed mode is explicit opt-in
  Harness-layer gating, not an OS sandbox. Security runtime enforcement is NO-GO.
  Do not claim OS isolation, complete mediation, or tamper-proof audit.
- Current specifications: `docs/README.md`.
