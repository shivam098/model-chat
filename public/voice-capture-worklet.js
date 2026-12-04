"use strict";
// Voice mode's microphone tap: posts mono Float32 blocks of about 20 ms to the page (components/voice-mode.tsx) and nothing else.
// Its output stays silent. Loaded from /voice-capture-worklet.js because the page's CSP allows scripts from this origin only.
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const frameMs = (options && options.processorOptions && options.processorOptions.frameMs) || 20;
    this.size = Math.max(128, Math.round(sampleRate * frameMs / 1000));
    this.block = new Float32Array(this.size);
    this.filled = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      const count = Math.min(channel.length - offset, this.size - this.filled);
      this.block.set(channel.subarray(offset, offset + count), this.filled);
      this.filled += count;
      offset += count;
      if (this.filled === this.size) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(this.size);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("voice-capture", VoiceCaptureProcessor);
