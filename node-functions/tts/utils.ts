/**
 * Parse SSE event data
 * @param {Object} event - SSE event object
 * @returns {Object} Object containing audioData, isEnd, chunkId
 */
export function parseSseEvent(event: { data?: string }) {
  let audioData: string | null = null;
  let isEnd = false;
  let chunkId: string | number | null = null;
  let sampleRate: number | null = null;
  
  try {
    // Handle SSE event format: {'data': '{"Type": "audio", ...}'}
    if (typeof event === 'object' && event.data) {
      const dataContent = event.data.trim();
      if (dataContent) {
        const sseData = JSON.parse(dataContent);
        
        // Check if it's an audio event
        if (sseData.Type === 'audio') {
          chunkId = sseData.ChunkId;
          if (sseData.Audio) {
            audioData = sseData.Audio;
          }
          const srCandidate =
            sseData.SampleRate ??
            sseData.sampleRate ??
            sseData.sample_rate ??
            sseData.AudioSampleRate ??
            sseData.audioSampleRate;
          if (Number.isFinite(srCandidate) && srCandidate > 0) {
            sampleRate = Number(srCandidate);
          }
          
          // Check if it's an end event
          if (sseData.IsEnd) {
            isEnd = true;
          }
        }
      }
    }
  } catch (err) {
    console.error('Parse SSE event failed:', err.message);
  }
  
  return { audioData, isEnd, chunkId, sampleRate };
}

export function pcm16ToFloat32(pcmBuffer: Buffer): Float32Array {
  const view = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength / 2);
  const result = new Float32Array(view.length);
  for (let i = 0; i < view.length; i++) {
    result[i] = view[i] / 0x8000;
  }
  return result;
}

export function resampleFloat32(data: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (!data || !data.length) return new Float32Array();
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) return data;
  if (fromRate === toRate) return data;

  const newLength = Math.max(1, Math.round(data.length * toRate / fromRate));
  const result = new Float32Array(newLength);
  const ratio = fromRate / toRate;

  for (let i = 0; i < newLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, data.length - 1);
    const t = pos - left;
    result[i] = data[left] + (data[right] - data[left]) * t;
  }

  return result;
}
