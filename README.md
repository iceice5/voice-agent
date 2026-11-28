# 语音聊天助手（OpenAI Realtime API）

基于 **OpenAI Realtime API** 的纯语音对话应用：浏览器采集麦克风，服务端做 WebSocket 代理，
音频流直接和 Realtime 模型双向传输。**不开启任何语音转文字（STT / 转写）**，你说它听，它说你听。

- 使用 Python 开发，[uv](https://docs.astral.sh/uv/) 管理依赖与打包，基于 OpenAI Python SDK
- URL、Key、模型均通过环境变量配置，可接任何兼容 OpenAI Realtime 协议的服务
- 浏览器只连接本服务的 `/realtime`，API Key 只留在服务端

## 功能

- **纯语音对话**：不生成、不显示任何文字，就是说话和听话
- **实时打断**：检测到你开始说话时立即停止播放，并让模型“忘掉”你没听到的部分
- **原生语音链路**：24 kHz PCM 双向流式传输，服务端不转码、不落盘
- **安全代理**：只放行音频追加、截断等必要事件，并校验 WebSocket 来源

## 快速开始

要求：Python 3.11+、[uv](https://docs.astral.sh/uv/getting-started/installation/)、现代浏览器（Chrome / Edge / Safari）。

```bash
# 安装依赖
uv sync

# 配置（至少填写 OPENAI_API_KEY）
cp .env.example .env
# 编辑 .env ...

# 启动
uv run python -m voice_agent
# 或者：uv run voice-agent
```

打开 <http://127.0.0.1:8000>，点击圆形按钮并允许麦克风权限即可开始对话。

> 浏览器只在安全上下文提供麦克风：请使用 `localhost` / `127.0.0.1`，或通过 HTTPS 访问。

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | :---: | --- | --- |
| `OPENAI_API_KEY` | ✅ | — | 上游 API Key，只保存在服务端 |
| `OPENAI_BASE_URL` | | `https://api.openai.com/v1` | 上游 API 根地址 |
| `OPENAI_REALTIME_MODEL` | | `gpt-realtime-2.1` | Realtime 模型名 |
| `REALTIME_API_SCHEMA` | | `ga` | `ga` 新版协议；`beta` 兼容旧版第三方服务 |
| `REALTIME_VOICE` | | 由服务端决定 | 音色；名称因服务商而异（OpenAI 如 `marin` / `cedar`，Boson 如 `default`） |
| `REALTIME_VAD_THRESHOLD` | | 由服务端决定 | VAD 触发阈值 0–1；OpenAI 默认 `0.5`，Boson 默认 `0.85` |
| `REALTIME_INSTRUCTIONS` | | 内置提示词 | 系统提示词 |
| `HOST` / `PORT` | | `127.0.0.1` / `8000` | 本服务监听地址 |
| `ALLOWED_ORIGINS` | | 仅同源 | 跨源白名单，逗号分隔；`*` 允许所有来源（慎用） |

连接第三方兼容服务时，通常把 `OPENAI_BASE_URL` 指向服务的 API 根地址（例如
`https://api.example.com/v1`）即可；如果对方仍在使用旧版（beta）会话结构，
设置 `REALTIME_API_SCHEMA=beta`。

不同服务商的音色名并不通用（例如 OpenAI 的 `marin` 在 Boson 上不存在，会导
致 `session.update` 被拒绝）。因此 **不填 `REALTIME_VOICE` 时不会发送该字段**，
直接使用上游的默认音色。例如使用 Boson Higgs Realtime：

```bash
OPENAI_API_KEY=your-boson-key
OPENAI_BASE_URL=https://api.boson.ai/v1
OPENAI_REALTIME_MODEL=higgs-realtime
# REALTIME_VOICE 留空，使用 Boson 默认音色（也可填 default 或其预设音色）
```

## 工作方式

```
浏览器 ── 麦克风 PCM16/24kHz ──▶ 本服务 /realtime ──▶ 上游 Realtime WebSocket
       ◀── 模型语音 PCM16/24kHz ──        ◀──
```

1. 页面用 AudioWorklet 采集麦克风，重采样为 24 kHz 单声道 PCM16，按 50 ms 分片发送。
2. 服务端用 OpenAI Python SDK 建立上游 WebSocket，并写入会话配置：
   仅音频输出、服务端 VAD、自动回复、允许打断、不启用输入转写。
3. 服务端转发上游事件时丢弃所有文本 / 转写事件；浏览器不渲染任何文字。
4. 浏览器先缓冲约 200 ms 音频以吸收网络抖动，再把片段排在 AudioContext
   时间线上连续播放，减少分片边界处的卡顿。
5. 收到 `input_audio_buffer.speech_started`（服务端 VAD 检测到用户开口）时，
   立刻停止本地播放、丢弃迟到音频，并发送 `conversation.item.truncate`，
   告诉模型实际播放到了哪里，避免它以为说过用户没听到的话。

## 项目结构

```
src/voice_agent/
├── main.py        # FastAPI 应用、静态页面、同源校验
├── proxy.py       # /realtime WebSocket 代理与会话配置
├── config.py      # 环境变量配置
└── static/
    ├── index.html
    ├── styles.css
    ├── app.js           # WebSocket、采集、播放、打断、可视化
    └── pcm-worklet.js   # 麦克风重采样与 PCM16 分片
```

## 说明与限制

- 应用本身不保存录音、不输出文字；音频只在本机与上游 API 之间转发。
- 每个浏览器标签页对应一个独立的上游会话，断开即结束。
- 使用外放时建议佩戴耳机，或依赖浏览器回声消除，避免助手声音被误判为打断。
  如果“卡顿”时状态在“聆听中 / 助手正在说话”之间闪动，通常是回声触发了插话。
- 若语音停顿出现在句子之间，且状态一直保持“助手正在说话”，则多半是上游服务
  或网络在分块推送音频。应用已加入约 200 ms 抖动缓冲并开启 WebSocket 压缩，
  但无法消除上游秒级的推送间隔；可尝试更换服务商或部署到离上游更近的网络。
  实测跨境网络尤其容易触发；开启稳定的 VPN / 代理或选择网络可达性更好的
  服务商，通常能明显改善甚至消除这类卡顿。
- 上游会话时长、并发与额度由服务商决定。

## 问题记录

实际遇到的问题、排查过程与结论见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。
