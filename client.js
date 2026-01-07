const statusBadge = document.getElementById('statusBadge');
const micStatusEl = document.getElementById('micStatus');
const liveHintEl = document.getElementById('liveHint');
const queueCountEl = document.getElementById('queueCount');
const transcriptList = document.getElementById('transcriptList');
const logList = document.getElementById('logList');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const clearLogBtn = document.getElementById('clearLogBtn');
const transcriptNodes = new Map();

// Upstream ASR expects 16 kHz / 40 ms PCM (1280 bytes per frame). Keep the
// capture-side resample aligned to that to avoid pitch/speed issues through the pipeline.
const TARGET_SAMPLE_RATE = 16000;
const CHUNK_MS = 40;
const HEARTBEAT_INTERVAL = 5000;
// VAD configuration parameters
const VAD_THRESHOLD = 0.01; // Volume threshold, adjustable as needed
const VAD_DURATION_MS = 400; // VAD duration (silence detection window)
const INTERRUPT_SENSITIVITY_MS = 200; // Interrupt sensitivity (voice detection window)
// Noise reduction configuration parameters
const NOISE_REDUCTION_ENABLED = true; // Whether to enable additional noise reduction
const NOISE_GATE_THRESHOLD = 0.005; // Noise gate threshold, signals below this will be attenuated
const WS_PATH = (() => {
  const params = new URLSearchParams(location.search);
  const path = params.get('wsPath');
  if (path) return path.startsWith('/') ? path : `/${path}`;
  return '/websocket';
})();

const statusThemes = {
  idle: 'border-slate-700 bg-slate-800/80 text-slate-200',
  connecting: 'border-amber-500/40 bg-amber-500/15 text-amber-100 shadow-[0_0_0_1px_rgba(251,191,36,0.05)]',
  live: 'border-emerald-400/50 bg-emerald-500/15 text-emerald-100 shadow-[0_0_0_1px_rgba(16,185,129,0.08)]',
  error: 'border-rose-400/50 bg-rose-500/15 text-rose-100'
};

const logThemes = {
  info: 'border-white/5 bg-slate-900/60 text-slate-200',
  success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100',
  error: 'border-rose-500/30 bg-rose-500/10 text-rose-100'
};

