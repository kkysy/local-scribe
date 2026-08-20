export class RollingAudioBuffer {
  constructor(maxWindowMs) {
    this.maxWindowMs = maxWindowMs
    this.chunks = []
    this.totalDurationMs = 0
  }

  add(data, durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return
    this.chunks.push({ data, durationMs })
    this.totalDurationMs += durationMs
    this.trim()
  }

  clear() {
    this.chunks = []
    this.totalDurationMs = 0
  }

  hasData() {
    return this.chunks.length > 0
  }

  getItems() {
    return this.chunks.map((chunk) => chunk.data)
  }

  getRecentItems(durationMs) {
    const items = []
    let accumulated = 0
    for (let i = this.chunks.length - 1; i >= 0 && accumulated < durationMs; i -= 1) {
      items.unshift(this.chunks[i].data)
      accumulated += this.chunks[i].durationMs
    }
    return items
  }

  getDurationMs() {
    return this.totalDurationMs
  }

  trimToRecent(durationMs) {
    const keepMs = Math.max(0, durationMs)
    while (this.totalDurationMs > keepMs && this.chunks.length > 1) {
      const removed = this.chunks.shift()
      this.totalDurationMs -= removed.durationMs
    }
  }

  trimByDuration(trimMs) {
    let trimmed = 0
    while (this.chunks.length > 1 && trimmed < trimMs) {
      const removed = this.chunks.shift()
      trimmed += removed.durationMs
      this.totalDurationMs -= removed.durationMs
    }
  }

  trim() {
    while (this.totalDurationMs > this.maxWindowMs && this.chunks.length > 1) {
      const removed = this.chunks.shift()
      this.totalDurationMs -= removed.durationMs
    }
  }
}

export class VoiceActivityGate {
  constructor(options = {}) {
    this.rmsThreshold = options.rmsThreshold ?? 0.004
    this.silenceHangoverMs = options.silenceHangoverMs ?? 800
    this.reset()
  }

  accept(buffer, durationMs) {
    const chunkDurationMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
    const rms = getPcm16Rms(buffer)
    const speech = rms >= this.rmsThreshold

    if (speech) {
      this.inSpeech = true
      this.silenceMs = 0
      return { keep: true, speech: true, trailingSilence: false, rms }
    }

    if (this.inSpeech && this.silenceMs < this.silenceHangoverMs) {
      this.silenceMs += chunkDurationMs
      return { keep: true, speech: false, trailingSilence: true, rms }
    }

    this.inSpeech = false
    this.silenceMs += chunkDurationMs
    return { keep: false, speech: false, trailingSilence: false, rms }
  }

  reset() {
    this.inSpeech = false
    this.silenceMs = 0
  }
}

export function buildPcmWavBlob(chunks, options = {}) {
  const sampleRate = options.sampleRate || 16000
  const channels = options.channels || 1
  const bitsPerSample = options.bitsPerSample || 16
  const pcmSize = chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
  const wavHeader = new ArrayBuffer(44)
  const view = new DataView(wavHeader)
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)

  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + pcmSize, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, pcmSize, true)

  return new Blob([wavHeader, ...chunks], { type: 'audio/wav' })
}

export function isPcm16Silent(buffer, rmsThreshold = 0.005) {
  return getPcm16Rms(buffer) < rmsThreshold
}

export function getPcm16Rms(buffer) {
  const samples = new Int16Array(buffer)
  if (samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i += 1) {
    const normalized = samples[i] / 32768
    sumSq += normalized * normalized
  }
  return Math.sqrt(sumSq / samples.length)
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      resolve(result.includes(',') ? result.split(',')[1] : result)
    }
    reader.onerror = () => reject(reader.error || new Error('读取音频失败'))
    reader.readAsDataURL(blob)
  })
}

export function downsampleToPcm16(input, sourceSampleRate, targetSampleRate = 16000) {
  if (sourceSampleRate === targetSampleRate) return floatToPcm16(input)
  const ratio = sourceSampleRate / targetSampleRate
  const outputLength = Math.max(1, Math.floor(input.length / ratio))
  const output = new Float32Array(outputLength)

  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.floor((i + 1) * ratio))
    let sum = 0
    let count = 0
    for (let j = start; j < end; j += 1) {
      sum += input[j]
      count += 1
    }
    output[i] = count > 0 ? sum / count : input[start] || 0
  }

  return floatToPcm16(output)
}

export function floatToPcm16(input) {
  const output = new Int16Array(input.length)
  for (let i = 0; i < input.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, input[i]))
    output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
  }
  return output.buffer
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}
