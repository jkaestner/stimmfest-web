// Sammelt 20-ms-Blöcke vom Mikrofon und schickt sie mit Zeitstempel (AudioContext-Zeit) weiter.
registerProcessor('capture', class extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.round(sampleRate * 0.02); this.block = new Float32Array(this.size); this.fill = 0; }
  process(inputs) {
    const x = inputs[0]?.[0];
    if (!x) { this.fill = 0; return true; }
    for (let i = 0; i < x.length; i++) {
      this.block[this.fill++] = x[i];
      if (this.fill === this.size) {
        this.port.postMessage({ samples: this.block, endTime: (currentFrame + i + 1) / sampleRate }, [this.block.buffer]);
        this.block = new Float32Array(this.size); this.fill = 0;
      }
    }
    return true;
  }
});