const ui = {
  setStatus(label, tone = 'idle') {
    statusBadge.textContent = label;
    statusBadge.className = `inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold border transition-colors ${statusThemes[tone] || statusThemes.idle}`;
  },
  setMicStatus(text) {
    micStatusEl.textContent = text;
  },
  setLiveHint(text) {
    liveHintEl.textContent = text;
  },
  setQueue(count) {
    queueCountEl.textContent = count;
  },
  clearLogs() {
    logList.innerHTML = `<div class="rounded-lg bg-slate-900/60 px-3 py-2 text-slate-400">${window.t('logEmpty')}</div>`;
    logList.dataset.empty = 'true';
  },
  resetTranscripts(message = null) {
    const msg = message || window.t('transcriptEmpty');
    transcriptList.innerHTML = `<div class="rounded-xl border border-white/5 bg-slate-900/60 px-4 py-3 text-sm text-slate-400">${msg}</div>`;
    transcriptList.dataset.empty = 'true';
    transcriptNodes.clear();
  },
  addLog(message, tone = 'info') {
    const prefix = `[VoiceChat ${new Date().toLocaleTimeString()}]`;
    const printer = tone === 'error' ? console.error : console.log;
    printer(`${prefix} ${message}`);
    if (logList.dataset.empty === 'true') {
      logList.innerHTML = '';
      logList.dataset.empty = 'false';
    }
    const row = document.createElement('div');
    row.className = `flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${logThemes[tone] || logThemes.info}`;
    row.innerHTML = `<span class="mt-1 text-[11px] text-slate-400">${new Date().toLocaleTimeString()}</span><span class="flex-1">${message}</span>`;
    logList.appendChild(row);
    logList.scrollTop = logList.scrollHeight;
  },
  addLogSilent(message, tone = 'info') {
    const prefix = `[VoiceChat ${new Date().toLocaleTimeString()}]`;
    const printer = tone === 'error' ? console.error : console.log;
    printer(`${prefix} ${message}`);
  },
  upsertTranscript({ index, text, isFinal = false, sliceType, startTime, endTime }) {
    if (transcriptList.dataset.empty === 'true') {
      transcriptList.innerHTML = '';
      transcriptList.dataset.empty = 'false';
    }

    const key = Number.isFinite(index) ? index : `u-${transcriptNodes.size}`;
    const existing = transcriptNodes.get(key);
    const statusLabel = isFinal ? window.t('statusFinal') : sliceType === 0 ? window.t('statusStart') : window.t('statusRealtime');
    const badgeClass = isFinal
      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-100'
      : sliceType === 0
        ? 'border-amber-400/40 bg-amber-500/10 text-amber-100'
        : 'border-sky/40 bg-sky/15 text-sky-50';
    const containerClass = isFinal ? 'bg-emerald-500/5 border-emerald-400/20' : 'bg-slate-900/60 border-white/5';
    const timeLabel = formatTimeRange(startTime, endTime);
    const headerMeta = `#${Number.isFinite(index) ? index : '—'}${timeLabel ? ` · ${timeLabel}` : ''}`;

    if (!existing) {
      const item = document.createElement('div');
      item.dataset.index = key;
      item.className = `rounded-xl border px-4 py-3 ${containerClass}`;
      item.innerHTML = `
        <div class="flex items-center gap-2 text-xs text-slate-300">
          <span class="status-badge inline-flex items-center gap-1 rounded-full px-2 py-1 ${badgeClass}">${statusLabel}</span>
          <span class="text-slate-400">ASR</span>
          <span class="header-meta ml-auto text-[11px] text-slate-500">${headerMeta}</span>
        </div>
        <p class="content-text mt-2 text-base leading-relaxed text-white">${text}</p>
      `;
      transcriptList.appendChild(item);
      transcriptNodes.set(key, item);
    } else {
      existing.className = `rounded-xl border px-4 py-3 ${containerClass}`;
      const statusEl = existing.querySelector('.status-badge');
      const metaEl = existing.querySelector('.header-meta');
      const textEl = existing.querySelector('.content-text');
      if (statusEl) {
        statusEl.textContent = statusLabel;
        statusEl.className = `status-badge inline-flex items-center gap-1 rounded-full px-2 py-1 ${badgeClass}`;
      }
      if (metaEl) {
        metaEl.textContent = headerMeta;
      }
      if (textEl) {
        textEl.textContent = text;
      }
    }

    transcriptList.scrollTop = transcriptList.scrollHeight;
  }
};

class VoiceChat {
  constructor(uiHandlers) {
    this.ui = uiHandlers;
    this.ws = null;
    this.audioContext = null;
    this.mediaStream = null;
    this.audioWorklet = null;
    this.audioQueue = [];
    this.isPlaying = false;
    this.stopping = false;
    this.heartbeatTimer = null;
    this.actualSampleRate = null;
    this.currentSource = null;
    this.abortPlayback = false;
    this.ttsActive = false;
    this.ttsSourceIndex = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.asrReady = false;
    this.scheduledEndTime = 0; // Track the end time of scheduled audio
    this.scheduledSources = []; // Track all scheduled audio sources
  }

  async start() {
    this.stopping = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ui.setStatus(window.t('statusConnecting'), 'connecting');
    this.ui.setLiveHint(window.t('liveHintInitAudio'));
    this.ui.resetTranscripts(window.t('transcriptWaitingInput'));
    try {
      await this.setupAudio();
      await this.setupWebSocket();
    } catch (error) {
      await this.teardown();
      throw error;
    }
  }

