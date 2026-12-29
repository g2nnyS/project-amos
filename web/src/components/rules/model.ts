import type { Candidate, RuleOnHit, RulePredicate, RuleRecord } from '../../types/index.js'
import { t } from '../../i18n/index.js'

export type Mutable<T> = { -readonly [P in keyof T]: T[P] extends object ? Mutable<T[P]> : T[P] }
export type DraftRule = Mutable<RuleRecord>
export type DraftCandidate = Mutable<Candidate>
export type RuleEffect = RuleOnHit | 'advisory_only'

/** Display and filter by what the rule does; advisory records also carry a stored on_hit. */
export function ruleEffect(rule: RuleRecord): RuleEffect {
  return rule.expressivity === 'advisory_only' ? 'advisory_only' : rule.on_hit
}

export function effectLabel(effect: RuleEffect): string {
  return effect === 'advisory_only' ? t('rules.advisoryOnly') : t(`ruleForm.action.${effect}`)
}

export const operators = ['op_in', 'target_glob', 'target_outside_glob', 'url_query_key_in', 'target_scheme_in', 'target_host_in', 'target_host_not_in'] as const
export type Operator = typeof operators[number]

export type Field = 'operations' | 'target' | 'url_query_key' | 'scheme' | 'host'

export function fieldOf(op: Operator): Field {
  switch (op) {
    case 'op_in': return 'operations'
    case 'target_glob':
    case 'target_outside_glob': return 'target'
    case 'url_query_key_in': return 'url_query_key'
    case 'target_scheme_in': return 'scheme'
    case 'target_host_in':
    case 'target_host_not_in': return 'host'
  }
}

export function operatorsForField(field: Field): Operator[] {
  switch (field) {
    case 'operations': return ['op_in']
    case 'target': return ['target_glob', 'target_outside_glob']
    case 'url_query_key': return ['url_query_key_in']
    case 'scheme': return ['target_scheme_in']
    case 'host': return ['target_host_in', 'target_host_not_in']
  }
}

export function defaultOperatorForField(field: Field): Operator {
  return operatorsForField(field)[0]!
}

export function predicate(op: Operator): RulePredicate {
  switch (op) {
    case 'op_in': return { op, args: { operations: [] } }
    case 'target_glob': case 'target_outside_glob': return { op, args: { patterns: [] } }
    case 'url_query_key_in': return { op, args: { keys: [] } }
    case 'target_scheme_in': return { op, args: { schemes: [] } }
    case 'target_host_in': case 'target_host_not_in': return { op, args: { hosts: [] } }
  }
}
export function values(p: RulePredicate): string[] { return Object.values(p.args)[0] ?? [] }

export function conditionText(p: RulePredicate): string {
  return `${t(`ruleForm.conditionBuilder.fields.${fieldOf(p.op)}`)} ${t(`ruleForm.conditionBuilder.operators.${p.op}`)} ${values(p).join(', ') || t('common.notSet')}`
}

export function newRule(id: string): DraftRule {
  // Start from a schema-valid project rule; provenance citations are
  // optional and left null until a human fills them in.
  return {
    id,
    dimension: 'project',
    level: 1,
    expressivity: 'deterministic',
    predicate: [{ op: 'op_in', args: { operations: ['file_read'] } }],
    narrative: t('ruleForm.newNarrative'),
    on_hit: 'log',
    scope: 'project',
    ttl: null,
    owner: 'human',
    source: null,
    probe: t('ruleForm.newProbe'),
    policy_class: 'security',
    enforcement: 'runtime',
  }
}
export function clone(candidate: Candidate): DraftCandidate {
  // Reactive proxies cannot be structuredClone'd. Rule records are JSON data.
  return JSON.parse(JSON.stringify(candidate)) as DraftCandidate
}
export function activationIssues(candidate: DraftCandidate, inheritsGlobal = false): string[] {
  const ids = candidate.rules.map(r => r.id)
  const inc = candidate.activation.includedRuleIds
  const exc = candidate.activation.excludedRuleIds
  const issues: string[] = []
  if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) issues.push(t('activationIssues.ids'))
  if (inc && new Set(inc).size !== inc.length) issues.push(t('activationIssues.included'))
  if (new Set(exc).size !== exc.length) issues.push(t('activationIssues.excluded'))
  // Only the service has the full set of published global IDs.
  if (!inheritsGlobal && [...(inc ?? []), ...exc].some(id => !ids.includes(id))) issues.push(t('activationIssues.unknown'))
  if (inc?.some(id => exc.includes(id))) issues.push(t('activationIssues.overlap'))
  if (!inheritsGlobal && !ids.some(id => (inc === null || inc.includes(id)) && !exc.includes(id))) issues.push(t('activationIssues.empty'))
  return issues
}
