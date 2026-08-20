const DEFAULT_CONTEXT_CHARS = 0

export function buildWhisperPrompt(options = {}) {
  const userPrompt = String(options.userPrompt || '').trim()
  const committedText = String(options.committedText || '').trim()
  const maxContextChars = Number.isFinite(options.maxContextChars)
    ? Math.max(0, options.maxContextChars)
    : DEFAULT_CONTEXT_CHARS

  const context = maxContextChars > 0
    ? committedText.slice(-maxContextChars).trim()
    : ''

  return [userPrompt, context].filter(Boolean).join('\n')
}
