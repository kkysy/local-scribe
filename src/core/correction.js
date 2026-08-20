export function buildCorrectionMessages({ userPrompt, rules, correctedContext, newText, language = 'zh' }) {
  const ruleLines = (rules || [])
    .filter((rule) => rule.enabled !== false && rule.from)
    .map((rule) => `- ${rule.from} => ${rule.to || ''}`)
    .join('\n')

  return [
    {
      role: 'system',
      content: [
        '你是本地实时转录校对器。',
        '你的任务是把语音识别出来的口语文本整理成自然、准确、可读的书面化转录稿。',
        '修正明显的语音识别错误、专有名词、同音错字和错别字。',
        '删除不承载语义的口癖、语气词和拖音，例如“对吧”“对不对啊”“啊”“嗯”“呃”“这个”“那个”“就是说”等；如果这些词确实表达强调或问答关系，可以保留必要部分。',
        '合并口吃、重复和误触发片段，例如“专专专业”改为“专业”，“只有应届生能报啊 只有应届生能报啊”只保留一次。',
        '整理断句：去掉 Whisper 产生的无意义换行，把同一句合并；根据语义补充标点。',
        '保留原文事实、顺序和语气强弱，不新增事实，不扩写，不总结，不改变原意。',
        '不要输出解释、Markdown、项目符号、角色名、特殊标签或模型停止符。',
        '只返回校对后的纯文本结果，不要加任何前缀、后缀或说明。',
        '',
        '【语言规则 —— 最高优先级】',
        '无论输入是什么语言，你的最终输出必须是纯中文。',
        '遇到非中文内容（英文、日文、韩文等），先准确翻译为中文，再按纠错规则整理。',
        '遇到中英混杂输入，将非中文部分翻译为中文，中文部分直接校对，输出纯中文。',
        '翻译必须保留原文事实、语义和语气，不添加也不遗漏信息。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        userPrompt ? `本次内容提示：\n${userPrompt}` : '',
        ruleLines ? `人工硬替换词表（必须遵守）：\n${ruleLines}` : '',
        correctedContext ? `已纠错上文：\n${correctedContext}` : '',
        `待校对新增文本：\n${newText}`,
      ].filter(Boolean).join('\n\n'),
    },
  ]
}

export function shouldTriggerCorrection({ pendingChars, elapsedMs, minChars = 80, intervalMs = 3000 }) {
  return pendingChars >= minChars || elapsedMs >= intervalMs
}

const CORRECTION_BOUNDARIES = new Set(['。', '！', '？', '.', '!', '?', ';', '；', '\n'])
const SOFT_CORRECTION_BOUNDARIES = new Set(['，', ',', '、', ':', '：'])
const DEFAULT_HOLD_TAIL_CHARS = 80
const DEFAULT_MAX_READY_CHARS = 1200
const MIN_READY_CHARS = 40
const MIN_BOUNDARY_READY_CHARS = 4

export function splitCorrectionBatch(text, options = {}) {
  const source = String(text || '')
  if (!source.trim()) return { readyText: '', heldText: source }

  const holdTailChars = Math.max(0, options.holdTailChars ?? DEFAULT_HOLD_TAIL_CHARS)
  const minReadyChars = Math.max(0, options.minReadyChars ?? MIN_READY_CHARS)
  const maxReadyChars = Math.max(minReadyChars, options.maxReadyChars ?? DEFAULT_MAX_READY_CHARS)

  if (options.force) {
    const splitIndex = findSplitIndexAtOrBefore(source, maxReadyChars)
    return {
      readyText: source.slice(0, splitIndex),
      heldText: source.slice(splitIndex),
    }
  }

  const strongBoundaryIndex = findLastBoundaryIndex(source, CORRECTION_BOUNDARIES)

  if (strongBoundaryIndex >= MIN_BOUNDARY_READY_CHARS) {
    const splitIndex = Math.min(strongBoundaryIndex, findSplitIndexAtOrBefore(source, maxReadyChars))
    return {
      readyText: source.slice(0, splitIndex),
      heldText: source.slice(splitIndex),
    }
  }

  if (source.length <= holdTailChars + minReadyChars) {
    return { readyText: '', heldText: source }
  }

  const fallbackLimit = Math.max(minReadyChars, source.length - holdTailChars)
  const softBoundaryIndex = findLastBoundaryIndex(source.slice(0, fallbackLimit), SOFT_CORRECTION_BOUNDARIES)
  const splitIndex = Math.min(
    softBoundaryIndex >= minReadyChars ? softBoundaryIndex : fallbackLimit,
    findSplitIndexAtOrBefore(source, maxReadyChars),
  )

  return {
    readyText: source.slice(0, splitIndex),
    heldText: source.slice(splitIndex),
  }
}

function findLastBoundaryIndex(text, boundaries) {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (boundaries.has(text[index])) return index + 1
  }
  return 0
}

function findSplitIndexAtOrBefore(text, limit) {
  if (text.length <= limit) return text.length

  const limited = text.slice(0, limit)
  const strongBoundaryIndex = findLastBoundaryIndex(limited, CORRECTION_BOUNDARIES)
  if (strongBoundaryIndex >= MIN_BOUNDARY_READY_CHARS) return strongBoundaryIndex

  const softBoundaryIndex = findLastBoundaryIndex(limited, SOFT_CORRECTION_BOUNDARIES)
  if (softBoundaryIndex >= MIN_READY_CHARS) return softBoundaryIndex

  return limit
}
