import { RollingAudioBuffer, VoiceActivityGate, blobToBase64, buildPcmWavBlob, downsampleToPcm16, isPcm16Silent } from '/src/core/audio.js'
import { applyReplacementRules, cryptoRandomId, normalizeRule } from '/src/core/replacementRules.js'
import { buildCorrectionMessages, shouldTriggerCorrection, splitCorrectionBatch } from '/src/core/correction.js'
import { buildWindowedTranscriptSnapshot, collapseInternalTranscriptRepetitions, stripLeadingTranscriptOverlap, TranscriptStabilizer } from '/src/core/transcriptStabilizer.js'
import { buildWhisperPrompt } from '/src/core/whisperPrompt.js'
import { formatFileSize, isSupportedMediaFile } from '/src/core/mediaFile.js'

const SAMPLE_RATE = 16000
const MAX_WINDOW_MS = 20_000
const ACTIVE_AUDIO_TAIL_MS = 3_000
const WHISPER_CONTEXT_CHARS = 64
const TRANSCRIBE_INTERVAL_MS = 1500
const CORRECTION_INTERVAL_MS = 15_000
const CORRECTION_MIN_CHARS = 180
const CORRECTION_MAX_BATCH_CHARS = 600
const CORRECTION_CONTEXT_CHARS = 1200
const FINAL_CORRECTION_MAX_PASSES = 20
const VAD_RMS_THRESHOLD = 0.004
const VAD_SILENCE_HANGOVER_MS = 800

const els = {
  whisperStatus: document.querySelector('#whisperStatus'),
  ollamaStatus: document.querySelector('#ollamaStatus'),
  recordingStatus: document.querySelector('#recordingStatus'),
  audioSource: document.querySelector('#audioSource'),
  audioDeviceRow: document.querySelector('#audioDeviceRow'),
  audioDevice: document.querySelector('#audioDevice'),
  mediaFile: document.querySelector('#mediaFile'),
  fileMessage: document.querySelector('#fileMessage'),
  transcribeFileBtn: document.querySelector('#transcribeFileBtn'),
  ollamaModel: document.querySelector('#ollamaModel'),
  language: document.querySelector('#language'),
  userPrompt: document.querySelector('#userPrompt'),
  binaryPath: document.querySelector('#binaryPath'),
  modelPath: document.querySelector('#modelPath'),
  runtimePort: document.querySelector('#runtimePort'),
  startRuntimeBtn: document.querySelector('#startRuntimeBtn'),
  runtimeMessage: document.querySelector('#runtimeMessage'),
  startBtn: document.querySelector('#startBtn'),
  stopBtn: document.querySelector('#stopBtn'),
  volumeBar: document.querySelector('#volumeBar'),
  latencyText: document.querySelector('#latencyText'),
  charsText: document.querySelector('#charsText'),
  transcriptText: document.querySelector('#transcriptText'),
  partialText: document.querySelector('#partialText'),
  transcriptSurface: document.querySelector('.transcript-surface'),
  rulesList: document.querySelector('#rulesList'),
  addRuleBtn: document.querySelector('#addRuleBtn'),
  ruleTemplate: document.querySelector('#ruleTemplate'),
  saveSessionBtn: document.querySelector('#saveSessionBtn'),
  downloadTxtBtn: document.querySelector('#downloadTxtBtn'),
  tabs: [...document.querySelectorAll('.tab')],
}

const state = {
  config: null,
  isRecording: false,
  isFileTranscribing: false,
  activeTab: 'corrected',
  rawTranscript: '',
  rawPartial: '',
  ruleAppliedTranscript: '',
  correctedTranscript: '',
  correctingTail: '',
  failedCorrectionTail: '',
  lastCorrectedSourceLength: 0,
  lastCorrectionAt: 0,
  rules: [],
  sessionId: '',
  stream: null,
  audioContext: null,
  sourceNode: null,
  processorNode: null,
  gainNode: null,
  audioBuffer: new RollingAudioBuffer(MAX_WINDOW_MS),
  stabilizer: new TranscriptStabilizer(),
  transcribeTimer: null,
  inFlightTranscribe: false,
  hasPendingAudio: false,
  inFlightCorrection: false,
  correctionPromise: null,
  latestWindowText: '',
  correctionTimer: null,
  vadGate: new VoiceActivityGate({
    rmsThreshold: VAD_RMS_THRESHOLD,
    silenceHangoverMs: VAD_SILENCE_HANGOVER_MS,
  }),
}

