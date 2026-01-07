import type { AsrSocketHandle, PagesAIShape } from '../types/pages-ai';
import { extractText, randomId, toBuffer } from './utils';

type ClientSocket = {
  send: (data: any) => void;
};

type AsrState = {
  ready: boolean;
  closed: boolean;
  ended: boolean;
  queue: any[];
};

export async function createAsrSession(
  clientWs: ClientSocket,
  options: { pagesAi?: PagesAIShape; aiRuntime?: PagesAIShape; voiceId?: string } = {}
) {
  const aiRuntime = options.aiRuntime || options.pagesAi;
  const asrBinding = aiRuntime?.asr;
  if (!aiRuntime) {
    throw new Error('ASR runtime binding missing');
  }
  if (!asrBinding?.createSocket) {
    throw new Error('ASR runtime binding missing');
  }

  const voiceId = options.voiceId || randomId();
  const connection: AsrSocketHandle = await asrBinding.createSocket();
  if (!connection?.socket) {
    throw new Error('ASR socket creation failed');
  }
  const resolvedVoiceId = connection.voiceId || voiceId;
  const resolvedEngineModel = connection.engineModelType;
  const asrWs = connection.socket;
  const state: AsrState = { ready: false, closed: false, ended: false, queue: [] };

  console.log(`[ASR] Connecting voice_id=${resolvedVoiceId}, engine=${resolvedEngineModel}`);

  asrWs.on('open', () => {
    state.ready = true;
    flushQueue(asrWs, state, clientWs);
    clientWs.send(JSON.stringify({
      type: 'asr_ready',
      voiceId: resolvedVoiceId,
      engine: resolvedEngineModel
    }));
  });

  asrWs.on('message', (data: any) => handleAsrMessage(data, clientWs));

  asrWs.on('close', (code: number, reason: Buffer) => {
    const alreadyClosed = state.closed;
    state.ready = false;
    state.closed = true;
    if (!alreadyClosed) {
      clientWs.send(JSON.stringify({
        type: 'asr_closed',
        code,
        reason: reason?.toString?.() || ''
      }));
    }
  });

  asrWs.on('error', (err: Error) => {
    const alreadyClosed = state.closed;
    state.ready = false;
    state.closed = true;
    if (!alreadyClosed) {
      clientWs.send(JSON.stringify({ type: 'error', message: `ASR socket error: ${err.message}` }));
    }
  });

  return {
    sendAudio(chunk: any) {
      if (!chunk || state.closed || state.ended) return;
      const payload = toBuffer(chunk);
      if (!state.ready) {
        state.queue.push(payload);
        return;
      }
      try {
        asrWs.send(payload);
      } catch (err: any) {
        clientWs.send(JSON.stringify({ type: 'error', message: `Send to ASR failed: ${err.message}` }));
      }
    },
    end() {
      if (state.ended) return;
      state.ended = true;
      const endPayload = JSON.stringify({ type: 'end' });
      if (!state.ready) {
        state.queue.push(endPayload);
        return;
      }
      try {
        asrWs.send(endPayload);
      } catch (err: any) {
        clientWs.send(JSON.stringify({ type: 'error', message: `End stream failed: ${err.message}` }));
      }
    },
    close() {
      if (state.closed) return;
      const alreadyEnded = state.ended;
      state.closed = true;
      try {
        if (!alreadyEnded) {
          asrWs.send(JSON.stringify({ type: 'end' }));
        }
      } catch {
        // ignore
      }
      try {
        asrWs.close();
      } catch {
        // ignore
      }
    }
  };
}

// ASR response field meanings (documentation excerpt):
// slice_type: 0=recognition start, 1=recognition in progress(non-stable), 2=recognition end(stable)
// index: sentence sequence number in the entire stream (starting from 0, incrementing)
// start_time/end_time: sentence timing in the entire stream (ms)
// voice_text_str: sentence text result
// word_list: word-level timestamps, stable_flag=1 indicates stable state
function handleAsrMessage(data: any, clientWs: ClientSocket) {
  let payload: any;
  try {
    payload = typeof data === 'string' ? JSON.parse(data) : JSON.parse(data.toString());
  } catch {
    return;
  }

  if (payload.code !== undefined && payload.code !== 0) {
    const message = payload.message || 'Unknown ASR error';
    clientWs.send(JSON.stringify({ type: 'error', message: `ASR error ${payload.code}: ${message}` }));
    return;
  }

  const result: any = payload.result || {};
  const text = extractText(result);
  if (!text) return;

  const sliceType = result.slice_type;
  const isFinal = sliceType === 2 || payload.final === 1;
  clientWs.send(JSON.stringify({
    type: 'transcript',
    text,
    isFinal,
    index: result.index,
    sliceType,
    startTime: result.start_time,
    endTime: result.end_time,
    wordList: result.word_list,
    wordSize: result.word_size
  }));
}

function flushQueue(asrWs: any, state: AsrState, clientWs: ClientSocket) {
  if (!state.ready || !state.queue.length) return;
  while (state.queue.length) {
    const item = state.queue.shift();
    try {
      asrWs.send(item);
    } catch (err) {
      clientWs.send(JSON.stringify({ type: 'error', message: `Send to ASR failed: ${err.message}` }));
      break;
    }
  }
}