  handleVadEvent(vadData) {
    const { event, volume, duration, timestamp } = vadData;
    
    if (event === 'voice_start') {
      // User started speaking detected, interrupt TTS if playing
      if (this.ttsActive || this.isPlaying || this.audioQueue.length > 0) {
        const message = `${window.t('vadVoiceDetected')}${volume.toFixed(4)}${window.t('vadInterruptPlayback')}`;
        this.ui.addLog(message);
        this.interruptPlayback(window.t('voiceInterruptedSpeaking'));
      }
    } else if (event === 'voice_end') {
      // Voice activity ended
      const message = `${window.t('vadVoiceEnded')}${duration?.toFixed(0)}${window.t('vadVolumeInfo')}${volume.toFixed(4)})`;
      this.ui.addLogSilent(message);
    }
  }

  async setupAudio() {
    try {
      this.ui.setMicStatus(window.t('micRequesting'));
      // Keep capture at 48k, resample to 16k/40ms chunks in Worklet to reduce WS frames and load
      this.audioContext = new AudioContext({ sampleRate: 48000 });
      await this.audioContext.resume();
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000
        }
      });
      const trackRate = this.mediaStream.getAudioTracks()?.[0]?.getSettings?.().sampleRate;
      this.actualSampleRate = trackRate || this.audioContext.sampleRate;
      this.ui.addLog(`${window.t('logMicAuthorized')} ${this.actualSampleRate} Hz`, 'success');
      if (this.actualSampleRate !== 48000) {
        this.ui.addLog(window.t('logMicRateWarning'), 'info');
      }
      this.ui.setMicStatus(`${window.t('micCapturing')} (${this.actualSampleRate} Hz → ${TARGET_SAMPLE_RATE} Hz)`);

      await this.audioContext.audioWorklet.addModule('/audio-processor.js');
      const source = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.audioWorklet = new AudioWorkletNode(this.audioContext, 'resample-processor', {
        processorOptions: {
          targetSampleRate: TARGET_SAMPLE_RATE,
          chunkMs: CHUNK_MS,
          vadThreshold: VAD_THRESHOLD,
          vadDurationMs: VAD_DURATION_MS,
          interruptSensitivityMs: INTERRUPT_SENSITIVITY_MS,
          noiseReductionEnabled: NOISE_REDUCTION_ENABLED,
          noiseGateThreshold: NOISE_GATE_THRESHOLD
        }
      });
      source.connect(this.audioWorklet);
      // Connect node to destination to keep processing chain active, but don't playback
      this.audioWorklet.connect(this.audioContext.destination);

      this.audioWorklet.port.onmessage = (e) => {
        // Handle VAD events (no need to check WebSocket status)
        if (e.data.type === 'vad') {
          this.handleVadEvent(e.data);
          return;
        }
        
        // Handle audio data
        if (e.data.type === 'audio') {
          if (this.ws?.readyState !== WebSocket.OPEN) {
            console.warn('[Audio] WebSocket not open, skipping audio packet');
            return;
          }
          if (!this.asrReady) {
            console.warn('[Audio] ASR not ready, skipping audio packet');
            return;
          }
          const pcm = float32ToInt16(e.data.data);
          console.log('[Audio] Sending audio packet, size:', pcm.buffer.byteLength);
          try {
            this.ws.send(pcm.buffer);
          } catch (err) {
            this.ui.addLog(`${window.t('logSendAudioFailed')}：${err.message}`, 'error');
          }
          return;
        }
        
        // Unknown message type
        console.warn('[Audio] Unknown message type:', e.data);
      };

      this.ui.addLog(`${window.t('logWorkletInit')}，${CHUNK_MS}ms ${window.t('logChunkPackaging')}`, 'success');
      this.ui.setLiveHint(window.t('liveHintInitWs'));
    } catch (error) {
      throw new Error(`${window.t('logAudioInitFailed')}：${error.message}`);
    }
  }

  async setupWebSocket() {
    return new Promise((resolve, reject) => {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        try {
          this.ws.onopen = null;
          this.ws.onclose = null;
          this.ws.onerror = null;
          this.ws.onmessage = null;
          this.ws.close();
        } catch {
          // ignore
        }
      }
      let settled = false;
      const safeResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const safeReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      try {
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        this.ws = new WebSocket(`${protocol}//${location.host}${WS_PATH}`);
        this.ws.binaryType = 'arraybuffer';
      } catch (error) {
        safeReject(new Error(`${window.t('logWsCannotCreate')}：${error.message}`));
        return;
      }

      this.ws.onopen = () => {
        const wasReconnecting = this.reconnectAttempts > 0;
        this.reconnectAttempts = 0;
        if (!wasReconnecting) {
          this.ui.addLogSilent(window.t('logWsConnected'), 'success');
        }
        this.ui.setStatus(window.t('statusConnected'), 'live');
        if (!wasReconnecting) {
          this.ui.setLiveHint(window.t('liveHintStartTalking'));
        }
        this.asrReady = false; // Reset ASR ready status
        this.ws.send(JSON.stringify({
          type: 'start',
          sampleRate: TARGET_SAMPLE_RATE,
          chunkMs: CHUNK_MS
        }));
        this.startHeartbeat();
        safeResolve();
      };

      this.ws.onerror = () => {
        this.ui.addLogSilent(window.t('logWsError'), 'error');
        if (!this.stopping) {
          this.scheduleReconnect('error');
        }
        safeReject(new Error('WebSocket error'));
      };

      this.ws.onclose = (event) => {
        this.stopHeartbeat();
        this.interruptPlayback(window.t('clearQueueOnDisconnect'), false, false);
        if (this.stopping) {
          this.ui.addLogSilent(window.t('logSessionClosed'));
          return;
        }
        // Silent reconnect, don't update UI status
        this.scheduleReconnect('close');
        safeReject(new Error('WebSocket closed'));
      };

      this.ws.onmessage = (event) => this.handleWsMessage(event);
    });
  }

  scheduleReconnect(reason = 'unknown') {
    if (this.stopping) return;
    if (this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 10000);
    // Silent reconnect, don't log
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      try {
        await this.setupWebSocket();
      } catch (error) {
        // Silent reconnect failed, continue retrying
        this.scheduleReconnect('retry_failed');
      }
    }, delay);
  }

  handleWsMessage(event) {
    if (typeof event.data === 'string') {
      try {
        const msg = JSON.parse(event.data);
        switch (msg.type) {
          case 'transcript':
            this.ui.upsertTranscript({
              index: msg.index,
              text: msg.text,
              isFinal: msg.isFinal,
              sliceType: msg.sliceType,
              startTime: msg.startTime,
              endTime: msg.endTime
            });
            if (msg.isFinal && Number.isFinite(msg.index)) {
              this.ttsSourceIndex = msg.index;
            }
            if (
              this.ttsActive &&
              (!msg.isFinal || (Number.isFinite(msg.index) && this.ttsSourceIndex !== null && msg.index !== this.ttsSourceIndex))
            ) {
              this.interruptPlayback(window.t('voiceInterruptedSpeaking'));
            }
            if (msg.sliceType === 0) this.ui.addLog(`${window.t('logStartRecognition')} #${msg.index ?? '-'}`);
            if (msg.isFinal) this.ui.addLog(`${window.t('logRecognitionComplete')} #${msg.index ?? '-'}：${msg.text}`);
            break;
          case 'audio':
            this.audioQueue.push(msg.data);
            this.ui.setQueue(this.audioQueue.length);
            if (!this.isPlaying) {
              console.log('[Client] start playback from JSON audio frame, queue len', this.audioQueue.length);
              this.playAudioQueue();
            }
            this.ttsActive = true;
            this.ui.setLiveHint(window.t('liveHintReceivedAudio'));
            break;
          case 'tts_interrupted':
            this.interruptPlayback(window.t('serverStoppedPlayback'), false);
            break;
          case 'asr_ready':
            this.asrReady = true; // Mark ASR session as ready
            this.ui.addLog(`${window.t('logAsrReady')}${msg.voiceId || ''} engine=${msg.engine || ''}`);
            break;
          case 'asr_closed':
            this.asrReady = false; // ASR session closed
            this.ui.addLog(`${window.t('logAsrClosed')}${msg.code ?? ''} ${msg.reason || ''}`);
            break;
          case 'ai_text':
            this.ttsActive = true;
            if (msg.text) this.ui.addLog(`${window.t('logAiText')}${msg.text}`);
            break;
          case 'heartbeat':
            break;
          case 'ready':
            // WebSocket connection ready, handle silently
            break;
          case 'error':
            this.ui.addLog(`${window.t('logServerError')}${msg.message || '未知错误'}`, 'error');
            break;
          default:
            this.ui.addLog(`${window.t('logUnknownMsgType')}${msg.type}`);
        }
      } catch (err) {
        this.ui.addLog(`${window.t('logParseFailed')}：${err.message}`, 'error');
      }
      return;
    }

    // Binary audio data, play directly
    if (event.data instanceof ArrayBuffer) {
      const arr = new Float32Array(event.data);
      if (arr.length === 0) {
        this.ui.addLog(window.t('logEmptyAudioFrame'), 'info');
        return;
      }
      this.audioQueue.push(arr);
      this.ui.setQueue(this.audioQueue.length);
      if (!this.isPlaying) {
        console.log('[Client] start playback from binary audio frame, queue len', this.audioQueue.length);
        this.playAudioQueue();
      }
      this.ttsActive = true;
      this.ui.setLiveHint(window.t('liveHintReceivedAudio'));
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'heartbeat' }));
      }
    }, HEARTBEAT_INTERVAL);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async playAudioQueue() {
    if (this.isPlaying) return;
    this.isPlaying = true;
    this.abortPlayback = false;
    
    const processQueue = async () => {
      while (true) {
        if (this.scheduledEndTime === 0 || this.scheduledEndTime < this.audioContext.currentTime) {
          this.scheduledEndTime = this.audioContext.currentTime;
        }

        while (this.audioQueue.length > 0) {
          if (this.abortPlayback) break;
          
          const audioData = this.audioQueue.shift();
          if (!audioData || audioData.length === 0) {
            this.ui.addLog(window.t('logSkipEmptyAudio'), 'info');
            continue;
          }
          
          this.ui.setQueue(this.audioQueue.length);
          
          const audioBuffer = await this.decodeAudio(audioData);
          const source = this.audioContext.createBufferSource();
          source.buffer = audioBuffer;
          source.connect(this.audioContext.destination);
          
          source.start(this.scheduledEndTime);
          this.scheduledEndTime += audioBuffer.duration;
          
          this.scheduledSources.push(source);
          this.currentSource = source;
        }
        
        if (this.abortPlayback) break;

        const remainingTime = this.scheduledEndTime - this.audioContext.currentTime;
        if (remainingTime > 0) {
          await new Promise(resolve => setTimeout(resolve, remainingTime * 1000));
        }

        if (this.audioQueue.length === 0 || this.abortPlayback) {
          break;
        }
      }
      
      this.isPlaying = false;
      this.scheduledSources = [];
      const wasInterrupted = this.abortPlayback;
      this.ttsActive = false;
      this.ttsSourceIndex = null;
      this.abortPlayback = false;
      
      if (wasInterrupted) {
        this.ui.addLog(window.t('logPlaybackInterrupted'));
        this.ui.setLiveHint(window.t('liveHintInterrupted'));
      } else {
        this.ui.addLog(window.t('logPlaybackComplete'));
        this.ui.setLiveHint(window.t('liveHintWaitingInput'));
      }
    };
    
    processQueue();
  }

  decodeAudio(data) {
    const floatData = data instanceof Float32Array ? data : Float32Array.from(data);
    const buffer = this.audioContext.createBuffer(1, floatData.length, TARGET_SAMPLE_RATE);
    buffer.copyToChannel(floatData, 0);
    return buffer;
  }

  interruptPlayback(reason = null, notifyServer = true, logToUi = true) {
    if (!reason) reason = window.t('logPlaybackInterrupted');
    const hasPlayback = this.isPlaying || this.audioQueue.length > 0 || this.currentSource || this.ttsActive;
    if (!hasPlayback) return;

    this.abortPlayback = true;
    this.audioQueue = [];
    this.ttsActive = false;
    this.ttsSourceIndex = null;
    this.ui.setQueue(0);
    this.scheduledEndTime = 0; // Reset scheduled time

    // Stop all scheduled audio sources
    for (const source of this.scheduledSources) {
      try {
        source.stop();
      } catch {
        // ignore
      }
    }
    this.scheduledSources = [];
    
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // ignore
      }
    }

    if (reason && logToUi) this.ui.addLog(reason, 'info');
    this.ui.setLiveHint(window.t('liveHintPlaybackStopped'));

    if (notifyServer && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'interrupt_tts', reason: 'user_speaking' }));
      } catch (err) {
        this.ui.addLog(`${window.t('logInterruptNotifyFailed')}${err.message}`, 'error');
      }
    }
  }

  async stop() {
    this.stopping = true;
    this.interruptPlayback(window.t('sessionStopPlayback'));
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'interrupt' }));
    }
    await this.teardown();
    this.ui.setStatus(window.t('statusStopped'), 'idle');
    this.ui.setLiveHint(window.t('liveHintCanRestart'));
    this.ui.setMicStatus(window.t('micStopped'));
  }

  async teardown() {
    this.stopping = true;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.audioWorklet) {
      this.audioWorklet.port.onmessage = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
    }
    if (this.audioContext && this.audioContext.state !== 'closed') {
      await this.audioContext.close();
    }

    this.audioQueue = [];
    this.isPlaying = false;
    this.abortPlayback = false;
    this.currentSource = null;
    this.ttsActive = false;
    this.ttsSourceIndex = null;
    this.reconnectAttempts = 0;
    this.asrReady = false;
    this.audioWorklet = null;
    this.mediaStream = null;
    this.audioContext = null;
    this.ws = null;
    this.ui.setQueue(0);
  }
}