await init()

async function init() {
  bindEvents()
  loadLocalDraft()
  await loadConfig()
  renderAudioSourceControls()
  await refreshAudioDevices()
  await refreshRuntimeStatus()
  await refreshOllamaModels()
  renderRules()
  renderTranscript()
}

function bindEvents() {
  els.startRuntimeBtn.addEventListener('click', startRuntime)
  els.audioSource.addEventListener('change', () => {
    renderAudioSourceControls()
    void refreshAudioDevices()
  })
  els.startBtn.addEventListener('click', startRecording)
  els.stopBtn.addEventListener('click', stopRecording)
  els.mediaFile.addEventListener('change', updateSelectedFileMessage)
  els.transcribeFileBtn.addEventListener('click', transcribeSelectedFile)
  els.addRuleBtn.addEventListener('click', () => {
    state.rules.push(normalizeRule({ from: '', to: '', enabled: true }))
    persistDraft()
    renderRules()
  })
  els.saveSessionBtn.addEventListener('click', saveSession)
  els.downloadTxtBtn.addEventListener('click', downloadTxt)
  els.tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      state.activeTab = tab.dataset.tab
      els.tabs.forEach((item) => item.classList.toggle('active', item === tab))
      renderTranscript({ forceScroll: true })
    })
  })

  for (const input of [els.userPrompt, els.language]) {
    input.addEventListener('input', persistDraft)
  }
}

async function loadConfig() {
  const config = await apiGet('/api/config')
  state.config = config
  els.binaryPath.value = config.whisper.binaryPath
  els.modelPath.value = config.whisper.modelPath
  els.runtimePort.value = config.whisper.port
}

async function refreshRuntimeStatus() {
  try {
    const status = await apiGet('/api/runtime/status')
    setStatus(els.whisperStatus, `ASR: ${status.reachable ? '已连接' : status.status}`, status.reachable ? 'ok' : status.status === 'error' ? 'bad' : 'warn')
    if (!status.binaryExists || !status.modelExists) {
      setStatus(els.whisperStatus, `ASR: 路径待确认`, 'warn')
    }
  els.runtimeMessage.textContent = status.message || ''
  } catch (error) {
    setStatus(els.whisperStatus, `ASR: ${error.message}`, 'bad')
    els.runtimeMessage.textContent = error.message
  }
}

async function refreshAudioDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const inputs = devices.filter((device) => device.kind === 'audioinput')
    els.audioDevice.innerHTML = ''
    for (const device of inputs) {
      const option = document.createElement('option')
      option.value = device.deviceId
      option.textContent = device.label || `输入设备 ${els.audioDevice.length + 1}`
      els.audioDevice.append(option)
    }
    if (inputs.length === 0) {
      els.audioDevice.innerHTML = '<option value="">未发现输入设备</option>'
    }
  } catch {
    els.audioDevice.innerHTML = '<option value="">无法读取设备列表</option>'
  }
}

function renderAudioSourceControls() {
  els.audioDeviceRow.hidden = els.audioSource.value !== 'device'
}

async function refreshOllamaModels() {
  try {
    const payload = await apiGet('/api/ollama/tags')
    const models = Array.isArray(payload.models) ? payload.models : []
    els.ollamaModel.innerHTML = ''
    for (const model of models) {
      const option = document.createElement('option')
      option.value = model.name
      option.textContent = model.name
      els.ollamaModel.append(option)
    }
    if (models.length === 0) {
      const option = document.createElement('option')
      option.value = ''
      option.textContent = '未发现模型'
      els.ollamaModel.append(option)
      setStatus(els.ollamaStatus, 'Ollama: 无模型', 'warn')
      return
    }
    setStatus(els.ollamaStatus, `Ollama: ${models.length} 个模型`, 'ok')
  } catch (error) {
    els.ollamaModel.innerHTML = '<option value="">Ollama 不可用</option>'
    setStatus(els.ollamaStatus, 'Ollama: 未连接', 'bad')
  }
}

