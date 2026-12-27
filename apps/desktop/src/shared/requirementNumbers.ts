/** Normalize a user/LLM-entered business requirement number; undefined means absent or invalid. */
export function normalizeRequirementNo(value: string | undefined | null): string | undefined {
  let raw = String(value ?? '').normalize('NFKC').trim()
  if (!raw) return undefined
  raw = raw.replace(/^(?:需求号|需求编号|编号)\s*[:：#]?\s*/u, '')
  raw = raw
    .replace(/[\s\u3000]+/g, '-')
    .replace(/^[#.:：、\-]+/, '')
    .replace(/[.。:：、\-]+$/, '')
    .toUpperCase()
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._\-\/]{0,31}$/u.test(raw)) return undefined
  return raw
}

/**
 * Extract explicit requirement numbers such as REQ-001, SRS-1.2 or 需求002
 * from one user message. Plain list ordinals (1. / 2.) are intentionally not
 * treated as requirement numbers.
 */
export function extractExplicitRequirementNos(text: string): string[] {
  const found = new Set<string>()
  const pattern = /(?:REQ|SRS|BR|FR|NFR|需求(?:号|编号)?)\s*[:：#]?\s*[-_]?\s*\d+(?:\.\d+)*(?![个条项])/gi
  for (const match of String(text || '').matchAll(pattern)) {
    const normalized = normalizeRequirementNo(match[0])
    if (normalized) found.add(normalized)
  }
  return [...found]
}
