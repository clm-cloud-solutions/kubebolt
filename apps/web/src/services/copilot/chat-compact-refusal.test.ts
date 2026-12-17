import { afterEach, describe, expect, it, vi } from 'vitest'
import { compactCopilotSession, CopilotRefusal } from './chat'
import type { CopilotMessage } from './types'

// «New session with summary» says the server's refusals as the chat does, not
// as «copilot compact failed (429): {…}».
const originalFetch = globalThis.fetch

const messages: CopilotMessage[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: new Date() }]

function answer(status: number, body: unknown) {
  globalThis.fetch = vi.fn(
    async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  ) as unknown as typeof fetch
}

describe('compactCopilotSession — refusals', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("passes on the server's words when its questions are all taken", async () => {
    const words = 'Kobi is already answering as many questions as it allows at once.'
    answer(429, { error: words, limitType: 'concurrent_turns' })
    let refusal: unknown
    try {
      await compactCopilotSession(messages, true)
    } catch (err) {
      refusal = err
    }
    expect(refusal).toBeInstanceOf(CopilotRefusal)
    expect((refusal as CopilotRefusal).kind).toBe('busy')
    expect((refusal as CopilotRefusal).message).toBe(words)
  })

  it('surfaces any other error body as it is', async () => {
    answer(413, { error: 'the conversation is too large to send to Kobi; start a new conversation' })
    await expect(compactCopilotSession(messages, true)).rejects.toThrow(
      'the conversation is too large to send to Kobi; start a new conversation',
    )
  })
})
