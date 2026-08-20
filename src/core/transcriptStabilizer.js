const STRONG_BOUNDARIES = new Set(['。', '！', '？', '.', '!', '?', ';', '；', ':', '：', '\n'])
const SOFT_BOUNDARIES = new Set([' ', '\t', ',', '，', '、'])
const MIN_BOUNDARY_COMMIT_CHARS = 4
const TRAILING_STABILITY_BUFFER = 4
const LONG_STABLE_SEGMENT_CHARS = 16
const MAX_UNCOMMITTED_TAIL_CHARS = 240
const DEFAULT_OVERLAP_TAIL_CHARS = 200
const FINALIZED_DEDUPE_TAIL_CHARS = 1200
const MIN_MOVING_WINDOW_OVERLAP_CHARS = 3
const MIN_FUZZY_OVERLAP_CHARS = 8
const MIN_RECENT_PREFIX_DEDUPE_CHARS = 24
const MIN_INTERNAL_REPEAT_CHARS = 4
const MAX_INTERNAL_REPEAT_CHARS = 80
const MIN_APPROX_OVERLAP_CHARS = 10
const MAX_APPROX_OVERLAP_CHARS = 180
const APPROX_OVERLAP_EDIT_RATIO = 0.15

function normalizeSnapshot(text) {
  return String(text || '').replace(/\r\n/g, '\n')
}

function getLongestCommonPrefixLength(left, right) {
  const maxLength = Math.min(left.length, right.length)
  let index = 0
  while (index < maxLength && left[index] === right[index]) index += 1
  return index
}

function findBoundaryIndex(text, boundaries) {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (boundaries.has(text[index])) return index + 1
  }
  return 0
}

function getCommitLength(candidate) {
  if (!candidate) return 0
  const strongBoundary = findBoundaryIndex(candidate, STRONG_BOUNDARIES)
  if (strongBoundary >= MIN_BOUNDARY_COMMIT_CHARS) return strongBoundary

  if (candidate.length > TRAILING_STABILITY_BUFFER) {
    const windowText = candidate.slice(0, candidate.length - TRAILING_STABILITY_BUFFER)
    const softBoundary = findBoundaryIndex(windowText, SOFT_BOUNDARIES)
    if (softBoundary >= MIN_BOUNDARY_COMMIT_CHARS) return softBoundary
  }

  if (candidate.length >= LONG_STABLE_SEGMENT_CHARS) {
    return candidate.length - TRAILING_STABILITY_BUFFER
  }

  return 0
}

function normalizeForOverlap(text) {
  return String(text || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001\u2026\u201c\u201d\u2018\u2019"']+/g, '')
    .toLowerCase()
}

function buildNormalizedCharMap(text) {
  const chars = []
  const source = String(text || '')
  for (let index = 0; index < source.length; index += 1) {
    const normalized = normalizeForOverlap(source[index])
    if (!normalized) continue
    for (const char of normalized) {
      chars.push({ char, index })
    }
  }
  return chars
}

function removeOriginalRange(text, start, end) {
  const left = text.slice(0, start).replace(/[ \t\u3000]+$/g, '')
  const right = text.slice(end).replace(/^[ \t\u3000]+/g, '')
  return left + right
}

function collapseOneAdjacentRepeat(text) {
  const map = buildNormalizedCharMap(text)
  const normalized = map.map((item) => item.char).join('')
  const maxUnitLength = Math.min(MAX_INTERNAL_REPEAT_CHARS, Math.floor(normalized.length / 2))

  for (let unitLength = maxUnitLength; unitLength >= MIN_INTERNAL_REPEAT_CHARS; unitLength -= 1) {
    for (let start = 0; start + unitLength * 2 <= normalized.length; start += 1) {
      const first = normalized.slice(start, start + unitLength)
      const second = normalized.slice(start + unitLength, start + unitLength * 2)
      if (first !== second) continue

      const repeatStart = map[start].index
      const repeatEnd = map[start + unitLength * 2 - 1].index + 1
      if (/[。！？.!?;；\n]/.test(text.slice(repeatStart, repeatEnd))) continue

      const removeStart = map[start + unitLength].index
      return {
        text: removeOriginalRange(text, removeStart, repeatEnd),
        changed: true,
      }
    }
  }

  return { text, changed: false }
}

export function collapseInternalTranscriptRepetitions(text, maxPasses = 8) {
  let current = String(text || '')
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const update = collapseOneAdjacentRepeat(current)
    current = update.text
    if (!update.changed) break
  }
  return current
}

