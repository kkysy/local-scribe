export function normalizeRule(rule) {
  return {
    id: rule.id || cryptoRandomId(),
    from: String(rule.from || ''),
    to: String(rule.to || ''),
    enabled: rule.enabled !== false,
  }
}

export function applyReplacementRules(text, rules) {
  let next = String(text || '')
  for (const rule of rules || []) {
    if (!rule || rule.enabled === false || !rule.from) continue
    next = next.split(rule.from).join(rule.to || '')
  }
  return next
}

export function cryptoRandomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