async function startRuntime() {
  try {
    els.startRuntimeBtn.disabled = true
    els.startRuntimeBtn.textContent = '连接中...'
    setStatus(els.whisperStatus, 'ASR: 启动中', 'warn')
    els.runtimeMessage.textContent = '正在检查端口并启动 Fun-ASR-Nano，首次下载和加载模型可能需要一些时间。'
    const result = await apiPost('/api/runtime/start', {
      runtime: state.config?.whisper?.runtime,
      binaryPath: els.binaryPath.value.trim(),
      modelPath: els.modelPath.value.trim(),
      port: Number(els.runtimePort.value || 8177),
    })
    setStatus(els.whisperStatus, result.success ? 'ASR: 已连接' : `ASR: ${result.error || '启动失败'}`, result.success ? 'ok' : 'bad')
    els.runtimeMessage.textContent = result.status?.message || result.error || ''
    return result
  } catch (error) {
    setStatus(els.whisperStatus, `ASR: ${error.message}`, 'bad')
    els.runtimeMessage.textContent = error.message
    throw error
  } finally {
    els.startRuntimeBtn.disabled = false
    els.startRuntimeBtn.textContent = '启动 / 连接 ASR'
  }
}

async function startRecording() {
  if (state.isRecording || state.isFileTranscribing) return
  const runtime = await startRuntime().catch(() => null)
  if (!runtime?.success) {
    setStatus(els.recordingStatus, 'ASR 未就绪', 'bad')
    return
  }

  resetSession()
  try {
    state.stream = await getAudioStream()
    state.audioContext = new AudioContext()
    await state.audioContext.resume()
    state.sourceNode = state.audioContext.createMediaStreamSource(state.stream)
    state.processorNode = state.audioContext.createScriptProcessor(4096, 1, 1)
    state.gainNode = state.audioContext.createGain()
    state.gainNode.gain.value = 0

    state.processorNode.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0)
      const pcm = downsampleToPcm16(input, state.audioContext.sampleRate, SAMPLE_RATE)
      const durationMs = (new Int16Array(pcm).length / SAMPLE_RATE) * 1000
      const vad = state.vadGate.accept(pcm, durationMs)
      if (vad.keep) {
        state.audioBuffer.add(pcm, durationMs)
        state.hasPendingAudio = true
      }
      updateVolume(input)
    }

    state.sourceNode.connect(state.processorNode)
    state.processorNode.connect(state.gainNode)
    state.gainNode.connect(state.audioContext.destination)
    state.isRecording = true
    state.transcribeTimer = setInterval(() => void transcribeWindow(false), TRANSCRIBE_INTERVAL_MS)
    state.correctionTimer = setInterval(() => void runCorrection(false), 1000)

    els.startBtn.disabled = true
    els.stopBtn.disabled = false
    setStatus(els.recordingStatus, '录制中', 'ok')
  } catch (error) {
    stopAudioGraph()
    setStatus(els.recordingStatus, `录制失败: ${error.message}`, 'bad')
  }
}

function updateSelectedFileMessage() {
  const file = els.mediaFile.files?.[0]
  if (!file) {
    els.fileMessage.textContent = '文件不会上传至互联网；仅在本机 ASR 服务的临时目录中处理，完成后自动删除。'
    return
  }
  if (!isSupportedMediaFile(file)) {
    els.fileMessage.textContent = `暂不支持 ${file.name}。请选择常见音频或视频格式。`
    return
  }
  els.fileMessage.textContent = `已选择：${file.name}（${formatFileSize(file.size)}）。将只发送到本机 ASR 服务。`
}

