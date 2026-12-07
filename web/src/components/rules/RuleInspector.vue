<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { X, FileText, Zap, Bookmark, Code } from 'lucide-vue-next'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { CandidateActivation, RuleRecord } from '@/types'
import { effectLabel, fieldOf, ruleEffect, values, type Field, type Operator } from './model'
import { t } from '@/i18n'

const props = defineProps<{
  rule: RuleRecord
  activation: CandidateActivation
  publishedVersion: number | null
}>()
const emit = defineEmits<{ close: [] }>()

const activeTab = ref('semantics')
const closeButton = ref<HTMLButtonElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const desktop = ref(true)
let media: MediaQueryList | undefined
const updateMedia = (list: MediaQueryList | MediaQueryListEvent) => { desktop.value = list.matches }

const included = computed(() => {
  const inc = props.activation.includedRuleIds
  if (inc === null) return true
  return inc.includes(props.rule.id)
})
const excluded = computed(() => props.activation.excludedRuleIds.includes(props.rule.id))
const active = computed(() => included.value && !excluded.value)
const effect = computed(() => ruleEffect(props.rule))

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

const fieldLabelKey = (field: Field) => `ruleForm.conditionBuilder.fields.${field}` as const
const operatorLabelKey = (op: Operator) => `ruleForm.conditionBuilder.operators.${op}` as const

onMounted(() => {
  closeButton.value?.focus()
  try {
    media = window.matchMedia('(min-width: 1024px)')
    updateMedia(media)
    media.addEventListener('change', updateMedia)
  } catch { /* unavailable */ }
})
onBeforeUnmount(() => media?.removeEventListener('change', updateMedia))
watch(() => props.rule.id, () => { activeTab.value = 'semantics' })

