# EdgeOne Pages AI Voice Chat

端到端语音链路示例：浏览器 48k 采集 → AudioWorklet 重采样/分帧 → WebSocket 推流 → PagesAI ASR → 稳态文本触发 PagesAI TTS → 下行 PCM 回放。适用于部署在 EdgeOne Pages（Node Functions）。

## 部署

[![使用 EdgeOne Pages 部署](https://cdnstatic.tencentcs.com/edgeone/pages/deploy.svg)](https://console.cloud.tencent.com/edgeone/pages/new?template=pages-ai-voice-chat)

在线预览：https://pages-ai-voice-chat.edgeone.site

## 项目定位

- 直接部署在 EdgeOne Pages（Node Functions）的开源模板，提供浏览器到后台的实时语音对话链路，开箱即用。
- 目标是减少语音应用样板代码成本，示范 WebSocket 协议与音频处理最佳实践，可扩展到客服、导览、语音助手等场景。

## 功能特性

- **48 kHz 麦克风采集**：经 AudioWorklet 线性降采样到 16 kHz，并按 40 ms 固定帧推送，降低 WS 帧数。
- **语音活动检测（VAD）**：双窗口检测机制（200ms 中断灵敏度，400ms 稳定性窗口），用户说话时自动中断 TTS 播放。
- **自适应降噪**：实时噪声底估计、频谱减法和软噪声门限，提供更干净的音频输入。
- **双向 WebSocket 协议**：`start/audio/interrupt/interrupt_tts/heartbeat` 请求，`ready/asr_ready/transcript/ai_text` 与二进制音频回包。
- **PagesAI 链路**：ASR WebSocket 实时转写，稳态文本串联 PagesAI TTS，下行前按客户端采样率重采样。
- **LLM 生成回复**：稳态转写文本发送到 LLM 大模型服务生成回复，再走 TTS 合成，形成"听懂-思考-回复"闭环。
- **智能播放调度**：预调度音频缓冲，批量调度消除播放间隙，支持平滑中断。
- **自动重连**：指数退避重连策略（最大 10 秒延迟），静默恢复保持无缝用户体验。
- **实时 UI**：客户端维护 Float32 播放队列、心跳保活、带时间戳的实时转写面板。

## 架构

流程：浏览器 AudioWorklet 产出 16 kHz/40 ms PCM → WebSocket `/websocket` → 服务端建立 ASR 会话并转发音频 → ASR 回调转写 → 终结片段触发 TTS SSE → 服务端重采样 TTS 音频并以二进制下行 → 客户端队列播放。

![](https://cdnstatic.tencentcs.com/edgeone/pages/assets/PBJZk-1764770725859.png)

## 目录

```
.
├── index.html                 # UI，静态入口
├── client.js                  # 前端逻辑：采集、WS 协议、播放队列与 UI
├── audio-processor.js         # AudioWorklet：48k -> 16k，40ms 分帧
├── node-functions/
│   ├── websocket.ts           # 主 WS handler：ASR 转发 + LLM + TTS 串联
│   ├── asr/                   # ASR WebSocket 封装
│   ├── tts/                   # TTS 封装与重采样
│   ├── types/                 # PagesAI 运行时类型声明
│   └── utils/                 # WS 辅助、音频处理工具
```

## 运行与部署

### 运行时要求

- Node 18+（EdgeOne Pages Node Functions 默认环境），内置 `Buffer/crypto/ws`。
- 浏览器需支持 AudioWorklet 与 `getUserMedia`。

## 环境变量

### PAGES_AI 调用侧（必填）

- `PAGES_API_TOKEN`：后台分配的 `api_token`。您可以从以下链接获取 API Token：
  - [EdgeOne Pages API Token 文档](https://edgeone.cloud.tencent.com/pages/document/176921267881082880)

### 全局对象

- `PagesAI: new ({ apiToken }) => PagesAIShape`
  - `asr: AsrBinding`
  - `llm: LlmBinding`
  - `tts: TtsBinding`

> 使用前需要在环境变量中提供：
>
> - `PAGES_API_TOKEN`：已申请到的 `api_token`。从 [EdgeOne Pages API Token 文档](https://edgeone.cloud.tencent.com/pages/document/176921267881082880) 获取您的 API Token
>   在 Node Functions handler 中请从 `context.env` 读取上述变量。

### ASR（流式语音识别）

```ts
interface AsrBinding {
  createSocket(): Promise<{
    socket: WebSocket; // 已签名的 WS 连接，直接 send()
    engineModelType: string;
    voiceId: string;
  }>;
}
```

用法示例（Node Functions handler 中从 `context.env` 读取）：

```ts
// context 为 Node Functions 提供的 handler 参数
const ai = new PagesAI({ apiToken: context.env.PAGES_API_TOKEN! });
const { socket } = await ai.asr.createSocket();

// 发送音频二进制（PCM/Buffer）
socket.send(pcmBuffer);

// 监听识别结果
socket.on('message', (data) => {
  try {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'transcript') {
      // msg.text, msg.isFinal 等字段
      console.log('ASR transcript:', msg.text, msg.isFinal);
    }
  } catch {
    // 非 JSON 可忽略
  }
});

// 结束流
socket.send(JSON.stringify({ type: 'end' }));
```

### LLM（对话补全）

```ts
type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

interface LlmBinding {
  complete(messages: ChatMessage[]): Promise<string>;
}
```

用法示例（通过 `context.env` 提供 token）：

```ts
const messages = [
  { role: 'system', content: '你是一个简短回答的助手' },
  { role: 'user', content: '你好' },
];
const ai = new PagesAI({ apiToken: context.env.PAGES_API_TOKEN! });
const answer: string = await ai.llm.complete(messages);
// answer: "你好！"
```

### TTS（文本转语音）

```ts
interface TtsSynthesizeOptions {
  signal?: AbortSignal;
}

interface TtsBinding {
  synthesize(
    text: string,
    options?: TtsSynthesizeOptions
  ): Promise<Array<{ data: string }>>;
}
```

用法示例（通过 `context.env` 提供 token）：

```ts
const ai = new PagesAI({ apiToken: context.env.PAGES_API_TOKEN! });
const events = await ai.tts.synthesize('你好');
for (const e of events) {
  // e.data 是 SSE data 字符串，需自行解析（示例见 tts/utils.ts）
}
```

## 音频与链路参数

### 采集配置
- **采样率**：48 kHz 原生采集，降采样到 16 kHz
- **格式**：单声道，Float32 → Int16 PCM 转换
- **帧大小**：40 ms 固定分块（640 samples @ 16 kHz）
- **浏览器特性**：启用回声消除、噪声抑制、自动增益控制

### VAD 与降噪
- **VAD 阈值**：0.01（可配置的音量阈值）
- **中断灵敏度**：200 ms 窗口用于快速检测用户说话
- **稳定性窗口**：400 ms 窗口用于语音结束检测
- **噪声门限**：0.005 阈值，自适应噪声底估计
- **噪声估计**：500 ms 样本窗口，使用 10% 分位数

### 流媒体
- **上行**：16 kHz Int16 PCM，40 ms 固定帧，通过 WebSocket 二进制传输
- **下行**：TTS 默认 24 kHz PCM，服务端线性重采样到客户端采样率（16 kHz）后以 Float32 发送
- **心跳**：5000 ms 间隔，连接丢失时自动重连
- **重连策略**：指数退避，延迟为 1s、2s、4s、8s、10s（最大）

## 二次开发与扩展

- 替换/配置 LLM：`node-functions/websocket.ts` 中通过 PagesAI `llm.complete` 获取回复，可按需替换模型、系统提示词或记忆策略。
- 观测与调试：Pages 控制台提供 `node-functions` 实时服务端日志（连接、ASR/TTS 失败）便于排障。