async function transcribeSelectedFile() {
  if (state.isRecording || state.isFileTranscribing) return
  const file = els.mediaFile.files?.[0]
  if (!file) {
    setStatus(els.recordingStatus, '请选择音频或视频文件', 'warn')
    return
  }
  if (!isSupportedMediaFile(file)) {
    setStatus(els.recordingStatus, '不支持该文件格式', 'bad')
    return
  }

  const runtime = await startRuntime().catch(() => null)
  if (!runtime?.success) {
    setStatus(els.recordingStatus, 'ASR 未就绪', 'bad')
    return
  }

  state.isFileTranscribing = true
  resetSession()
  els.startBtn.disabled = true
  els.transcribeFileBtn.disabled = true
  els.stopBtn.disabled = true
  setStatus(els.recordingStatus, `转录中：${file.name}`, 'warn')
  els.fileMessage.textContent = `正在本地转录 ${file.name}（${formatFileSize(file.size)}）…`
  const startedAt = performance.now()

  try {
    const formData = new FormData()
    formData.append('file', file, file.name)
    formData.append('language', els.language.value.trim() || 'zh')
    formData.append('prompt', els.userPrompt.value.trim())
    formData.append('itn', 'true')
    formData.append('batch_size', '1')
    const result = await apiPostForm('/api/whisper/file', formData)
    const rawText = collapseInternalTranscriptRepetitions(String(result.text || '')).trim()
    if (!rawText) throw new Error('未从该文件识别出文本')

    state.rawTranscript = rawText
    state.ruleAppliedTranscript = applyReplacementRules(rawText, state.rules)
    state.rawPartial = ''
    renderTranscript({ forceScroll: true })
    persistDraft()

    setStatus(els.recordingStatus, '正在本地润色全文', 'warn')
    const fullyPolished = await flushCorrections({ all: true })
    els.latencyText.textContent = `用时: ${formatDuration(performance.now() - startedAt)}`
    persistDraft()
    if (fullyPolished) {
      setStatus(els.recordingStatus, '文件转录和润色完成，未保存', 'ok')
      els.fileMessage.textContent = `已完成：${file.name}。原始转录、词表后文本和润色文本可在右侧标签查看。`
    } else {
      setStatus(els.recordingStatus, '文件已转录；AI 润色未完成', 'warn')
      els.fileMessage.textContent = 'ASR 原文已保留，但本地 Ollama 未能完成全文润色。请检查模型后重试。'
    }
  } catch (error) {
    setStatus(els.recordingStatus, `文件处理失败: ${error.message}`, 'bad')
    els.fileMessage.textContent = `未完成：${error.message}`
  } finally {
    state.isFileTranscribing = false
    els.startBtn.disabled = false
    els.transcribeFileBtn.disabled = false
  }
}

async function stopRecording() {
  if (!state.isRecording) return
  state.isRecording = false
  clearInterval(state.transcribeTimer)
  clearInterval(state.correctionTimer)
  state.transcribeTimer = null
  state.correctionTimer = null
  stopAudioGraph()
  setStatus(els.recordingStatus, '收尾中', 'warn')

  await transcribeWindow(true)
  await waitForCorrectionIdle()
  await flushCorrections()
  persistDraft()

  els.startBtn.disabled = false
  els.stopBtn.disabled = true
  setStatus(els.recordingStatus, '已完成，未保存', 'ok')
}

async function getAudioStream() {
  if (els.audioSource.value === 'device') {
    const deviceId = els.audioDevice.value
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        channelCount: 1,
        noiseSuppression: false,
        echoCancellation: false,
        autoGainControl: false,
      },
    })
    await refreshAudioDevices()
    return stream
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    systemAudio: 'include',
    audio: {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  })
  for (const track of stream.getVideoTracks()) track.stop()
  if (stream.getAudioTracks().length === 0) {
    throw new Error('没有捕获到系统音频，请在共享窗口中勾选音频')
  }
  return stream
}

function stopAudioGraph() {
  state.processorNode?.disconnect()
  state.sourceNode?.disconnect()
  state.gainNode?.disconnect()
  state.audioContext?.close()
  state.stream?.getTracks().forEach((track) => track.stop())
  state.processorNode = null
  state.sourceNode = null
  state.gainNode = null
  state.audioContext = null
  state.stream = null
}

