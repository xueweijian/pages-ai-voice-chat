// AudioWorklet resampler that downsamples input audio to the target sample rate
// and emits fixed-duration chunks for streaming.

class ResampleProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = options?.processorOptions?.targetSampleRate || 16000;
    this.chunkMs = options?.processorOptions?.chunkMs || 40;
    this.ratio = sampleRate / this.targetSampleRate;
    this.position = 0;
    this.buffer = [];
    this.packetSize = Math.round(this.targetSampleRate * (this.chunkMs / 1000)); // e.g. 640 samples for 40ms@16k
    
    // VAD (Voice Activity Detection) configuration
    this.vadThreshold = options?.processorOptions?.vadThreshold || 0.01; // Volume threshold
    this.vadDurationMs = options?.processorOptions?.vadDurationMs || 400; // VAD duration (silence detection window)
    this.interruptSensitivityMs = options?.processorOptions?.interruptSensitivityMs || 200; // Interrupt sensitivity (voice detection window)
    
    // VAD state tracking
    this.vadBuffer = [];
    this.vadBufferSize = Math.round(this.targetSampleRate * (this.vadDurationMs / 1000));
    this.interruptBufferSize = Math.round(this.targetSampleRate * (this.interruptSensitivityMs / 1000));
    this.isVoiceActive = false;
    this.voiceStartTime = 0;
    
    // Noise reduction configuration
    this.noiseReductionEnabled = options?.processorOptions?.noiseReductionEnabled ?? true;
    this.noiseGateThreshold = options?.processorOptions?.noiseGateThreshold || 0.005; // Noise gate threshold
    this.noiseFloor = 0; // Noise floor estimation
    this.noiseEstimationSamples = [];
    this.noiseEstimationSize = Math.round(this.targetSampleRate * 0.5); // 500ms for noise estimation
    this.noiseUpdateAlpha = 0.95; // Noise estimation smoothing factor
  }

  process(inputs) {
    const input = inputs?.[0];
    if (!input || input.length === 0) return true;

    const channel = input[0];
    if (!channel) return true;

    // Downsample by taking one sample every `ratio` input samples (simple but low overhead)
    for (let i = 0; i < channel.length; i++) {
      this.position += 1;
      if (this.position >= this.ratio) {
        let sample = channel[i];
        
        // Apply noise reduction processing
        if (this.noiseReductionEnabled) {
          sample = this.applyNoiseReduction(sample);
        }
        
        this.buffer.push(sample);
        this.position -= this.ratio;
        
        // VAD detection - add sample to VAD buffer
        this.vadBuffer.push(Math.abs(sample));
        if (this.vadBuffer.length > this.vadBufferSize) {
          this.vadBuffer.shift();
        }
      }
    }

    // Detect voice activity
    this.detectVoiceActivity();

    // Emit fixed-size chunks for deterministic WS pacing
    while (this.buffer.length >= this.packetSize) {
      const packet = this.buffer.slice(0, this.packetSize);
      this.port.postMessage({
        type: 'audio',
        data: new Float32Array(packet),
        voiceActive: this.isVoiceActive
      });
      this.buffer = this.buffer.slice(this.packetSize);
    }

    return true;
  }

  applyNoiseReduction(sample) {
    const absSample = Math.abs(sample);
    
    // Noise estimation phase: collect initial samples to estimate noise floor
    if (this.noiseEstimationSamples.length < this.noiseEstimationSize) {
      this.noiseEstimationSamples.push(absSample);
      if (this.noiseEstimationSamples.length === this.noiseEstimationSize) {
        // Calculate noise floor (using median or lower percentile)
        const sorted = [...this.noiseEstimationSamples].sort((a, b) => a - b);
        this.noiseFloor = sorted[Math.floor(sorted.length * 0.1)]; // 10th percentile
      }
      return sample; // Don't process during estimation phase
    }
    
    // Adaptively update noise floor (exponential moving average)
    if (absSample < this.noiseFloor * 1.5) {
      this.noiseFloor = this.noiseUpdateAlpha * this.noiseFloor + (1 - this.noiseUpdateAlpha) * absSample;
    }
    
    // Noise gate: attenuate signal if below threshold
    const effectiveThreshold = Math.max(this.noiseGateThreshold, this.noiseFloor * 2);
    
    if (absSample < effectiveThreshold) {
      // Soft attenuation instead of complete silence to avoid abrupt changes
      const ratio = absSample / effectiveThreshold;
      return sample * Math.pow(ratio, 2); // Quadratic attenuation curve
    }
    
    // Spectral subtraction: subtract noise floor influence from signal
    const sign = sample >= 0 ? 1 : -1;
    const reduced = Math.max(0, absSample - this.noiseFloor * 0.5);
    
    return sign * reduced;
  }

  detectVoiceActivity() {
    if (this.vadBuffer.length < this.interruptBufferSize) {
      return;
    }

    // Calculate average volume within recent interruptSensitivityMs time window
    const recentSamples = this.vadBuffer.slice(-this.interruptBufferSize);
    const avgVolume = recentSamples.reduce((sum, val) => sum + val, 0) / recentSamples.length;

    // Calculate average volume across entire VAD window
    const vadAvgVolume = this.vadBuffer.reduce((sum, val) => sum + val, 0) / this.vadBuffer.length;

    const currentTime = currentFrame / sampleRate * 1000;

    // Detect voice activity start (based on interrupt sensitivity window)
    if (!this.isVoiceActive && avgVolume > this.vadThreshold) {
      this.isVoiceActive = true;
      this.voiceStartTime = currentTime;
      this.port.postMessage({
        type: 'vad',
        event: 'voice_start',
        volume: avgVolume,
        timestamp: currentTime
      });
    }
    // Detect voice activity end (based on full VAD window)
    else if (this.isVoiceActive && vadAvgVolume < this.vadThreshold) {
      const duration = currentTime - this.voiceStartTime;
      this.isVoiceActive = false;
      this.port.postMessage({
        type: 'vad',
        event: 'voice_end',
        volume: vadAvgVolume,
        duration: duration,
        timestamp: currentTime
      });
    }
  }
}

registerProcessor('resample-processor', ResampleProcessor);
