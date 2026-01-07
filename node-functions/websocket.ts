/* global PagesAI */

import type { ChatMessage, PagesAIShape, TtsSynthesizeOptions } from './types/pages-ai';
import { createAsrSession } from './asr/session';
import { toBuffer } from './asr/utils';
import { parseSseEvent, pcm16ToFloat32, resampleFloat32 } from './tts/utils';
import { buildTranscriptKey, createClientForwarder, safeSendBinary, safeSendJson } from './utils/websocket';

const DEFAULT_TTS_SAMPLE_RATE = 24000;

type ClientWebSocket = {
  send: (data: any) => void;
  close?: () => void;
};

type AsrSessionHandle = {
  sendAudio: (chunk: any) => void;
  end: () => void;
  close: () => void;
};

type ClientConfig = {
  sampleRate?: number;
};

type TtsPipelineOptions = TtsSynthesizeOptions & {
  targetSampleRate?: number;
  sourceSampleRate?: number | null;
  closedRef?: () => boolean;
  epoch?: number;
  epochRef?: () => number;
  aiSource?: string;
  abortSignal?: AbortSignal;
};

type TtsOrchestrationOptions = TtsPipelineOptions & {
  registerAbortController?: (controller: AbortController) => void;
  releaseAbortController?: (controller: AbortController) => void;
};

type WebSocketContext = {
  request: any;
  env?: Record<string, string | undefined>;
};

function normalizeSampleRate(value?: number | null) {
  return Number.isFinite(value) && value! > 0 ? Number(value) : null;
}

export const onRequest = async (context: WebSocketContext) => {
  const upgradeHeader = context.request.headers.get('upgrade');
  const url = new URL(context.request.url);

  if (upgradeHeader?.toLowerCase() === 'websocket') {
    if (url.pathname !== '/websocket' && url.pathname !== '/ws') {
      return new Response('Bad WebSocket path', { status: 400 });
    }

    const apiToken = context.env?.PAGES_API_TOKEN;
    if (!apiToken) {
      return new Response('PAGES_API_TOKEN is required to initialize PagesAI', { status: 500 });
    }

    const aiRuntime = resolvePagesAiRuntime(apiToken);
    console.log('[WebSocket] Upgrade request detected', url.pathname);
    return {
      websocket: createWebSocketHandler(aiRuntime)
    };
  }

  return new Response('WebSocket endpoint. Please use ws:// protocol to connect.', {
    status: 426,
    headers: {
      'Content-Type': 'text/plain',
      'Upgrade': 'websocket'
    }
  });
};