async function transcribeWindow(isFinal) {
  if (state.inFlightTranscribe || !state.audioBuffer.hasData()) return
  if (!isFinal && !state.hasPendingAudio) return

  const recent = state.audioBuffer.getRecentItems(3000)
  if (!isFinal && recent.length > 0 && recent.every((chunk) => isPcm16Silent(chunk))) return

  state.inFlightTranscribe = true
  state.hasPendingAudio = false
  const startedAt = performance.now()
  try {
    const chunks = state.audioBuffer.getItems()
    const wav = buildPcmWavBlob(chunks, { sampleRate: SAMPLE_RATE, channels: 1, bitsPerSample: 16 })
    const audioBase64 = await blobToBase64(wav)
    const prompt = buildWhisperPrompt({
      userPrompt: els.userPrompt.value,
      committedText: state.stabilizer.getCommittedText(),
      maxContextChars: WHISPER_CONTEXT_CHARS,
    })

    const result = await apiPost('/api/whisper/inference', {
      audioBase64,
      language: els.language.value.trim() || 'zh',
      prompt,
      noContext: true,
      temperature: 0,
      vadFilter: true,
      wordTimestamps: true,
      noSpeechThreshold: 0.35,
      segmentNoSpeechThreshold: 0.65,
      hallucinationSilenceThreshold: 1,
      repetitionPenalty: 1.25,
      noRepeatNgramSize: 3,
      compressionRatioThreshold: 2.0,
      logProbThreshold: -0.8,
      maxNewTokens: 128,
      chunkLength: 15,
      vadMinSilenceDurationMs: 500,
      vadSpeechPadMs: 100,
    })

    const windowText = collapseInternalTranscriptRepetitions(String(result.text || '')).trim()
    state.latestWindowText = windowText
    if (!windowText) {
      state.rawPartial = ''
      state.audioBuffer.trimToRecent(ACTIVE_AUDIO_TAIL_MS)
      renderTranscript()
      persistDraft()
      return
    }

    const snapshot = buildWindowedTranscriptSnapshot(state.stabilizer.getCommittedText(), windowText)
    const update = isFinal ? state.stabilizer.flush(snapshot) : state.stabilizer.process(snapshot)
    state.rawPartial = update.partialText

    if (update.finalizedText) {
      state.rawTranscript += update.finalizedText
      applyRulesToSession()
      void runCorrection(false)
    }
    if (update.advanced) {
      state.audioBuffer.trimToRecent(ACTIVE_AUDIO_TAIL_MS)
    }

    els.latencyText.textContent = `延迟: ${Math.round(performance.now() - startedAt)}ms`
    renderTranscript()
    persistDraft()
  } catch (error) {
    if (!isFinal) {
      state.hasPendingAudio = true
    }
    setStatus(els.whisperStatus, `ASR: ${error.message}`, 'bad')
  } finally {
    state.inFlightTranscribe = false
  }
}

async function runCorrection(force) {
  const model = els.ollamaModel.value
  if (!model) return false
  if (state.inFlightCorrection) return state.correctionPromise || false

  const pending = state.ruleAppliedTranscript.slice(state.lastCorrectedSourceLength)
  const correctionBatch = splitCorrectionBatch(pending, {
    force,
    maxReadyChars: CORRECTION_MAX_BATCH_CHARS,
  })
  const correctionSourceEnd = state.lastCorrectedSourceLength + correctionBatch.readyText.length
  const elapsedMs = Date.now() - state.lastCorrectionAt
  if (!pending.trim()) return false
  if (!force && !shouldTriggerCorrection({
    pendingChars: pending.length,
    elapsedMs,
    minChars: CORRECTION_MIN_CHARS,
    intervalMs: CORRECTION_INTERVAL_MS,
  })) return false
  if (!correctionBatch.readyText.trim()) return false

  state.correctionPromise = runCorrectionBatch({
    force,
    model,
    readyText: correctionBatch.readyText,
    correctionSourceEnd,
  })

  return state.correctionPromise
}

