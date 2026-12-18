import { describe, expect, it } from 'vitest'
import { conversationMarkdown, toolCallLines } from './conversationMarkdown'
import type { CopilotMessage } from '@/services/copilot/types'

describe('toolCallLines', () => {
  it('keeps a tool without arguments on one line', () => {
    expect(toolCallLines('get_cluster_overview', undefined)).toEqual(['- 🔧 `get_cluster_overview`'])
    expect(toolCallLines('get_cluster_overview', {})).toEqual(['- 🔧 `get_cluster_overview`'])
  })

  it('puts short arguments on the same line', () => {
    expect(toolCallLines('get_pod_logs', { namespace: 'shop', name: 'api-7d9' })).toEqual([
      '- 🔧 `get_pod_logs` `{"namespace":"shop","name":"api-7d9"}`',
    ])
  })

  it('puts long arguments in a JSON block under the tool', () => {
    const query = 'sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="shop",container!=""}[5m])) > 0.5'
    const lines = toolCallLines('query_metrics', { query, range: '1h' })
    expect(lines[0]).toBe('- 🔧 `query_metrics`')
    expect(lines[1]).toBe('  ```json')
    expect(lines).toContain(`    "query": ${JSON.stringify(query)},`)
    expect(lines[lines.length - 1]).toBe('  ```')
  })
})

describe('conversationMarkdown', () => {
  it('writes each turn with the arguments of the tools it called', () => {
    const messages = [
      { id: 'u1', role: 'user', content: 'why is api failing?', timestamp: new Date('invalid') },
      {
        id: 'a1',
        role: 'assistant',
        content: 'It is crash-looping.',
        timestamp: new Date('invalid'),
        toolCalls: [{ id: 't1', name: 'get_resource_describe', input: { type: 'pods', namespace: 'shop', name: 'api-7d9' } }],
      },
    ] as unknown as CopilotMessage[]
    expect(conversationMarkdown(messages, 'API down')).toBe(
      [
        '# API down',
        '',
        '## You',
        '',
        'why is api failing?',
        '',
        '## Kobi',
        '',
        'It is crash-looping.',
        '',
        '- 🔧 `get_resource_describe` `{"type":"pods","namespace":"shop","name":"api-7d9"}`',
        '',
      ].join('\n'),
    )
  })
})

describe('conversationMarkdown heading', () => {
  it('folds a title that spans lines onto one heading', () => {
    const md = conversationMarkdown([], 'Diagnose this insight in detail.\n\nInsigh…')
    expect(md.split('\n')[0]).toBe('# Diagnose this insight in detail. Insigh…')
  })

  it('falls back to a generic heading when there is no title', () => {
    expect(conversationMarkdown([], '  ').split('\n')[0]).toBe('# Kobi conversation')
  })
})
