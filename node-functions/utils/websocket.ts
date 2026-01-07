type ClientWebSocket = {
  send: (data: any) => void;
  close?: () => void;
};

export function createClientForwarder(ws: ClientWebSocket, onTranscript: (data: any) => void) {
  return {
    send(data: any) {
      tryHandleTranscript(data, onTranscript);
      try {
        ws.send(data);
      } catch (err) {
        console.error('[WebSocket] Forward send failed:', err);
      }
    }
  };
}

export function tryHandleTranscript(payload: any, handler: (data: any) => void) {
  if (!handler || typeof payload !== 'string') return;
  try {
    const parsed = JSON.parse(payload);
    if (parsed?.type === 'transcript') {
      handler(parsed);
    }
  } catch {
    // ignore parse errors from non-JSON payloads
  }
}

export function buildTranscriptKey(transcript: any) {
  if (Number.isFinite(transcript.index)) {
    return `idx:${transcript.index}`;
  }
  const text = (transcript.text || '').trim();
  const start = Number.isFinite(transcript.startTime) ? transcript.startTime : 's';
  const end = Number.isFinite(transcript.endTime) ? transcript.endTime : 'e';
  return `txt:${text}|${start}-${end}`;
}

export function safeSendJson(ws: ClientWebSocket, payload: any) {
  if (!ws || typeof ws.send !== 'function') return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    console.error('[WebSocket] Send JSON failed:', err);
  }
}

export function safeSendBinary(ws: ClientWebSocket, floatArray: Float32Array) {
  if (!ws || typeof ws.send !== 'function' || !floatArray?.buffer) return;
  try {
    const buf = Buffer.from(floatArray.buffer, floatArray.byteOffset, floatArray.byteLength);
    ws.send(buf);
  } catch (err) {
    console.error('[WebSocket] Send audio failed:', err);
  }
}
