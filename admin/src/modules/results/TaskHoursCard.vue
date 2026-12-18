<template>
  <!-- The hours saved, task by task: one column per task, largest first, with
       a key underneath that carries the words and the figures (the columns
       are a picture of the key, so assistive technology reads the key). The
       columns rise one after another and the hours count up. -->
  <section class="rd-card rd-tasks" :aria-labelledby="`${uid}-heading`">
    <div class="rd-card-heading">
      <div>
        <h2 :id="`${uid}-heading`" class="font-ui">{{ t('tasks.heading') }}</h2>
        <p class="rd-card-intro">{{ t('tasks.note') }}</p>
      </div>
    </div>
    <ul class="rd-task-bars" aria-hidden="true">
      <li v-for="(task, i) in rows" :key="task.key" :style="{ '--task-color': i % 2 ? 'var(--chart-2)' : 'var(--chart-1)', '--i': i }">
        <div class="rd-task-track"><span class="rd-task-column" :style="{ height: `${maximum ? (task.hours / maximum) * 100 : 0}%` }"></span></div>
        <FaIcon :name="iconFor(task.key)" class="rd-task-icon" />
      </li>
    </ul>
    <ul class="rd-task-legend" role="list">
      <li v-for="task in rows" :key="task.key">
        <FaIcon :name="iconFor(task.key)" class="rd-task-icon" />
        <span>{{ t(`task.${task.key}`) }}</span>
        <strong class="tabular-nums"><CountUp :value="task.hours" :format="(v) => fmt.hours(v, locale)" :delay="120" /><span class="rd-task-unit"> h</span></strong>
      </li>
    </ul>
    <p class="rd-task-basis">{{ t('tasks.basis') }}</p>
  </section>
</template>

<script setup>
import { computed, useId } from 'vue'
import { useT } from '../../i18n/translator.js'
import { RESULTS } from '../../i18n/results.js'
import FaIcon from '../../components/FaIcon.vue'
import CountUp from './CountUp.vue'
import * as fmt from './format.js'

// tasks: GET /api/results current.tasks ({ key, count, minutes, hours }).
const props = defineProps({ tasks: { type: Array, required: true } })
const { t, locale } = useT(RESULTS)
const uid = useId()

// Largest first; tasks with no hours stay, so the key always lists all seven.
const rows = computed(() => [...props.tasks].sort((a, b) => b.hours - a.hours))
const maximum = computed(() => Math.max(0, ...props.tasks.map((task) => task.hours)))
const ICONS = {
  payment_reminder: 'bell', report_import: 'file-lines', weekly_digest: 'envelope-open-text',
  missed_call: 'phone-volume', follow_up_alert: 'clock', auto_message: 'comment-dots', lead_intake: 'user-plus',
}
const iconFor = (key) => ICONS[key] || 'file-lines'
</script>