function createWebSocketHandler(aiRuntime: PagesAIShape) {
  const clientConfig: ClientConfig = {
    sampleRate: undefined
  };
  const processedFinalKeys = new Set<string>();
  let ttsQueue: Promise<void> = Promise.resolve();
  let asrSession: AsrSessionHandle | null = null;
  let closed = false;
  let ttsAbortController: AbortController | null = null;
  let ttsEpoch = 0;

  const cleanup = () => {
    closed = true;
    if (ttsAbortController) {
      try {
        ttsAbortController.abort();
      } catch {
        // ignore abort errors
      }
      ttsAbortController = null;
    }
    if (asrSession) {
      asrSession.close();
      asrSession = null;
    }
    ttsQueue = Promise.resolve();
  };

  const interruptTts = (ws: ClientWebSocket, reason: string, notify = true) => {
    ttsEpoch += 1;
    if (ttsAbortController) {
      try {
        ttsAbortController.abort();
      } catch {
        // ignore
      }
      ttsAbortController = null;
    }
    ttsQueue = Promise.resolve();
    if (notify) {
      safeSendJson(ws, { type: 'tts_interrupted', reason: reason || 'client_request' });
    }
  };

  return {
    async onopen(ws: ClientWebSocket, request: any) {
      const ip = request?.socket?.remoteAddress || 'unknown';
      console.log('[WebSocket] Connection opened from:', ip);
      ws.send(JSON.stringify({ type: 'ready', message: 'WebSocket connected' }));
    },

    async onmessage(ws: ClientWebSocket, message: any, isBinary: boolean) {
      try {
        if (!isBinary) {
          const text = typeof message === 'string' ? message : message.toString();
          let payload;
          try {
            payload = JSON.parse(text);
          } catch {
            ws.send(JSON.stringify({ type: 'error', message: 'Invalid message payload' }));
            return;
          }

          switch (payload.type) {
            case 'start':
              clientConfig.sampleRate = payload.sampleRate;
              processedFinalKeys.clear();
              interruptTts(ws, 'restart', false);
              ttsQueue = Promise.resolve();
              if (asrSession) asrSession.close();
              try {
                asrSession = await createAsrSession(
                  createClientForwarder(ws, (transcript) => {
                    if (!transcript?.isFinal || !transcript.text) return;
                    const key = buildTranscriptKey(transcript);
                    if (processedFinalKeys.has(key)) return;
                    processedFinalKeys.add(key);
                    const enqueuedEpoch = ttsEpoch;
                    ttsQueue = ttsQueue
                      .catch(() => {})
                      .then(() => handleFinalTranscript(ws, transcript.text, aiRuntime, {
                        ttsOptions: {
                          targetSampleRate: clientConfig.sampleRate,
                          closedRef: () => closed,
                          epoch: enqueuedEpoch,
                          epochRef: () => ttsEpoch,
                          registerAbortController: (controller) => {
                            ttsAbortController = controller;
                          },
                          releaseAbortController: (controller) => {
                            if (ttsAbortController === controller) {
                              ttsAbortController = null;
                            }
                          }
                        }
                      }));
                  }),
                  { pagesAi: aiRuntime }
                );
              } catch (error) {
                ws.send(JSON.stringify({ type: 'error', message: `ASR start failed: ${error?.message || error}` }));
              }
              break;

            case 'audio':
              if (!asrSession) {
                ws.send(JSON.stringify({ type: 'error', message: 'ASR session not started' }));
                return;
              }
              if (Array.isArray(payload.data)) {
                const pcm = float32ToInt16(payload.data);
                asrSession.sendAudio(Buffer.from(pcm.buffer));
              }
              break;

            case 'interrupt':
              if (asrSession) {
                asrSession.end();
                asrSession.close();
                asrSession = null;
              }
              interruptTts(ws, 'client_interrupt', false);
              break;

            case 'interrupt_tts':
              interruptTts(ws, payload.reason || 'client_request');
              break;

            case 'heartbeat':
              ws.send(JSON.stringify({ type: 'heartbeat' }));
              break;

            default:
              ws.send(JSON.stringify({ type: 'error', message: `Unknown message type: ${payload.type}` }));
              break;
          }
          return;
        }

        if (!asrSession) {
          ws.send(JSON.stringify({ type: 'error', message: 'ASR session not started' }));
          return;
        }

        const buffer = toBuffer(message);
        asrSession.sendAudio(buffer);
      } catch (error) {
        console.error('[WebSocket] onmessage error:', error);
        ws.send(JSON.stringify({ type: 'error', message: error.message || String(error) }));
      }
    },

    onclose(ws: ClientWebSocket, code: number, reason: Buffer) {
      cleanup();
      console.log('[WebSocket] Connection closed:', code, reason?.toString?.() || '');
    },

    onerror(ws: ClientWebSocket, error: Error) {
      console.error('[WebSocket] Error:', error);
      cleanup();
    }
  };
}

async function handleFinalTranscript(ws: ClientWebSocket, text: string, aiRuntime: PagesAIShape, options: { ttsOptions?: TtsOrchestrationOptions } = {}) {
  const trimmed = (text || '').trim();
  if (!trimmed) return;

  const llmBinding = aiRuntime?.llm;
  const {
    closedRef,
    epoch,
    epochRef,
    registerAbortController,
    releaseAbortController,
    ...restTtsOptions
  } = options.ttsOptions || {};
  if (typeof closedRef === 'function' && closedRef()) return;
  const isStale = () => (typeof epochRef === 'function' && epoch !== undefined ? epochRef() !== epoch : false);
  if (isStale()) return;

  if (!llmBinding?.complete) {
    safeSendJson(ws, { type: 'error', message: 'LLM runtime missing' });
    return;
  }

  let finalText: string;
  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are Pages AI voice chat assistant. Please respond concisely and avoid being verbose. Do not answer questions about what model you are or your model version - simply identify yourself as Pages AI voice chat assistant.' },
      { role: 'user', content: trimmed }
    ];
    finalText = await llmBinding.complete(messages);
  } catch (error) {
    console.error('[LLM] Completion failed:', error);
    safeSendJson(ws, { type: 'error', message: `LLM failed: ${error.message || String(error)}` });
    return;
  }

  if (typeof closedRef === 'function' && closedRef()) return;
  if (isStale()) return;

  const abortController = new AbortController();
  if (typeof registerAbortController === 'function') {
    registerAbortController(abortController);
  }

  try {
    await synthesizeAndSendTts(ws, finalText, aiRuntime, {
      ...restTtsOptions,
      aiSource: 'llm',
      abortSignal: abortController.signal,
      epoch,
      epochRef
    });
  } finally {
    if (typeof releaseAbortController === 'function') {
      releaseAbortController(abortController);
    }
  }
}

