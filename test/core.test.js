import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyReplacementRules } from '../src/core/replacementRules.js'
import { RollingAudioBuffer, VoiceActivityGate, getPcm16Rms, isPcm16Silent } from '../src/core/audio.js'
import { buildWindowedTranscriptSnapshot, collapseInternalTranscriptRepetitions, TranscriptStabilizer } from '../src/core/transcriptStabilizer.js'
import { buildCorrectionMessages, shouldTriggerCorrection, splitCorrectionBatch } from '../src/core/correction.js'
import { buildWhisperPrompt } from '../src/core/whisperPrompt.js'

test('applyReplacementRules applies enabled rules only', () => {
  const text = applyReplacementRules('今天讨论 Q one 和错词。', [
    { from: 'Q one', to: 'Qwen', enabled: true },
    { from: '错词', to: '正确词', enabled: false },
  ])
  assert.equal(text, '今天讨论 Qwen 和错词。')
})

test('buildWindowedTranscriptSnapshot strips repeated overlap', () => {
  assert.equal(
    buildWindowedTranscriptSnapshot('你好，今天讨论实时转录', '实时转录和纠错。'),
    '你好，今天讨论实时转录和纠错。',
  )
})

test('buildWindowedTranscriptSnapshot strips repeated prefix found in recent committed text', () => {
  const committed = '这个题是让我们分析概括的一些问题\n对吧\n在提出对策\n'
  const windowText = '这个题是让我们分析概括的一些问题\n对吧\n在提出对策\n这个是让分析指出原因\n'
  assert.equal(
    buildWindowedTranscriptSnapshot(committed, windowText),
    `${committed}这个是让分析指出原因\n`,
  )
})

test('buildWindowedTranscriptSnapshot strips approximate repeated ASR overlap', () => {
  const committed = '那么在这儿呢，我们也给同学们看一看。'
  const windowText = '那么在这呢，我们也给同学们看一看咱们这个选调生的一个考试时间啊。'
  assert.equal(
    buildWindowedTranscriptSnapshot(committed, windowText),
    `${committed}咱们这个选调生的一个考试时间啊。`,
  )
})

test('TranscriptStabilizer commits stable prefix on repeated snapshots', () => {
  const stabilizer = new TranscriptStabilizer()
  assert.equal(stabilizer.process('这是一个稳定句子。尾部还在变化').finalizedText, '')
  const update = stabilizer.process('这是一个稳定句子。尾部还在变动')
  assert.equal(update.finalizedText, '这是一个稳定句子。')
})

test('TranscriptStabilizer commits text that leaves a moving audio window', () => {
  const stabilizer = new TranscriptStabilizer()
  assert.equal(stabilizer.process('今天讨论实时转录').finalizedText, '')
  const update = stabilizer.process('实时转录和AI纠错')
  assert.equal(update.finalizedText, '今天讨论')
  assert.equal(stabilizer.getCommittedText(), '今天讨论')
  assert.equal(update.partialText, '实时转录和AI纠错')
})

test('TranscriptStabilizer does not finalize rewritten ASR hypothesis as duplicate text', () => {
  const stabilizer = new TranscriptStabilizer()
  stabilizer.process('是有优势的啊，OK。啊。好，那么在这儿呢就给')
  const update = stabilizer.process('是的啊，OK啊。好，那么在这儿呢，就给大家把我们选调的这种')

  assert.equal(update.finalizedText, '')
  assert.equal(stabilizer.getCommittedText(), '')
  assert.equal(update.partialText, '是的啊，OK啊。好，那么在这儿呢，就给大家把我们选调的这种')
})

test('TranscriptStabilizer keeps committing after a long transcript', () => {
  const stabilizer = new TranscriptStabilizer()
  const longCommitted = '已经提交的长段落。'.repeat(300)
  stabilizer.flush(longCommitted)

  assert.equal(stabilizer.process(`${longCommitted}新的窗口文本正在识别。`).finalizedText, '')
  const update = stabilizer.process(`${longCommitted}新的窗口文本正在识别。并继续增长`)

  assert.ok(update.finalizedText.length > 0)
  assert.ok(stabilizer.getCommittedText().length > longCommitted.length)
})

test('TranscriptStabilizer does not finalize a repeated window prefix twice', () => {
  const stabilizer = new TranscriptStabilizer()
  const committed = '这个题是让我们分析概括的一些问题\n对吧\n在提出对策\n'
  stabilizer.flush(committed)

  const repeatedWindow = '这个题是让我们分析概括的一些问题\n对吧\n在提出对策\n这个是让分析指出原因\n'
  assert.equal(stabilizer.process(repeatedWindow).finalizedText, '')

  const update = stabilizer.process(`${repeatedWindow}在提出对策\n`)
  assert.equal(update.finalizedText.includes('这个题是让我们分析概括的一些问题'), false)
  assert.ok(stabilizer.getCommittedText().startsWith(committed))
})

test('collapseInternalTranscriptRepetitions removes adjacent Whisper loops', () => {
  assert.equal(
    collapseInternalTranscriptRepetitions('国务院可以干嘛进行中可以干嘛 进行中局裁决'),
    '国务院可以干嘛进行中局裁决',
  )
})