function mapNormalizedLenToOriginal(original, normalizedLen) {
  let normCount = 0
  for (let i = 0; i < original.length; i += 1) {
    normCount += normalizeForOverlap(original[i]).length
    if (normCount >= normalizedLen) return i + 1
  }
  return original.length
}

function findFuzzyOverlapSkipLength(tail, head) {
  const normTail = normalizeForOverlap(tail)
  const normHead = normalizeForOverlap(head)
  const maxLen = Math.min(normTail.length, normHead.length)

  for (let len = maxLen; len >= MIN_FUZZY_OVERLAP_CHARS; len -= 1) {
    if (normTail.slice(-len) === normHead.slice(0, len)) {
      return mapNormalizedLenToOriginal(head, len)
    }
  }
  return 0
}

function boundedEditDistance(left, right, maxDistance) {
  if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex]
    let rowMinimum = current[0]
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1
      const value = Math.min(
        previous[rightIndex] + 1,
        current[rightIndex - 1] + 1,
        previous[rightIndex - 1] + substitutionCost,
      )
      current[rightIndex] = value
      rowMinimum = Math.min(rowMinimum, value)
    }
    if (rowMinimum > maxDistance) return maxDistance + 1
    previous = current
  }

  return previous[right.length]
}

function findApproximateSuffixPrefixSkipLength(tail, head) {
  const normTail = normalizeForOverlap(tail)
  const normHead = normalizeForOverlap(head)
  const maxHeadLength = Math.min(normHead.length, normTail.length + 8, MAX_APPROX_OVERLAP_CHARS)

  for (let headLength = maxHeadLength; headLength >= MIN_APPROX_OVERLAP_CHARS; headLength -= 1) {
    const allowedDistance = Math.max(2, Math.floor(headLength * APPROX_OVERLAP_EDIT_RATIO))
    const minTailLength = Math.max(MIN_APPROX_OVERLAP_CHARS, headLength - allowedDistance)
    const maxTailLength = Math.min(normTail.length, headLength + allowedDistance)
    const headPrefix = normHead.slice(0, headLength)

    for (let tailLength = maxTailLength; tailLength >= minTailLength; tailLength -= 1) {
      const tailSuffix = normTail.slice(-tailLength)
      if (tailSuffix.at(-1) !== headPrefix.at(-1)) continue
      const distance = boundedEditDistance(tailSuffix, headPrefix, allowedDistance)
      if (distance <= allowedDistance) {
        return mapNormalizedLenToOriginal(head, headLength)
      }
    }
  }

  return 0
}

function findRecentRepeatedPrefixSkipLength(tail, head) {
  const normTail = normalizeForOverlap(tail)
  const normHead = normalizeForOverlap(head)
  const maxLen = Math.min(normHead.length, normTail.length)

  for (let len = maxLen; len >= MIN_RECENT_PREFIX_DEDUPE_CHARS; len -= 1) {
    if (normTail.lastIndexOf(normHead.slice(0, len)) >= 0) {
      return mapNormalizedLenToOriginal(head, len)
    }
  }
  return 0
}

function getSuffixPrefixOverlapLength(left, right, minOverlapChars = MIN_MOVING_WINDOW_OVERLAP_CHARS) {
  const maxLength = Math.min(left.length, right.length)
  for (let length = maxLength; length >= minOverlapChars; length -= 1) {
    if (left.slice(-length) === right.slice(0, length)) return length
  }
  return 0
}

