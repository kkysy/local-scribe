import { createServer } from 'node:http'
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, isAbsolute, join, normalize, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 3000)
const ROOT = process.cwd()
const PUBLIC_DIR = resolve(ROOT, 'public')
const SRC_DIR = resolve(ROOT, 'src')
const SESSION_DIR = resolve(ROOT, 'sessions')
const LOCAL_PYTHON = resolve(ROOT, '.venv', 'Scripts', 'python.exe')

const DEFAULT_WHISPER_RUNTIME = process.env.WHISPER_RUNTIME || 'fun-asr-nano'
const DEFAULT_WHISPER_BINARY = process.env.WHISPER_BINARY || process.env.PYTHON || (existsSync(LOCAL_PYTHON) ? LOCAL_PYTHON : 'python')
const DEFAULT_FASTER_WHISPER_SERVER = process.env.FASTER_WHISPER_SERVER || resolve(ROOT, '弃置', 'faster-whisper', 'faster_whisper_server.py')
const DEFAULT_FUN_ASR_SERVER = process.env.FUN_ASR_SERVER || resolve(ROOT, 'fun_asr_server.py')
const DEFAULT_FASTER_WHISPER_DEVICE = process.env.FASTER_WHISPER_DEVICE || 'cpu'
const DEFAULT_FASTER_WHISPER_COMPUTE_TYPE = process.env.FASTER_WHISPER_COMPUTE_TYPE || 'int8'
const DEFAULT_FUN_ASR_DEVICE = process.env.FUN_ASR_DEVICE || 'cuda:0'
const DEFAULT_FUN_ASR_HUB = process.env.FUN_ASR_HUB || 'hf'
const DEFAULT_FUN_ASR_VAD_MODEL = process.env.FUN_ASR_VAD_MODEL || 'funasr/fsmn-vad'
const DEFAULT_RUNTIME_START_TIMEOUT_MS = Number(process.env.RUNTIME_START_TIMEOUT_MS || 600_000)
const DEFAULT_WHISPER_MODEL = process.env.FUN_ASR_MODEL
  || process.env.WHISPER_MODEL
  || 'FunAudioLLM/Fun-ASR-Nano-2512'
const DEFAULT_WHISPER_PORT = Number(process.env.FUN_ASR_PORT || process.env.WHISPER_PORT || 8177)
const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434'
const MAX_MEDIA_UPLOAD_BYTES = Number(process.env.MAX_MEDIA_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024)

let whisperProcess = null
let whisperState = {
  status: 'stopped',
  runtime: DEFAULT_WHISPER_RUNTIME,
  baseUrl: `http://127.0.0.1:${DEFAULT_WHISPER_PORT}`,
  binaryPath: DEFAULT_WHISPER_BINARY,
  modelPath: DEFAULT_WHISPER_MODEL,
  device: getRuntimeDevice(DEFAULT_WHISPER_RUNTIME),
  message: '尚未启动',
  lastLogs: [],
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      sendNoContent(res)
      return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`)

    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url)
      return
    }

    await serveStatic(url.pathname, res)
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
})

server.listen(PORT, HOST, () => {
    console.log(`LocalScribe: http://${HOST}:${PORT}`)
})

process.on('SIGINT', () => {
  stopWhisper()
  process.exit(0)
})