test('TranscriptStabilizer cleans repeated text before committing', () => {
  const stabilizer = new TranscriptStabilizer()
  const repeated = '国务院可以干嘛进行中可以干嘛 进行中局裁决。'
  stabilizer.flush(repeated)
  assert.equal(stabilizer.getCommittedText(), '国务院可以干嘛进行中局裁决。')
})

test('buildWhisperPrompt uses user hints only by default', () => {
  const prompt = buildWhisperPrompt({
    userPrompt: '专有名词：Qwen、Ollama',
    committedText: '第一段已经确认。第二段作为上下文。',
  })

  assert.equal(prompt, '专有名词：Qwen、Ollama')
})

test('buildWhisperPrompt can include a bounded committed tail when requested', () => {
  const prompt = buildWhisperPrompt({
    userPrompt: '专有名词：Qwen、Ollama',
    committedText: '第一段已经确认。第二段作为上下文。',
    maxContextChars: 8,
  })

  assert.equal(prompt, '专有名词：Qwen、Ollama\n二段作为上下文。')
})

test('buildWhisperPrompt omits empty prompt parts', () => {
  assert.equal(buildWhisperPrompt({ committedText: '  已确认文本  ' }), '')
  assert.equal(buildWhisperPrompt({ userPrompt: '  术语表  ' }), '术语表')
})

test('shouldTriggerCorrection triggers by size or time', () => {
  assert.equal(shouldTriggerCorrection({ pendingChars: 79, elapsedMs: 2500 }), false)
  assert.equal(shouldTriggerCorrection({ pendingChars: 80, elapsedMs: 10 }), true)
  assert.equal(shouldTriggerCorrection({ pendingChars: 10, elapsedMs: 3000 }), true)
})

test('splitCorrectionBatch holds an unfinished trailing sentence', () => {
  const text = '第一句已经完整。\n第二句刚说到一半，要把题干和材料有机结合，然后最终'
  const batch = splitCorrectionBatch(text)
  assert.equal(batch.readyText, '第一句已经完整。\n')
  assert.equal(batch.heldText, '第二句刚说到一半，要把题干和材料有机结合，然后最终')
})

test('splitCorrectionBatch flushes the unfinished tail when forced', () => {
  const text = '要把题干和材料有机结合，然后最终'
  const batch = splitCorrectionBatch(text, { force: true })
  assert.equal(batch.readyText, text)
  assert.equal(batch.heldText, '')
})

test('splitCorrectionBatch caps forced batches', () => {
  const text = '第一段已经很长，'.repeat(100)
  const batch = splitCorrectionBatch(text, { force: true, maxReadyChars: 120 })
  assert.ok(batch.readyText.length <= 120)
  assert.ok(batch.heldText.length > 0)
  assert.equal(batch.readyText + batch.heldText, text)
})

test('splitCorrectionBatch keeps a tail even without punctuation', () => {
  const text = '这是一段没有标点但是已经足够长的口语文本'.repeat(8)
  const batch = splitCorrectionBatch(text)
  assert.ok(batch.readyText.length > 0)
  assert.ok(batch.heldText.length > 0)
  assert.equal(batch.readyText + batch.heldText, text)
})

test('buildCorrectionMessages asks the model to polish spoken disfluencies', () => {
  const messages = buildCorrectionMessages({
    userPrompt: '',
    rules: [],
    correctedContext: '',
    newText: '专专专业对不对啊',
    language: 'zh',
  })
  const systemPrompt = messages[0].content
  assert.match(systemPrompt, /口癖/)
  assert.match(systemPrompt, /口吃/)
  assert.match(systemPrompt, /无意义换行/)
  assert.match(systemPrompt, /标点/)
})

test('RollingAudioBuffer can trim to recent audio', () => {
  const buffer = new RollingAudioBuffer(10_000)
  buffer.add(new ArrayBuffer(1), 1000)
  buffer.add(new ArrayBuffer(1), 1000)
  buffer.add(new ArrayBuffer(1), 1000)
  buffer.trimToRecent(2000)
  assert.equal(buffer.getDurationMs(), 2000)
  assert.equal(buffer.getItems().length, 2)
})

test('PCM silence detection uses normalized RMS', () => {
  assert.equal(getPcm16Rms(makePcm16([0, 0, 0])), 0)
  assert.equal(isPcm16Silent(makePcm16([0, 0, 0])), true)
  assert.equal(isPcm16Silent(makePcm16([8000, -8000, 8000])), false)
})

test('VoiceActivityGate drops long silence but keeps speech tail', () => {
  const gate = new VoiceActivityGate({ rmsThreshold: 0.01, silenceHangoverMs: 500 })
  assert.equal(gate.accept(makePcm16([0, 0, 0]), 250).keep, false)

  const speech = gate.accept(makePcm16([3000, -3000, 3000]), 250)
  assert.equal(speech.keep, true)
  assert.equal(speech.speech, true)

  const firstTail = gate.accept(makePcm16([0, 0, 0]), 250)
  assert.equal(firstTail.keep, true)
  assert.equal(firstTail.trailingSilence, true)

  const secondTail = gate.accept(makePcm16([0, 0, 0]), 250)
  assert.equal(secondTail.keep, true)
  assert.equal(secondTail.trailingSilence, true)

  assert.equal(gate.accept(makePcm16([0, 0, 0]), 250).keep, false)
})

function makePcm16(values) {
  return Int16Array.from(values).buffer
}
