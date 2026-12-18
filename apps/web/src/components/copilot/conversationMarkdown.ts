import type { CopilotMessage } from '@/services/copilot/types'

// conversationMarkdown: the visible transcript as Markdown, what the panel's
// export downloads for postmortems and RCA docs.
export function conversationMarkdown(messages: CopilotMessage[], title: string | null): string {
  // A title taken from the first message can span lines; a Markdown heading
  // cannot, so it is folded onto one.
  const heading = (title || '').replace(/\s+/g, ' ').trim() || 'Kobi conversation'
  const lines: string[] = [`# ${heading}`, '']
  // Per-message time turns the export into a real timeline (postmortems / RCA).
  const stamp = (m: CopilotMessage) =>
    m.timestamp instanceof Date && !Number.isNaN(m.timestamp.getTime())
      ? ` · ${m.timestamp.toLocaleString()}`
      : ''
  for (const m of messages) {
    if (m.kind === 'compact-notice') {
      lines.push('> _(conversation compacted here)_', '')
      continue
    }
    if (m.kind === 'maxrounds-notice') {
      lines.push(`> _(reached the tool-step limit${m.maxRoundsLimit ? ` of ${m.maxRoundsLimit}` : ''} here — investigation paused)_`, '')
      continue
    }
    if (m.role === 'user' && (m.content ?? '').trim()) {
      lines.push(`## You${stamp(m)}`, '', m.content.trim(), '')
    } else if (m.role === 'assistant' && (m.content ?? '').trim()) {
      lines.push(`## Kobi${stamp(m)}`, '', m.content.trim(), '')
    }
    if (m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        lines.push(...toolCallLines(tc.name, tc.input))
      }
      lines.push('')
    }
    if (m.failure) {
      const lead =
        m.failure.kind === 'busy' ? 'Kobi was busy' : m.failure.kind === 'credits' ? 'Out of AI credits' : "Kobi couldn't finish"
      lines.push(`> _(${lead}: ${m.failure.message})_`, '')
    }
  }
  return lines.join('\n')
}

// A short argument list stays on the tool's line; a long one (a PromQL query,
// several fields) goes in a JSON block under it. Before, the export kept only
// the tool's name, so a reader could not tell which object or query a step
// read (beta feedback: «exported conversations not preserving tool arguments»).
const INLINE_ARGS_MAX = 120

export function toolCallLines(name: string, input: Record<string, unknown> | undefined): string[] {
  const head = `- 🔧 \`${name}\``
  if (!input || Object.keys(input).length === 0) return [head]
  const inline = JSON.stringify(input)
  if (inline.length <= INLINE_ARGS_MAX && !inline.includes('`')) return [`${head} \`${inline}\``]
  const block = JSON.stringify(input, null, 2).split('\n').map((l) => `  ${l}`)
  return [head, '  ```json', ...block, '  ```']
}