process.on('SIGTERM', () => {
  stopWhisper()
  process.exit(0)
})

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/config') {
    sendJson(res, 200, {
      whisper: {
        runtime: DEFAULT_WHISPER_RUNTIME,
        binaryPath: DEFAULT_WHISPER_BINARY,
        modelPath: DEFAULT_WHISPER_MODEL,
        port: DEFAULT_WHISPER_PORT,
        baseUrl: `http://127.0.0.1:${DEFAULT_WHISPER_PORT}`,
        device: getRuntimeDevice(DEFAULT_WHISPER_RUNTIME),
      },
      ollama: {
        baseUrl: DEFAULT_OLLAMA_URL,
      },
    })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/runtime/status') {
    const health = await probeWhisper(whisperState.baseUrl)
    sendJson(res, 200, {
      ...whisperState,
      status: health.ok ? 'running' : whisperState.status,
      available: commandLooksUsable(whisperState.binaryPath) && modelPathLooksUsable(whisperState.modelPath),
      binaryExists: commandLooksUsable(whisperState.binaryPath),
      modelExists: modelPathLooksUsable(whisperState.modelPath),
      reachable: health.ok,
      message: health.ok ? `${runtimeDisplayName(whisperState.runtime)} 可访问` : whisperState.message,
    })
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/runtime/start') {
    const body = await readJson(req)
    const result = await startWhisper({
      runtime: DEFAULT_WHISPER_RUNTIME,
      binaryPath: body.binaryPath || DEFAULT_WHISPER_BINARY,
      modelPath: body.modelPath || DEFAULT_WHISPER_MODEL,
      port: Number(body.port || DEFAULT_WHISPER_PORT),
    })
    sendJson(res, result.success ? 200 : 400, result)
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/runtime/stop') {
    stopWhisper()
    sendJson(res, 200, { success: true, status: whisperState })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/ollama/tags') {
    const result = await fetchJson(`${DEFAULT_OLLAMA_URL.replace(/\/+$/, '')}/api/tags`)
    sendJson(res, result.ok ? 200 : 503, result.ok ? result.data : { error: result.error })
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/ollama/chat') {
    const body = await readJson(req, 2_000_000)
    // Polishing should return directly instead of spending time in a hidden
    // reasoning trace. Keep this enforced at the local proxy as well as in the
    // browser payload so every client gets the same behavior.
    body.think = false
    const result = await proxyJson(`${DEFAULT_OLLAMA_URL.replace(/\/+$/, '')}/api/chat`, body)
    sendJson(res, result.ok ? 200 : 503, result.ok ? result.data : { error: result.error })
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/whisper/inference') {
    const body = await readJson(req, 80_000_000)
    const result = await transcribeWithWhisper(body)
    sendJson(res, result.ok ? 200 : 503, result.ok ? result.data : { error: result.error })
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/whisper/file') {
    const result = await transcribeUploadedMedia(req)
    sendJson(res, result.ok ? 200 : 503, result.ok ? result.data : { error: result.error })
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/sessions') {
    const body = await readJson(req, 10_000_000)
    await mkdir(SESSION_DIR, { recursive: true })
    const id = sanitizeFileName(body.id || new Date().toISOString())
    const filePath = join(SESSION_DIR, `${id}.json`)
    await writeFile(filePath, JSON.stringify(body, null, 2), 'utf8')
    sendJson(res, 200, { success: true, path: filePath })
    return
  }

  sendJson(res, 404, { error: 'Not found' })
}