async function runCorrectionBatch({ force, model, readyText, correctionSourceEnd }) {
  state.inFlightCorrection = true
  state.correctingTail = readyText
  setStatus(els.ollamaStatus, 'Ollama: 纠错中', 'warn')
  renderTranscript()

  try {
    const messages = buildCorrectionMessages({
      userPrompt: els.userPrompt.value.trim(),
      rules: state.rules,
      correctedContext: state.correctedTranscript.slice(-CORRECTION_CONTEXT_CHARS),
      newText: readyText,
      language: els.language.value.trim() || 'zh',
    })

    const payload = await apiPost('/api/ollama/chat', {
      model,
      stream: false,
      think: false,
      options: { temperature: 0.1 },
      messages,
    })
    const corrected = String(payload.message?.content || '').trim()
    const correctedAddition = applyReplacementRules(corrected || readyText, state.rules)
    const dedupedAddition = stripLeadingTranscriptOverlap(correctedAddition, state.correctedTranscript, 2500)
    state.correctedTranscript = appendTranscriptText(
      state.correctedTranscript,
      dedupedAddition,
    )
    state.lastCorrectedSourceLength = correctionSourceEnd
    state.lastCorrectionAt = Date.now()
    state.correctingTail = ''
    state.failedCorrectionTail = ''
    setStatus(els.ollamaStatus, `Ollama: ${model}`, 'ok')
    renderTranscript()
    persistDraft()
    if (!force && state.isRecording && state.ruleAppliedTranscript.length > state.lastCorrectedSourceLength) {
      queueMicrotask(() => void runCorrection(false))
    }
    return true
  } catch (error) {
    state.failedCorrectionTail = readyText
    state.lastCorrectionAt = Date.now()
    setStatus(els.ollamaStatus, `Ollama: ${error.message}`, 'bad')
    return false
  } finally {
    state.inFlightCorrection = false
    state.correctionPromise = null
    state.correctingTail = ''
  }
}

async function waitForCorrectionIdle(timeoutMs = 120_000) {
  const startedAt = Date.now()
  while (state.inFlightCorrection) {
    if (Date.now() - startedAt > timeoutMs) return false
    await delay(200)
  }
  return true
}

