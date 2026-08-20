# LocalScribe: Local Speech Transcription and AI Proofreading

[中文说明](README.zh-CN.md)

LocalScribe is a fully local speech-to-text tool. It can transcribe system audio or microphone input in real time from a browser, and can also transcribe complete audio/video files. The Node.js backend starts or proxies a local Fun-ASR-Nano server and uses local Ollama for AI proofreading.

The proofreading step is intentionally conservative: it corrects typos, excessive spoken fillers, and repetitive content. It is not intended to rewrite the original style or change the meaning.

## Run

```powershell
npm start
```

Open:

```text
http://127.0.0.1:3000
```

You can also use the Windows EXE launcher. Build a single-file EXE first:

```powershell
dotnet publish launcher\LocalScribeLauncher.csproj --configuration Release --runtime win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -o launcher\publish
```

Then run:

```text
launcher\publish\LocalScribeLauncher.exe
```

The launcher starts the Node.js service and opens the web page automatically. Closing the launcher window terminates the Node.js, Fun-ASR/Python, and child processes, so the stop scripts are not required. The EXE should be placed in the LocalScribe project directory or one of its subdirectories. You can also set `LOCALSCRIBE_ROOT` to specify the project directory and `LOCALSCRIBE_NODE` to specify `node.exe`.

You can create a desktop shortcut to `launcher\publish\LocalScribeLauncher.exe` manually.

The legacy `toggle-service.bat` and `toggle-service.ps1` scripts are retained for compatibility but are no longer the recommended entry point.

Install the Python dependencies first:

```powershell
pip install -r requirements-fun-asr-gpu.txt
pip install -r requirements-fun-asr.txt
```

The default runtime uses:

```text
python
FunAudioLLM/Fun-ASR-Nano-2512
```

On first launch, the model is downloaded from Hugging Face. It is approximately 2 GB, so the initial download and startup may take some time. After downloading, you can enter a local model directory in the ASR runtime section on the left side of the page, or override the settings with environment variables:

```powershell
$env:WHISPER_BINARY="C:\path\to\python.exe"
$env:FUN_ASR_MODEL="FunAudioLLM/Fun-ASR-Nano-2512"
$env:FUN_ASR_PORT="8177"
$env:FUN_ASR_DEVICE="cuda:0"
$env:FUN_ASR_HUB="hf"
$env:FUN_ASR_VAD_MODEL="funasr/fsmn-vad"
$env:FUN_ASR_ENABLE_CTC_DECODER="false"
$env:RUNTIME_START_TIMEOUT_MS="600000"
$env:OLLAMA_URL="http://127.0.0.1:11434"
npm start
```

## Features

- Screen/tab audio input, or any selected system input device
- 16 kHz mono PCM rolling window
- Lightweight browser-side VAD that keeps long silence out of the ASR audio window
- Local Fun-ASR `/inference` calls every 1.5 seconds
- A 45-second rolling audio window with approximately 5 seconds of valid audio context retained after text stabilizes
- VAD and ITN enabled by default for Fun-ASR; the frontend also keeps the current-content prompt for the later proofreading pipeline
- DeLive-style stable incremental transcript commits
- User-defined replacement rules applied immediately during recording
- Ollama model selection
- Ollama reasoning disabled by default so the model returns proofreading results directly with less local-model latency
- AI proofreading triggered every 15 seconds or after 180 new characters, which is better suited to slower local models
- Three views: raw transcript, replacement-rule output, and AI-corrected text
- Browser-local draft retained after stopping; sessions are written to `sessions/` only after clicking “Save”; TXT export is also available
- Common audio/video imports including WAV, MP3, M4A, FLAC, OGG, OPUS, WEBM, MP4, MKV, MOV, AVI, and MPEG; files are transferred only between local services on `127.0.0.1`, and temporary ASR files are removed after processing
- File mode sends the completed transcript to local Ollama in batches for proofreading; the raw, rule-applied, and AI-corrected versions can be checked side by side

## Transcribe an Imported File

In the “Import audio/video” section on the left, select a file and click “Transcribe and proofread file”. For video, PyAV extracts the audio locally into a temporary 16 kHz WAV file before passing it to ASR. Audio files are passed to the runtime in their original format. Keep the page open while processing; when it finishes, you can save the session or export it as TXT.

The default upload limit is 2 GB. Change it in bytes with the `MAX_MEDIA_UPLOAD_BYTES` environment variable. All network requests are directed only to the local LocalScribe, Fun-ASR, and Ollama services on `127.0.0.1`.

## Capturing Audio from a Media Player

The browser version cannot capture the output of a specific application window as directly as a native Electron/WASAPI application. For PotPlayer, a system media player, or similar scenarios, use one of the following options:

- Share the entire screen in “Screen/tab audio” mode and enable the system-audio option in the browser dialog.
- Enable “Stereo Mix” in Windows, or install a virtual audio device such as VB-Audio Cable and select it in “Input device” mode.

## Verification

```powershell
npm test
```

## About Fun-ASR-Nano

The current version uses `FunAudioLLM/Fun-ASR-Nano-2512` by default and loads it through `funasr.AutoModel`:

- `hub=hf`
- `trust_remote_code=true`
- `vad_model=funasr/fsmn-vad`
- `itn=true`
- `language` maps `zh`, `en`, and `ja` to `Chinese`, `English`, and `Japanese`

The default device is `FUN_ASR_DEVICE=cuda:0`, which is suitable for an RTX 4090. To temporarily use the CPU, set `FUN_ASR_DEVICE=cpu`.

The currently released Fun-ASR-Nano checkpoint does not include weights for the optional CTC decoder. Since the web page uses complete text rather than word-level timestamps, the service loads with `ctc_decoder=None` by default to avoid a large number of `miss key in ckpt` warnings. This does not affect text transcription or file mode. If word-level timestamps are required, set `FUN_ASR_ENABLE_CTC_DECODER=true`; the corresponding checkpoint may then emit those warnings again.

The left side of the page separates “Real-time transcription” and “Import file” into two independent operation areas. They share the language, prompt, Ollama, and ASR runtime settings below.

The legacy `faster-whisper` server, dependency files, and local model directories are archived under `弃置/faster-whisper/` for rollback or comparison. Materials related to the old `whisper.cpp` version are archived under `弃置/cpp版本/`.
