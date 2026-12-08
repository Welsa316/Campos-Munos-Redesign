// A thread's messages gathered by calendar day, so the day is said once
// above its messages and each message only needs its time.
// Tested in test/inboxRows.test.js.

/**
 * messages (each with `at`, oldest first) → [{ day, label, messages }].
 * `label(date)` names a day ("Today", "Mon, Nov 16"). A message whose time
 * cannot be read stays with the day before it rather than being dropped.
 */
export function groupByDay(messages, label = (d) => d.toDateString()) {
  const groups = []
  for (const m of messages) {
    const d = new Date(m.at)
    const valid = !Number.isNaN(d.getTime())
    const day = valid ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : groups[groups.length - 1]?.day ?? 'unknown'
    const last = groups[groups.length - 1]
    if (last && last.day === day) last.messages.push(m)
    else groups.push({ day, label: valid ? label(d) : '', messages: [m] })
  }
  return groups
}