async function flushCorrections({ all = false } = {}) {
  for (let pass = 0; all || pass < FINAL_CORRECTION_MAX_PASSES; pass += 1) {
    const pending = state.ruleAppliedTranscript.slice(state.lastCorrectedSourceLength)
    if (!pending.trim()) return true

    const processed = await runCorrection(true)
    if (!processed) return false
  }
  return false
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function resetSession() {
  state.sessionId = `session-${new Date().toISOString().replace(/[:.]/g, '-')}`
  state.rawTranscript = ''
  state.rawPartial = ''
  state.ruleAppliedTranscript = ''
  state.correctedTranscript = ''
  state.correctingTail = ''
  state.failedCorrectionTail = ''
  state.lastCorrectedSourceLength = 0
  state.lastCorrectionAt = Date.now()
  state.latestWindowText = ''
  state.hasPendingAudio = false
  state.vadGate.reset()
  state.audioBuffer.clear()
  state.stabilizer.reset()
  renderTranscript()
}

function applyRulesToSession() {
  state.ruleAppliedTranscript = applyReplacementRules(state.rawTranscript, state.rules)
  state.correctedTranscript = applyReplacementRules(state.correctedTranscript, state.rules)
  state.lastCorrectedSourceLength = Math.min(state.lastCorrectedSourceLength, state.ruleAppliedTranscript.length)
}

function renderRules() {
  els.rulesList.innerHTML = ''
  if (state.rules.length === 0) {
    state.rules.push(normalizeRule({ from: '', to: '', enabled: true }))
  }

  for (const rule of state.rules) {
    const row = els.ruleTemplate.content.firstElementChild.cloneNode(true)
    const enabled = row.querySelector('.rule-enabled')
    const from = row.querySelector('.rule-from')
    const to = row.querySelector('.rule-to')
    const del = row.querySelector('.rule-delete')

    enabled.checked = rule.enabled !== false
    from.value = rule.from || ''
    to.value = rule.to || ''

    enabled.addEventListener('change', () => updateRule(rule.id, { enabled: enabled.checked }))
    from.addEventListener('input', () => updateRule(rule.id, { from: from.value }))
    to.addEventListener('input', () => updateRule(rule.id, { to: to.value }))
    del.addEventListener('click', () => {
      state.rules = state.rules.filter((item) => item.id !== rule.id)
      applyRulesToSession()
      renderRules()
      renderTranscript()
      persistDraft()
    })
    els.rulesList.append(row)
  }
}

function updateRule(id, patch) {
  state.rules = state.rules.map((rule) => rule.id === id ? normalizeRule({ ...rule, ...patch }) : rule)
  applyRulesToSession()
  renderTranscript()
  persistDraft()
}

function renderTranscript(options = {}) {
  const shouldAutoScroll = options.forceScroll || isTranscriptScrolledNearBottom()
  let text = getDisplayedCorrectedTranscript()
  let partial = ''

  if (state.activeTab === 'raw') {
    text = state.rawTranscript
    partial = state.rawPartial
  } else if (state.activeTab === 'rule') {
    text = state.ruleAppliedTranscript
    partial = applyReplacementRules(state.rawPartial, state.rules)
  } else {
    partial = state.inFlightCorrection ? 'AI 正在校对新增尾部...' : ''
  }

  els.transcriptText.textContent = text || '等待开始录制...'
  els.partialText.textContent = partial
  els.charsText.textContent = `字数: ${text.length}`

  if (shouldAutoScroll) {
    requestAnimationFrame(scrollTranscriptToBottom)
  }
}

function isTranscriptScrolledNearBottom() {
  const surface = els.transcriptSurface
  if (!surface) return true
  return surface.scrollHeight - surface.scrollTop - surface.clientHeight < 80
}

function scrollTranscriptToBottom() {
  const surface = els.transcriptSurface
  if (!surface) return
  surface.scrollTop = surface.scrollHeight
}

async function saveSession() {
  const session = buildSession()
  localStorage.setItem(`live-transcriber:${session.id}`, JSON.stringify(session))
  localStorage.setItem('live-transcriber:last', JSON.stringify(session))
  try {
    const result = await apiPost('/api/sessions', session)
    setStatus(els.recordingStatus, `已保存: ${result.path}`, 'ok')
  } catch {
    setStatus(els.recordingStatus, '已保存到浏览器本地', 'ok')
  }
}

function buildSession() {
  const correctedFullText = applyReplacementRules(getDisplayedCorrectedTranscript(), state.rules)
  return {
    id: state.sessionId || `session-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    createdAt: new Date().toISOString(),
    rawTranscript: state.rawTranscript,
    ruleAppliedTranscript: state.ruleAppliedTranscript,
    correctedTranscript: correctedFullText,
    model: els.ollamaModel.value,
    language: els.language.value.trim(),
    prompt: els.userPrompt.value,
    rules: state.rules,
  }
}

function downloadTxt() {
  const session = buildSession()
  const text = session.correctedTranscript || session.ruleAppliedTranscript || session.rawTranscript
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${session.id}.txt`
  link.click()
  URL.revokeObjectURL(url)
}

function loadLocalDraft() {
  try {
    const last = JSON.parse(localStorage.getItem('live-transcriber:last') || '{}')
    state.rawTranscript = last.rawTranscript || ''
    state.ruleAppliedTranscript = last.ruleAppliedTranscript || ''
    state.correctedTranscript = last.correctedTranscript || ''
    state.lastCorrectedSourceLength = state.ruleAppliedTranscript.length
    state.sessionId = last.id || ''
    state.rules = Array.isArray(last.rules) ? last.rules.map(normalizeRule) : []
    els.userPrompt.value = last.prompt || ''
    els.language.value = last.language || 'zh'
  } catch {
    state.rules = []
  }
}

function persistDraft() {
  localStorage.setItem('live-transcriber:last', JSON.stringify(buildSession()))
}

function getDisplayedCorrectedTranscript() {
  const uncorrectedTail = state.ruleAppliedTranscript.slice(state.lastCorrectedSourceLength)
  return appendTranscriptText(state.correctedTranscript, uncorrectedTail)
}

function appendTranscriptText(base, addition) {
  const left = String(base || '')
  const right = String(addition || '')
  if (!left) return right
  if (!right) return left
  if (/\s$/.test(left) || /^[\s，。！？,.!?;；:：、]/.test(right)) return left + right
  return `${left}${right}`
}

function updateVolume(samples) {
  let sumSq = 0
  for (let i = 0; i < samples.length; i += 1) sumSq += samples[i] * samples[i]
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length))
  els.volumeBar.style.width = `${Math.min(100, Math.round(rms * 500))}%`
}

async function apiGet(path) {
  const response = await fetch(path)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
  return payload
}

async function apiPost(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
  return payload
}

async function apiPostForm(path, formData) {
  const response = await fetch(path, { method: 'POST', body: formData })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
  return payload
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes ? `${minutes}分${seconds}秒` : `${seconds}秒`
}

function setStatus(el, text, tone) {
  el.textContent = text
  el.dataset.tone = tone
}
