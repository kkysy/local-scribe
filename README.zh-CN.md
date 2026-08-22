# LocalScribe：本地语音转写与 AI 润色

![LocalScribe 图标](assets/localscribe-icon.png)

[English README](README.md)

全本地运行的语音转文字工具：浏览器采集系统音频或麦克风做实时转录，也支持上传音频/视频文件做整段转写；Node 后端启动/代理本地 Fun-ASR-Nano server，并通过本地 Ollama 对文本做 AI 润色。

这里的“润色”仅指修正错别字、过于口语的表达和重复内容，不用于提高原文文笔，也不应改变原意。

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

## 快速教程：从音频到校对稿

下面的截图用于说明完整操作流程，示例音频来自 Bilibili 视频：[清北暴跌！衡水模式为什么不灵了？](https://www.bilibili.com/video/BV1mAk7BYE5L/)。程序本身仍然只在本机处理音频、转录结果和 Ollama 请求。

### 1. 启动并认识界面

运行 `npm start` 后打开 `http://127.0.0.1:3000`。页面分为三部分：

- 左侧是“实时转录”“上传文件”和处理设置；
- 中间是转录结果，可切换“AI 纠错”“词表后”“ASR 原文”；
- 右侧是人工词表，以及保存会话和导出 TXT 的按钮。

![LocalScribe 界面总览](example/ui_information.png)

处理设置中的“语言提示”填写识别语言（中文一般填写 `zh`），“本次内容提示”填写当前内容中的主题、人物、产品名、学校名或专业术语。这个提示会同时提供给 ASR 和后续 Ollama 校对，适合补充容易被识别错的专有名词。

### 2. 实时转录播放器声音

1. 在左侧“实时转录”的“音频输入”中选择“屏幕/标签页音频”。
2. 点击“开始实时转录”，浏览器会打开共享内容对话框。
3. 选中正在播放视频的标签页，并打开“同时分享标签页中的音频”，最后点击“分享”。
4. 播放视频，转录文本会逐步出现在中间区域；结束后点击“停止”。

![浏览器共享标签页音频](example/real-time.png)

如果浏览器无法提供标签页音频，也可以改用“输入设备”，选择 Windows 的“立体声混音”或 VB-Audio Cable 等虚拟声卡。浏览器权限和系统音频设备属于本机环境，第一次使用时需要允许麦克风或屏幕共享权限。

### 3. 上传音频或视频文件

如果不需要实时查看结果，可以在左侧“上传文件”区域点击“选择文件”，选取本地音频或视频，再点击“转录并润色文件”。视频会先在本机提取音轨，再交给 Fun-ASR；处理完成后，右侧标签会保留三份结果供核对。

### 4. 使用人工词表修正专有名词

点击右侧“人工词表”标题旁的 `+`，在“原词”和“替换词”中填写一条规则。勾选框可以临时启用或停用规则，`×` 可以删除规则。人工词表会在 AI 校对前应用，适合处理人名、地名、学校名、产品名和固定术语。

### 5. 理解 AI 润色的作用并保存结果

`polishcompare.png` 展示了润色前后的差异：ASR 直出文本可能缺少标点，长句和分句边界不清，阅读起来不够顺畅；AI 润色可以根据语义补充标点、整理断句和口语表达，让文本更通顺。左侧是润色前的 ASR 文本，右侧是润色后的文本。

![为什么需要 AI 润色：标点和通顺度对比](example/polishcompare.png)

实际使用时仍建议按“ASR 原文 → 词表后 → AI 纠错”的顺序检查：先确认语音识别是否听对，再确认人工替换是否准确，最后核对润色结果有没有改变事实或原意。

确认结果后，点击右侧“保存”写入本地 `sessions/`，或者点击“导出 TXT”保存文本文件。停止实时转录后，草稿会先保留在浏览器本地；只有点击“保存”才会写入会话目录。

## 修改模型默认提示词

页面中的“本次内容提示”只针对当前会话；如果希望永久调整 Ollama 的校对行为，需要修改项目中的默认 system prompt。

1. 打开 [`src/core/correction.js`](src/core/correction.js)。
2. 找到 `buildCorrectionMessages()` 中 `role: 'system'` 对应的 `content` 数组。数组中的每一行字符串就是一条默认规则。
3. 在保持原有约束的前提下增删规则。例如，可以加入：

   ```js
   '涉及教育政策、学校和机构名称时，优先保留原文事实，不要把专有名词改写成泛称。',
   ```

4. 保存文件并重启 `npm start`，然后刷新网页。新的默认提示词会同时用于实时转录和上传文件的 Ollama 校对。

默认提示词要求模型只返回校对后的纯文本，并保留事实、顺序和原意。修改时不要删除这些输出约束；如果只是临时告诉模型本次录音的主题或术语，直接填写页面中的“本次内容提示”即可，不需要改源码。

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
