# AGENTS.md

## Commands and build

- Node 26 + npm. Run `npm ci`, then `npm run typecheck` and `npm test` from the
  repository root; `npm test` builds backend and console before running compiled
  tests.
- Backend focus: `npm run build && node --test dist/<area>/*.test.js`. Web only:
  `npm run typecheck --workspace @amos/console` and
  `npm test --workspace @amos/console`.
- `npm run e2e:smoke` needs Chromium; a SKIP run is not browser evidence.
- Never edit `dist/`, `web/.test-dist/`, or generated assets. Rebuild after
  TypeScript changes.

## Security boundaries (judgment)

- Ordinary Pi/OpenCode adapters are Stage A `log-only`; security runtime
  enforcement is NO-GO. Managed mode is explicit opt-in and only a Harness-layer
  gate, not an OS sandbox. Do not claim OS isolation, complete mediation, or
  tamper-proof audit.
- The root `opencode.jsonc` shell gate is an engineering workflow gate, not a
  security boundary. Unknown syntax or errors stay confirm/deny.
- `strict/` is memory-only and `autonomy/` is a bounded Linux file-create host.
  Never add Shell/MCP/native writes to `strict/`; never fall back when a sandbox
  is unavailable.
- Deterministic deny is never reviewed or lifted. Stale, failed, or unavailable
  review stays stopped. Grants are one-use and bound to the current requirement
  version and digest.

## Rules and fixtures

- Rules use only the closed three-field action and the seven predicate operators
  in `constraints/schema.json`. If a claim needs file contents, approval state,
  or environment, keep the rule `advisory_only`; never infer it from the target
  path.
- Add deterministic rules with paired normal/protected fixtures in `fixtures/`;
  names are globally unique and every deterministic shipped rule stays covered.
- Never persist raw file contents, command text, requirement text, URL secret
  values, or hostile payloads in logs, fixtures, or PRs. Requirement egress
  requires explicit `egress: "allowed"`.

## Governance and data

- Governance state and tokens live outside the workspace; human and agent tokens
  are distinct. Never print tokens or use a human token for agent work. Shared
  Jev config uses `{env:...}`; literal credentials only in ignored
  `decision/jev.local.json` (current user, mode 0600).
- Audit-review output must be a new path; preserve raw JSONL.

## Review

- One logical change per PR; conventional branch/PR names; never self-approve,
  self-merge, force-push, tag, or release. Disclose agent/model/session and
  verification commands in the PR (`CONTRIBUTING.md`).
- Current semantics: `docs/README.md` indexes current specifications;
  `docs/decisions.md` and `docs/go-no-go.md` are authoritative for implemented
  state. Historical target claims are not capabilities. If a check and prose
  disagree, fix the check or the code, not the prose.