async function startWhisper(options) {
  const baseUrl = `http://127.0.0.1:${options.port}`
  whisperState = {
    ...whisperState,
    status: 'starting',
    runtime: options.runtime,
    baseUrl,
    binaryPath: options.binaryPath,
    modelPath: options.modelPath,
    device: getRuntimeDevice(options.runtime),
    message: `正在启动 ${runtimeDisplayName(options.runtime)}`,
    lastLogs: [],
  }

  const existing = await probeWhisper(baseUrl)
  if (existing.ok) {
    whisperState.status = 'running'
    whisperState.message = `已连接到现有 ${runtimeDisplayName(options.runtime)}`
    return { success: true, status: whisperState }
  }

  if (!commandLooksUsable(options.binaryPath)) {
    whisperState.status = 'error'
    whisperState.message = `未找到运行命令: ${options.binaryPath}`
    return { success: false, status: whisperState, error: whisperState.message }
  }

  if (!modelPathLooksUsable(options.modelPath)) {
    whisperState.status = 'error'
    whisperState.message = `模型路径或 Hugging Face 仓库名无效: ${options.modelPath}`
    return { success: false, status: whisperState, error: whisperState.message }
  }

  if (whisperProcess && !whisperProcess.killed) {
    stopWhisper()
  }

  const spawnArgs = buildWhisperSpawnArgs(options)
  whisperProcess = spawn(options.binaryPath, spawnArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  whisperProcess.stdout.on('data', (chunk) => appendRuntimeLog(`[stdout] ${chunk.toString().trim()}`))
  whisperProcess.stderr.on('data', (chunk) => appendRuntimeLog(`[stderr] ${chunk.toString().trim()}`))
  whisperProcess.on('exit', (code, signal) => {
    whisperProcess = null
    if (whisperState.status !== 'stopped') {
      whisperState.status = 'error'
      whisperState.message = `${runtimeDisplayName(whisperState.runtime)} 已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
    }
  })

  try {
    await waitForWhisper(baseUrl, DEFAULT_RUNTIME_START_TIMEOUT_MS)
    whisperState.status = 'running'
    whisperState.message = `${runtimeDisplayName(options.runtime)} 已启动`
    return { success: true, status: whisperState }
  } catch (error) {
    stopWhisper()
    whisperState.status = 'error'
    whisperState.message = error instanceof Error ? error.message : 'ASR server 启动失败'
    return { success: false, status: whisperState, error: whisperState.message }
  }
}

function stopWhisper() {
  whisperState.status = 'stopped'
  whisperState.message = '已停止'
  if (whisperProcess && !whisperProcess.killed) {
    whisperProcess.kill()
  }
  whisperProcess = null
}

function buildWhisperSpawnArgs(options) {
  if (options.runtime === 'fun-asr-nano') {
    return [
      DEFAULT_FUN_ASR_SERVER,
      '--host', '127.0.0.1',
      '--port', String(options.port),
      '--model', options.modelPath,
      '--device', DEFAULT_FUN_ASR_DEVICE,
      '--hub', DEFAULT_FUN_ASR_HUB,
      '--vad-model', DEFAULT_FUN_ASR_VAD_MODEL,
      '--disable-update',
    ]
  }

  return [
    DEFAULT_FASTER_WHISPER_SERVER,
    '--host', '127.0.0.1',
    '--port', String(options.port),
    '--model', options.modelPath,
    '--device', DEFAULT_FASTER_WHISPER_DEVICE,
    '--compute-type', DEFAULT_FASTER_WHISPER_COMPUTE_TYPE,
  ]
}

function runtimeDisplayName(runtime) {
  if (runtime === 'fun-asr-nano') return 'Fun-ASR-Nano server'
  return 'faster-whisper server'
}

function getRuntimeDevice(runtime) {
  if (runtime === 'fun-asr-nano') return DEFAULT_FUN_ASR_DEVICE
  return DEFAULT_FASTER_WHISPER_DEVICE
}

function commandLooksUsable(command) {
  if (!command) return false
  if (!isAbsolute(command) && !command.includes('\\') && !command.includes('/')) return true
  return existsSync(command)
}

function modelPathLooksUsable(modelPath) {
  if (!modelPath) return false
  if (existsSync(modelPath)) return true
  return /^[\w.-]+\/[\w.-]+$/.test(modelPath)
}

async function transcribeWithWhisper(body) {
  const baseUrl = (body.baseUrl || whisperState.baseUrl || `http://127.0.0.1:${DEFAULT_WHISPER_PORT}`).replace(/\/+$/, '')
  const audioBase64 = String(body.audioBase64 || '')
  if (!audioBase64) return { ok: false, error: 'audioBase64 不能为空' }

  try {
    const buffer = Buffer.from(audioBase64, 'base64')
    const blob = new Blob([buffer], { type: 'audio/wav' })
    const formData = new FormData()
    formData.append('file', blob, 'audio.wav')
    formData.append('response_format', 'json')
    if (body.language) formData.append('language', String(body.language))
    if (body.prompt) formData.append('prompt', String(body.prompt))
    if (body.hotwords !== undefined) {
      formData.append('hotwords', Array.isArray(body.hotwords) ? JSON.stringify(body.hotwords) : String(body.hotwords))
    }
    if (body.itn !== undefined) formData.append('itn', body.itn ? 'true' : 'false')
    if (body.batchSize !== undefined) formData.append('batch_size', String(body.batchSize))
    if (body.temperature !== undefined) formData.append('temperature', String(body.temperature))
    if (body.noContext !== false) formData.append('no_context', 'true')
    formData.append('vad_filter', body.vadFilter === false ? 'false' : 'true')
    if (body.wordTimestamps !== undefined) formData.append('word_timestamps', body.wordTimestamps ? 'true' : 'false')
    if (body.noSpeechThreshold !== undefined) formData.append('no_speech_threshold', String(body.noSpeechThreshold))
    if (body.segmentNoSpeechThreshold !== undefined) formData.append('segment_no_speech_threshold', String(body.segmentNoSpeechThreshold))
    if (body.repetitionPenalty !== undefined) formData.append('repetition_penalty', String(body.repetitionPenalty))
    if (body.noRepeatNgramSize !== undefined) formData.append('no_repeat_ngram_size', String(body.noRepeatNgramSize))
    if (body.compressionRatioThreshold !== undefined) formData.append('compression_ratio_threshold', String(body.compressionRatioThreshold))
    if (body.logProbThreshold !== undefined) formData.append('log_prob_threshold', String(body.logProbThreshold))
    if (body.maxNewTokens !== undefined) formData.append('max_new_tokens', String(body.maxNewTokens))
    if (body.chunkLength !== undefined) formData.append('chunk_length', String(body.chunkLength))
    if (body.vadMinSilenceDurationMs !== undefined) {
      formData.append('vad_min_silence_duration_ms', String(body.vadMinSilenceDurationMs))
    }
    if (body.vadSpeechPadMs !== undefined) formData.append('vad_speech_pad_ms', String(body.vadSpeechPadMs))
    if (body.hallucinationSilenceThreshold !== undefined) {
      formData.append('hallucination_silence_threshold', String(body.hallucinationSilenceThreshold))
    }

    const response = await fetch(`${baseUrl}/inference`, {
      method: 'POST',
      body: formData,
    })

    if (!response.ok) {
      return { ok: false, error: await readErrorMessage(response, `ASR HTTP ${response.status}`) }
    }

    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function transcribeUploadedMedia(req) {
  const contentType = String(req.headers['content-type'] || '')
  const contentLength = Number(req.headers['content-length'] || 0)
  if (!contentType.includes('multipart/form-data')) {
    return { ok: false, error: '文件转录需要 multipart/form-data 请求' }
  }
  if (!Number.isFinite(contentLength) || contentLength <= 0) {
    return { ok: false, error: '无法确定上传文件大小' }
  }
  if (contentLength > MAX_MEDIA_UPLOAD_BYTES) {
    return { ok: false, error: `文件超过本地上传上限（${Math.floor(MAX_MEDIA_UPLOAD_BYTES / 1024 / 1024)} MB）` }
  }

  const baseUrl = (whisperState.baseUrl || `http://127.0.0.1:${DEFAULT_WHISPER_PORT}`).replace(/\/+$/, '')
  try {
    const response = await fetch(`${baseUrl}/inference`, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(contentLength),
      },
      body: req,
      duplex: 'half',
    })
    if (!response.ok) {
      return { ok: false, error: await readErrorMessage(response, `ASR HTTP ${response.status}`) }
    }
    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function waitForWhisper(baseUrl, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const health = await probeWhisper(baseUrl)
    if (health.ok) return
    await delay(300)
  }
  throw new Error('ASR server 启动超时')
}

async function probeWhisper(baseUrl) {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 1000)
    try {
      const response = await fetch(baseUrl, { method: 'GET', signal: controller.signal })
      return { ok: response.status < 500, status: response.status }
    } finally {
      clearTimeout(timeout)
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function fetchJson(url) {
  try {
    const response = await fetch(url)
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` }
    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function proxyJson(url, body) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      return { ok: false, error: await readErrorMessage(response, `HTTP ${response.status}`) }
    }
    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function readErrorMessage(response, fallback) {
  const text = await response.text().catch(() => '')
  if (!text) return fallback
  try {
    const payload = JSON.parse(text)
    return String(payload.error || payload.message || text)
  } catch {
    return text
  }
}

async function serveStatic(pathname, res) {
  const cleanPath = decodeURIComponent(pathname.split('?')[0])
  let filePath
  if (cleanPath === '/' || cleanPath === '/index.html') {
    filePath = join(PUBLIC_DIR, 'index.html')
  } else if (cleanPath.startsWith('/src/')) {
    filePath = resolve(ROOT, `.${cleanPath}`)
    if (!filePath.startsWith(SRC_DIR)) throw new Error('Invalid src path')
  } else {
    filePath = resolve(PUBLIC_DIR, `.${normalize(cleanPath)}`)
    if (!filePath.startsWith(PUBLIC_DIR)) throw new Error('Invalid public path')
  }

  const fileStat = await stat(filePath).catch(() => null)
  if (!fileStat?.isFile()) {
    sendJson(res, 404, { error: 'Not found' })
    return
  }

  const content = await readFile(filePath)
  res.writeHead(200, {
    'Content-Type': mimeTypes[extname(filePath).toLowerCase()] || 'application/octet-stream',
  })
  res.end(content)
}

async function readJson(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  })
  res.end(JSON.stringify(payload))
}

function sendNoContent(res) {
  res.writeHead(204, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  })
  res.end()
}

function appendRuntimeLog(line) {
  if (!line) return
  whisperState.lastLogs = [...(whisperState.lastLogs || []), line].slice(-20)
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function sanitizeFileName(value) {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120)
}