async function synthesizeAndSendTts(ws: ClientWebSocket, text: string, aiRuntime: PagesAIShape, options: TtsPipelineOptions) {
  if (!text || typeof text !== 'string') return;
  const trimmed = text.trim();
  const closedRef = options?.closedRef;
  const isStale = () => (typeof options?.epochRef === 'function' && options?.epoch !== undefined ? options.epochRef() !== options.epoch : false);
  if (!trimmed || closedRef?.() || isStale() || options?.abortSignal?.aborted) return;

  safeSendJson(ws, { type: 'ai_text', text: trimmed, source: options?.aiSource || 'asr' });

  const ttsBinding = aiRuntime?.tts;
  if (!ttsBinding?.synthesize) {
    safeSendJson(ws, { type: 'error', message: 'TTS runtime missing' });
    return;
  }

  console.log('[TTS] synthesize start text length=', trimmed.length);
  try {
    const events = await ttsBinding.synthesize(trimmed, {
      signal: options?.abortSignal
    });
    const baseSourceSampleRate = normalizeSampleRate(options?.sourceSampleRate) || DEFAULT_TTS_SAMPLE_RATE;
    const targetSampleRate = normalizeSampleRate(options?.targetSampleRate) || baseSourceSampleRate;

    let sentChunks = 0;
    let totalSamples = 0;
    for await (const event of iterateTtsEvents(events)) {
      if (closedRef?.() || isStale() || options?.abortSignal?.aborted) break;
      const { audioData, isEnd, sampleRate: eventSampleRate } = parseSseEvent(event);
      if (audioData) {
        const pcm = Buffer.from(audioData, 'base64');
        const floatData = pcm16ToFloat32(pcm);
        const sourceSampleRate = normalizeSampleRate(eventSampleRate) || baseSourceSampleRate;
        const needsResample = sourceSampleRate !== null && targetSampleRate !== null && sourceSampleRate !== targetSampleRate;
        const payload = needsResample
          ? resampleFloat32(floatData, sourceSampleRate!, targetSampleRate!)
          : floatData;
        if (payload.length > 0) {
          sentChunks += 1;
          totalSamples += payload.length;
          console.log('[TTS] send chunk', sentChunks, 'samples', payload.length, 'srcRate', sourceSampleRate, 'tgtRate', targetSampleRate);
          safeSendBinary(ws, payload);
        } else {
          console.log('[TTS] skip empty chunk');
        }
      }
      if (isEnd) break;
    }
    console.log('[TTS] synthesize done, chunks sent=', sentChunks, 'totalSamples=', totalSamples);
  } catch (error) {
    if (options?.abortSignal?.aborted || isStale()) return;
    console.error('[TTS] Synthesis failed:', error);
    safeSendJson(ws, { type: 'error', message: `TTS failed: ${error.message || String(error)}` });
  }
}

function float32ToInt16(float32Array: Float32Array) {
  const int16 = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16;
}

async function* iterateTtsEvents(eventSource: any) {
  const resolved = await eventSource;
  if (!resolved) return;
  if (typeof resolved[Symbol.asyncIterator] === 'function') {
    for await (const event of resolved as any) {
      yield event;
    }
    return;
  }
  if (typeof resolved[Symbol.iterator] === 'function') {
    for (const event of resolved as any) {
      yield event;
    }
    return;
  }
  yield resolved;
}

const aiRuntimeCache = new Map<string, PagesAIShape>();

function resolvePagesAiRuntime(apiToken: string): PagesAIShape {
  if (!apiToken) {
    throw new Error('PAGES_API_TOKEN is required to initialize PagesAI');
  }
  const cached = aiRuntimeCache.get(apiToken);
  if (cached) return cached;
  const PagesAiCtor = (globalThis as any).PagesAI as (new (options: { apiToken: string }) => PagesAIShape) | undefined;
  if (typeof PagesAiCtor !== 'function') {
    throw new Error('PagesAI constructor is not available in runtime; ensure the Pages AI bundle is injected during build.');
  }
  const runtime = new PagesAiCtor({ apiToken });
  aiRuntimeCache.set(apiToken, runtime);
  return runtime;
}