export function stripLeadingTranscriptOverlap(transcript, committedText, maxOverlapTailChars = DEFAULT_OVERLAP_TAIL_CHARS) {
  if (!transcript) return ''
  if (!committedText) return transcript

  const tail = committedText.slice(-Math.max(0, maxOverlapTailChars))
  const maxLength = Math.min(tail.length, transcript.length)

  for (let length = maxLength; length > 0; length -= 1) {
    if (tail.slice(-length) === transcript.slice(0, length)) {
      return transcript.slice(length)
    }
  }

  const fuzzySkip = findFuzzyOverlapSkipLength(tail, transcript.slice(0, maxLength))
  if (fuzzySkip > 0) return transcript.slice(fuzzySkip)

  const approximateSkip = findApproximateSuffixPrefixSkipLength(tail, transcript.slice(0, maxLength))
  if (approximateSkip > 0) return transcript.slice(approximateSkip)

  const repeatedPrefixSkip = findRecentRepeatedPrefixSkipLength(tail, transcript.slice(0, maxLength))
  return repeatedPrefixSkip > 0 ? transcript.slice(repeatedPrefixSkip) : transcript
}

export function buildWindowedTranscriptSnapshot(committedText, transcript, maxOverlapTailChars = DEFAULT_OVERLAP_TAIL_CHARS) {
  return committedText + stripLeadingTranscriptOverlap(transcript, committedText, maxOverlapTailChars)
}

export class TranscriptStabilizer {
  committedText = ''
  previousTail = ''
  lastPartialText = ''

  getCommittedText() {
    return this.committedText
  }

  process(snapshot) {
    const normalizedSnapshot = normalizeSnapshot(snapshot)
    let currentTail = normalizedSnapshot.startsWith(this.committedText)
      ? normalizedSnapshot.slice(this.committedText.length)
      : normalizedSnapshot
    const commonPrefixLength = getLongestCommonPrefixLength(this.previousTail, currentTail)
    const stablePrefix = currentTail.slice(0, commonPrefixLength)
    let finalizedText = ''
    let partialText = currentTail
    let advanced = false

    if (stablePrefix.length > 0) {
      const commitLength = getCommitLength(stablePrefix)
      if (commitLength > 0) {
        const commitCandidate = stablePrefix.slice(0, commitLength)
        finalizedText = this.commitFinalizedText(commitCandidate)
        partialText = currentTail.slice(commitCandidate.length)
        advanced = true
      }
    }

    if (!finalizedText) {
      const movingWindowOverlap = getSuffixPrefixOverlapLength(this.previousTail, currentTail)

      if (movingWindowOverlap > 0 && this.previousTail.length > movingWindowOverlap) {
        const commitCandidate = this.previousTail.slice(0, this.previousTail.length - movingWindowOverlap)
        finalizedText = this.commitFinalizedText(commitCandidate)
        partialText = currentTail
        advanced = true
      } else if (currentTail.length >= MAX_UNCOMMITTED_TAIL_CHARS) {
        const commitLength = getCommitLength(currentTail)
        if (commitLength > 0) {
          const commitCandidate = currentTail.slice(0, commitLength)
          finalizedText = this.commitFinalizedText(commitCandidate)
          partialText = currentTail.slice(commitCandidate.length)
          advanced = true
        }
      }
    }

    this.previousTail = partialText
    this.lastPartialText = partialText
    return { finalizedText, partialText, advanced }
  }

  flush(snapshot) {
    const normalizedSnapshot = normalizeSnapshot(snapshot)
    const remainingText = normalizedSnapshot.startsWith(this.committedText)
      ? normalizedSnapshot.slice(this.committedText.length)
      : normalizedSnapshot

    const finalizedText = this.commitFinalizedText(remainingText)
    this.previousTail = ''
    this.lastPartialText = ''
    return { finalizedText, partialText: '', advanced: Boolean(remainingText) }
  }

  reset() {
    this.committedText = ''
    this.previousTail = ''
    this.lastPartialText = ''
  }

  buildPartialText(snapshot) {
    return snapshot.startsWith(this.committedText)
      ? snapshot.slice(this.committedText.length)
      : this.lastPartialText
  }

  commitFinalizedText(text) {
    const cleanedText = collapseInternalTranscriptRepetitions(text)
    const finalizedText = stripLeadingTranscriptOverlap(cleanedText, this.committedText, FINALIZED_DEDUPE_TAIL_CHARS)
    this.committedText += finalizedText
    return finalizedText
  }
}