function onKeydown(event: KeyboardEvent) {
  if (desktop.value || event.key !== 'Tab' || !panel.value) return
  const nodes = [...panel.value.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(node => node.offsetParent !== null)
  if (!nodes.length) return
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
}

const activationLabel = computed(() => {
  if (excluded.value) return { text: t('ruleInspector.excluded'), tone: 'muted' as const }
  if (active.value) return { text: t('ruleInspector.selected'), tone: 'info' as const }
  return { text: t('ruleInspector.notIncluded'), tone: 'muted' as const }
})
</script>

<template>
  <button v-if="!desktop" type="button" tabindex="-1" class="rule-inspector-backdrop" :aria-label="t('ruleInspector.closeBackdrop')" @click="emit('close')" />
  <aside ref="panel" class="rule-inspector flex h-full flex-col border-l border-border bg-card" :role="desktop ? 'complementary' : 'dialog'" :aria-label="desktop ? t('ruleInspector.label') : undefined" :aria-labelledby="desktop ? undefined : 'rule-inspector-title'" :aria-modal="desktop ? undefined : 'true'" @keydown="onKeydown">
    <div class="flex h-[60px] shrink-0 items-center justify-between border-b border-border px-4">
      <div class="min-w-0">
        <h2 id="rule-inspector-title" class="truncate text-sm font-semibold" :title="rule.id">{{ rule.id }}</h2>
        <p class="truncate text-[11px] text-muted-foreground">{{ rule.dimension }} · {{ t(`rules.${rule.policy_class}`) }}</p>
      </div>
      <button ref="closeButton" type="button" class="ml-2 inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-border hover:bg-accent" :aria-label="t('ruleInspector.close')" @click="emit('close')"><X class="size-4" /></button>
    </div>
    <div class="border-b border-border px-4 py-2.5">
      <div class="flex flex-wrap items-center gap-2 text-[11px]">
        <span class="inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5" :class="active ? 'border-info/30 bg-info/10 text-info' : 'border-border bg-muted text-muted-foreground'">
          <span class="size-1.5 rounded-full" :class="active ? 'bg-info' : 'bg-muted-foreground'" />
          {{ activationLabel.text }}
        </span>
        <span class="rounded border border-border px-1.5 py-0.5 text-muted-foreground">{{ effectLabel(effect) }}</span>
        <span v-if="effect !== 'advisory_only'" class="rounded border border-border px-1.5 py-0.5 text-muted-foreground">{{ t(`ruleValues.enforcement.${rule.enforcement}`) }}</span>
        <span v-if="publishedVersion" class="text-muted-foreground">{{ t('common.version', { version: publishedVersion }) }}</span>
      </div>
    </div>
    <Tabs v-model="activeTab" class="min-h-0 flex-1 flex flex-col">
      <TabsList class="mx-4 mt-3 grid w-auto grid-cols-4">
        <TabsTrigger value="semantics" class="text-[11px]"><FileText class="mr-1 size-3" />{{ t('ruleInspector.semantics') }}</TabsTrigger>
        <TabsTrigger value="execution" class="text-[11px]"><Zap class="mr-1 size-3" />{{ t(effect === 'advisory_only' ? 'candidate.activationTab' : 'ruleInspector.execution') }}</TabsTrigger>
        <TabsTrigger value="evidence" class="text-[11px]"><Bookmark class="mr-1 size-3" />{{ t('ruleInspector.evidence') }}</TabsTrigger>
        <TabsTrigger value="raw" class="text-[11px]"><Code class="mr-1 size-3" />{{ t('ruleInspector.raw') }}</TabsTrigger>
      </TabsList>
      <div class="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
        <TabsContent value="semantics" class="mt-0 space-y-4 text-xs">
          <div>
            <p class="field-label">{{ t(effect === 'advisory_only' ? 'ruleForm.guidance' : 'ruleFields.narrativeField') }}</p>
            <p class="mt-1.5 whitespace-pre-wrap break-words leading-relaxed">{{ rule.narrative }}</p>
            <p v-if="effect === 'advisory_only'" class="mt-1.5 text-muted-foreground">{{ t('ruleForm.advisoryNote') }}</p>
          </div>
          <dl class="grid grid-cols-2 gap-3">
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.dimension') }}</dt><dd>{{ rule.dimension }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.level') }}</dt><dd>{{ rule.level }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.policyClass') }}</dt><dd>{{ t(`rules.${rule.policy_class}`) }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.expressivity') }}</dt><dd>{{ t(effect === 'advisory_only' ? 'rules.advisoryOnly' : 'rules.deterministic') }}</dd></div>
          </dl>
          <div v-if="effect !== 'advisory_only'">
            <p class="field-label">{{ t('ruleFields.predicateField') }}</p>
            <ul class="mt-1.5 space-y-2">
              <li v-for="(p, i) in rule.predicate" :key="i" class="rounded-md border border-border p-3">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span class="font-medium">{{ t(fieldLabelKey(fieldOf(p.op))) }}</span>
                  <span class="text-muted-foreground">{{ t(operatorLabelKey(p.op)) }}</span>
                </div>
                <div class="mt-1.5 flex flex-wrap gap-1.5">
                  <span v-for="v in values(p)" :key="v" class="inline-block rounded border border-border bg-muted/50 px-1.5 py-0.5 break-all text-muted-foreground">{{ v }}</span>
                  <span v-if="!values(p).length" class="text-muted-foreground">{{ t('ruleForm.conditionBuilder.emptyPreview') }}</span>
                </div>
              </li>
            </ul>
          </div>
          <div v-if="rule.jevGuidance" data-e2e-jev-guidance>
            <p class="field-label">{{ t('ruleFields.jevGuidance') }}</p>
            <dl class="mt-1.5 grid grid-cols-2 gap-3">
              <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.jevRiskTolerance') }}</dt><dd>{{ t(`ruleValues.riskTolerance.${rule.jevGuidance.riskTolerance}`) }}</dd></div>
              <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.jevMinConfidence') }}</dt><dd class="tabular">{{ rule.jevGuidance.minConfidence }}</dd></div>
              <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.jevMaxRisk') }}</dt><dd class="tabular">{{ rule.jevGuidance.maxRisk }}</dd></div>
              <div class="col-span-2"><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.jevRationale') }}</dt><dd class="whitespace-pre-wrap break-words leading-relaxed">{{ rule.jevGuidance.rationale }}</dd></div>
            </dl>
          </div>
        </TabsContent>
        <TabsContent value="execution" class="mt-0 space-y-4 text-xs">
          <dl class="grid grid-cols-2 gap-3">
            <div v-if="effect !== 'advisory_only'"><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.onHitField') }}</dt><dd>{{ effectLabel(effect) }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.scopeField') }}</dt><dd>{{ t(`ruleValues.scope.${rule.scope}`) }}</dd></div>
            <div v-if="effect !== 'advisory_only'"><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.enforcementField') }}</dt><dd>{{ t(`ruleValues.enforcement.${rule.enforcement}`) }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.ownerField') }}</dt><dd>{{ t(`roles.${rule.owner}`) }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleFields.ttl') }}</dt><dd>{{ rule.ttl ?? t('common.none') }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleInspector.activation') }}</dt><dd :class="active ? 'text-info' : 'text-muted-foreground'">{{ activationLabel.text }}</dd></div>
            <div><dt class="text-[11px] text-muted-foreground">{{ t('ruleInspector.deployment') }}</dt><dd>{{ t('common.unknown') }}</dd></div>
          </dl>
          <div class="rounded-md border border-warning/30 bg-warning/5 p-3 text-[11px] leading-relaxed text-warning">
            {{ t('ruleInspector.warning') }}
          </div>
        </TabsContent>
        <TabsContent value="evidence" class="mt-0 space-y-4 text-xs">
          <div><p class="field-label">{{ t('ruleFields.probeField') }}</p><p class="mt-1.5 whitespace-pre-wrap break-words text-muted-foreground">{{ rule.probe || '—' }}</p></div>
          <div v-if="rule.source"><p class="field-label">{{ t('ruleFields.sourceField') }}</p><dl class="mt-1.5 space-y-2"><div v-for="(value, key) in rule.source" :key="key"><dt class="text-[11px] text-muted-foreground">{{ t(`ruleForm.source.labels.${key}`) }}</dt><dd class="whitespace-pre-wrap break-words">{{ value || '—' }}</dd></div></dl></div>
        </TabsContent>
        <TabsContent value="raw" class="mt-0 text-xs">
          <pre class="scroll-thin overflow-x-auto rounded-md border border-border bg-surface p-3 font-mono text-[11px] leading-relaxed">{{ json(rule) }}</pre>
        </TabsContent>
      </div>
    </Tabs>
  </aside>
</template>

<style scoped>
.rule-inspector-backdrop { position: fixed; inset: 0; z-index: 39; background: hsl(220 20% 10% / .45); }
.rule-inspector { position: fixed; z-index: 40; right: 0; bottom: 0; width: min(100%, 420px); height: min(80dvh, 760px); border-top: 1px solid hsl(var(--border)); box-shadow: 0 0 30px hsl(220 20% 10% / .2); }
@media (min-width: 1024px) {
  .rule-inspector { position: sticky; top: 0; width: 420px; height: calc(100dvh - 60px); box-shadow: none; }
}
</style>
