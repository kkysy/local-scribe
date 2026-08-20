# LocalScribe：本地语音转写与 AI 润色

全本地运行的语音转文字工具：浏览器采集系统音频或麦克风做实时转录，也支持上传音频/视频文件做整段转写；Node 后端启动/代理本地 Fun-ASR-Nano server，并通过本地 Ollama 对文本做 AI 润色。

## 运行

```powershell
npm start
```

打开：

```text
http://127.0.0.1:3000
```

也可以使用 Windows EXE 启动器。先构建单文件 EXE：

```powershell
dotnet publish launcher\LocalScribeLauncher.csproj --configuration Release --runtime win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -o launcher\publish
```

然后双击：

```text
launcher\publish\LocalScribeLauncher.exe
```

启动器会自动启动 Node 服务并打开网页。关闭启动器窗口时，会自动终止 Node、Fun-ASR/Python 及其子进程，不需要再次运行停止脚本。EXE 应放在 LocalScribe 项目目录或其子目录中；也可以用 `LOCALSCRIBE_ROOT` 指定项目目录，用 `LOCALSCRIBE_NODE` 指定 `node.exe`。

也可以自行为 `launcher\publish\LocalScribeLauncher.exe` 创建桌面快捷方式。

旧的 `toggle-service.bat` / `toggle-service.ps1` 仍保留用于兼容，但不再作为推荐入口。

先安装 Python 依赖：

```powershell
pip install -r requirements-fun-asr-gpu.txt
pip install -r requirements-fun-asr.txt
```

默认会使用：

```text
python
FunAudioLLM/Fun-ASR-Nano-2512
```

首次启动会从 Hugging Face 下载模型，体积约 2GB，启动和下载需要一些时间。下载完成后可在页面左侧的 ASR runtime 区域直接填写本地模型目录，也可以用环境变量覆盖：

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

## 功能

- 屏幕/标签页音频输入，或选择任意系统输入设备
- 16k mono PCM rolling window
- 浏览器端轻量 VAD，长静音不会进入 ASR 音频窗口
- 每 1.5 秒调用本地 Fun-ASR `/inference`
- 45 秒滚动音频窗口，文本向前稳定后保留约 5 秒有效音频上下文
- Fun-ASR 调用默认启用 VAD 和 ITN；前端仍保留“本次内容提示”给后续纠错链路使用
- DeLive 风格稳定增量提交
- 人工词表硬替换，录制中即时生效
- Ollama 模型下拉选择
- Ollama 润色默认关闭思考模式，直接返回校对结果，减少本地模型等待时间
- 每 15 秒或新增 180 字触发 AI 纠错，更适合本地慢模型做成段校对
- 原文、词表后、AI 纠错三视图
- 停止后保留浏览器本地草稿；点击“保存”才写入 `sessions/`，也可导出 TXT
- 可导入 WAV、MP3、M4A、FLAC、OGG、OPUS、WEBM、MP4、MKV、MOV、AVI、MPEG 等常见音频/视频文件；文件只会在 `127.0.0.1` 的本地服务间传递，ASR 临时文件完成后自动删除
- 文件模式完成识别后，会按全文分段调用本地 Ollama 润色；可在“ASR 原文 / 词表后 / AI 纠错”三个标签之间核对

## 导入文件转录

在左侧“导入音频 / 视频”中选择文件，点击“转录并润色文件”。视频会在本地用 PyAV 解出音轨为临时 16 kHz WAV，再交给 ASR；音频文件会按原始格式交给运行时。处理期间请保持页面打开；完成后可保存会话或导出 TXT。

上传上限默认为 2 GB，可通过 `MAX_MEDIA_UPLOAD_BYTES` 环境变量按字节调整。所有网络请求都只会指向本机 `127.0.0.1` 的 LocalScribe、Fun-ASR 和 Ollama 服务。

## 关于播放器音频

浏览器版不能像原生 Electron/WASAPI 那样直接抓取某个应用窗口的输出音频。PotPlayer、系统播放器等场景建议使用以下方式之一：

- 在“屏幕/标签页音频”模式中共享整个屏幕，并勾选浏览器弹窗里的系统音频选项。
- 在 Windows 中启用“立体声混音”，或安装 VB-Audio Cable 一类虚拟声卡，然后在“输入设备”模式中选择对应设备。

## 验证

```powershell
npm test
```

## 关于 Fun-ASR-Nano

当前版本默认使用 `FunAudioLLM/Fun-ASR-Nano-2512`，通过 `funasr.AutoModel` 加载：

- `hub=hf`
- `trust_remote_code=true`
- `vad_model=funasr/fsmn-vad`
- `itn=true`
- `language` 会把 `zh`、`en`、`ja` 自动映射为 `中文`、`英文`、`日文`

默认使用 `FUN_ASR_DEVICE=cuda:0`，适配本机 RTX 4090。需要临时切回 CPU 时，可以把 `FUN_ASR_DEVICE` 改成 `cpu`。

Fun-ASR-Nano 当前发布的 checkpoint 不包含可选 CTC decoder 的权重，而网页只使用整段文本，不依赖词级时间戳。因此服务默认以 `ctc_decoder=None` 加载，避免启动时输出大量 `miss key in ckpt` 警告；这不会影响文本转录或文件模式。若确实需要词级时间戳，可设置 `FUN_ASR_ENABLE_CTC_DECODER=true`，但相应 checkpoint 可能重新出现这些提示。

网页左侧已将“实时转录”和“上传文件”拆成两个独立操作区；两者共用下方的语言、提示词、Ollama 和 ASR runtime 设置。

旧 `faster-whisper` server、依赖文件和本地模型目录已归档到 `弃置/faster-whisper/`，方便回滚或对比；旧 `whisper.cpp` 版本相关资料已归档到 `弃置/cpp版本/`。

---

# LocalScribe: Local Speech Transcription and AI Proofreading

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