let chat = null;

startBtn.addEventListener('click', async () => {
  startBtn.disabled = true;
  stopBtn.disabled = true;
  ui.setStatus(window.t('statusConnecting'), 'connecting');
  ui.setLiveHint(window.t('liveHintInitAudio'));
  ui.resetTranscripts(window.t('transcriptPreparing'));

  try {
    chat = new VoiceChat(ui);
    await chat.start();
    stopBtn.disabled = false;
  } catch (error) {
    ui.addLog(error.message, 'error');
    ui.setStatus(window.t('statusError'), 'error');
    ui.setLiveHint(window.t('liveHintInitFailed'));
    ui.setMicStatus(window.t('micUnavailable'));
    chat = null;
    startBtn.disabled = false;
  }
});

stopBtn.addEventListener('click', async () => {
  stopBtn.disabled = true;
  if (chat) {
    await chat.stop();
    chat = null;
  }
  startBtn.disabled = false;
});

clearLogBtn?.addEventListener('click', () => {
  ui.clearLogs();
});

window.addEventListener('beforeunload', () => {
  if (chat) {
    chat.stop();
  }
});

function float32ToInt16(float32Array) {
  const int16 = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16;
}

function formatTimeRange(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '';
  const toSec = (v) => (v / 1000).toFixed(2).replace(/\.0+$/, '');
  return `${toSec(startMs)}s-${toSec(endMs)}s`;
}
