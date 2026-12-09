# Jev integration: semantic sensor, not policy authority

The `decision/` module integrates TypeSafe Jev (`POST /v1/systemone`) as an
**optional probabilistic semantic sensor**. It never replaces the deterministic
rule engine, and on this assessment path it cannot grant permissions.

The `decision/` assessment path is not an authorization or security-enforcement
mechanism. Do not treat `combineDeterministicWithAssessment` as permission to
execute an action. The managed `confirm` reviewer is a separate Jev caller; it
issues at most one one-shot grant for one stopped request.

## Managed confirm reviewer

The managed `confirm` path calls `review/jev-reviewer.ts`. A pass requires a
harness-captured user requirement, matching frame/projection/action/snapshot
digests, allowed egress, an in-workspace target under `declared_scope`, a
`match` requirement assessment, risk and confidence inside the policy ceiling,
the same question version and policy digest the calibration was bound to, and an
unexpired deadline. One approval yields one one-use grant bound to the action,
snapshot, session, epoch, capability, requirement version, and requirement digest;
it creates no allow rule. The harness re-reads the requirement before the effect
and stops on any version or digest change.

Everything else stops: `mismatch`, `partial`, `unclear`, `requiresReview`,
over-threshold risk, low confidence, timeout, abort, rate limit, refusal, invalid
response, network error, missing or mismatched calibration, a projection binding
error, and a stale/failed/unavailable reviewer. Deterministic deny is never sent
for review. The executable cases are in `review/jev-reviewer.test.ts` and
`managed/harness-requirement.test.ts`.

Retry context is limited to authorized failed `confirm` calls within the same
gate, action, requirement version, and digest. The projection carries only
`priorFailures`, `lastFailureCode`, and `elapsedTimeMs`; it never includes raw
errors, tool output, commands, file contents, or rule narratives. Rejections,
timeouts, and unknown targets do not accumulate. There is no cross-target or
cross-agent linkage and no parsing of untrusted error text to infer cause.

### Role separation

The Jev security reviewer (managed `confirm`, question set `jev-questions/v3`)
and the Jev engineering reviewer (`workflow/engineering-review.ts`, question set
`amos-engineering-review/v1`) use different question sets, policies, and audit
records. An engineering conclusion never serves as a security approval, and a
security conclusion never overrides a deterministic check.

## Non-goals

- Jev does not decide policy, grant access, or override deny/confirm rules. The
  managed reviewer approves at most one stopped `confirm` inside the preapproved
  policy ceiling; it cannot lift a deterministic `deny`, widen scope, or leave a
  standing allow rule behind.
- Jev does not discover the human requirement from model text. Only a
  harness-captured frame is accepted, and a `delegated` frame never relaxes a
  verdict.
- Jev is not a substitute for exact checks of paths, URLs, credentials, or
  authorization.
- The adapter does not add the TypeSafe SDK; it uses injectable `fetch`.
