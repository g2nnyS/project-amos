<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { X } from 'lucide-vue-next'
import { t } from '@/i18n'

const props = defineProps<{ items: string[]; condition: number }>()
const draft = ref('')
const entry = ref<HTMLInputElement | null>(null)
const strip = ref<HTMLElement | null>(null)

watch(() => props.items, () => { draft.value = '' })

function add() {
  const value = draft.value
  if (value.trim()) props.items.push(value)
  draft.value = ''
}

async function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  add()
  await nextTick()
  if (strip.value) strip.value.scrollLeft = strip.value.scrollWidth
}

function remove(index: number) {
  props.items.splice(index, 1)
  entry.value?.focus()
}
</script>

<template>
  <div role="group" :aria-label="t('ruleForm.conditionBuilder.valuesLabel', { condition })" class="condition-values flex min-h-9 w-full min-w-0 items-center gap-1 rounded-md border border-input bg-background px-1 text-xs focus-within:border-ring">
    <div v-if="items.length" ref="strip" class="value-chips scroll-thin flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain py-1">
      <span v-for="(value, index) in items" :key="index" class="value-chip inline-flex max-w-full shrink-0 items-center rounded border border-border bg-muted pl-1.5 focus-within:border-ring">
        <input
          v-model="items[index]" :size="Math.max(1, value.length)" :title="value"
          :aria-label="t('ruleForm.argLabel', { condition, arg: index + 1 })" autocomplete="off" autocapitalize="none" spellcheck="false"
          class="field-sizing-content min-w-[1ch] bg-transparent font-mono text-xs outline-none"
        />
        <button type="button" :aria-label="t('ruleForm.conditionBuilder.removeValue', { value })" :title="t('ruleForm.conditionBuilder.removeValue', { value })" class="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:-outline-offset-2" @click="remove(index)">
          <X aria-hidden="true" class="size-3.5" />
        </button>
      </span>
    </div>
    <input
      ref="entry" v-model="draft" :placeholder="t('ruleForm.conditionBuilder.addValue')"
      :aria-label="t('ruleForm.conditionBuilder.addValueHint')" :title="t('ruleForm.conditionBuilder.addValueHint')"
      autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="done"
      class="value-entry h-8 min-w-0 flex-[1_0_3.5rem] bg-transparent px-1 outline-none placeholder:text-muted-foreground"
      @keydown.enter="onEnter" @blur="add"
    />
  </div>
</template>
