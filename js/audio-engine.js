export const BANK_NAMES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
export const NUM_PADS = 6;
export const NUM_STEPS = 32;

export function createDefaultPad(index, name = `PAD ${index + 1}`, buffer = null) {
  return {
    id: index,
    name,
    buffer,
    start: 0,
    end: 1,
    playMode: 'oneshot', // 'oneshot' | 'gate' | 'loop'
    pitch: 0, // semitoni -24..+24
    lofi: 100, // 10..100 (100 = pulito, 10 = molto lo-fi)
    filter: 100, // 0..100
    volume: 85, // 0..100
    granular: false,
    granMode: 'freeze', // 'freeze' | 'scan'
    granPos: 20, // 0..100
    granSize: 80, // ms 15..250
    granDensity: 12, // Hz 2..40
    granSpread: 15 // 0..100
  };
}

export function createDefaultStep() {
  return {
    active: false,
    prob: 100, // 10..100
    ratchet: 1 // 1..4
  };
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.xyFilter = null;
    this.delayNode = null;
    this.delayFeedback = null;
    this.delayGain = null;
    this.lowCutFilter = null;
    this.convolver = null;
    this.reverbGain = null;
    this.waveshaper = null;
    this.crushGain = null;
    this.crushCurves = new Map();

    this.bpm = 120;
    this.isPlaying = false;
    this.isRecording = false;
    this.currentStep = 0;
    this.nextNoteTime = 0;
    this.schedulerTimer = null;
    this.lookaheadMs = 25;
    this.scheduleAheadSec = 0.1;

    this.activeBank = 0;
    this.selectedPad = 0;
    this.banks = [];
    this.sequences = [];
    this.activeVoices = new Map(); // padKey -> { src, baseRate, stop, grainTimer, scanTimer }

    this.mediaRecorder = null;
    this.audioChunks = [];
    this.recordingPadIndex = null;

    this.mfxState = {
      xyX: 1, // 0..1 -> filtro
      xyY: 0, // 0..1 -> delay
      stutter: false,
      vinyl: false,
      tapestop: false,
      lowcut: false,
      lofi: false,
      reverb: false,
      octave: false,
      gater: false
    };

    this.gaterTimer = null;
    this.vinylTimer = null;

    this.onStepCallback = null;
    this.onPadTriggerCallback = null;
    this.onGranScanCallback = null;
  }

  async unlock() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this._setupGraph();
      if (this.banks.length === 0) {
        this._initDefaultState();
      }
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  _setupGraph() {
    const ctx = this.ctx;

    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 0.85;

    this.xyFilter = ctx.createBiquadFilter();
    this.xyFilter.type = 'lowpass';
    this.xyFilter.frequency.value = 20000;
    this.xyFilter.Q.value = 1.2;

    this.lowCutFilter = ctx.createBiquadFilter();
    this.lowCutFilter.type = 'highpass';
    this.lowCutFilter.frequency.value = 20;

    this.delayNode = ctx.createDelay(2.0);
    this.delayNode.delayTime.value = 0.25;
    this.delayFeedback = ctx.createGain();
    this.delayFeedback.gain.value = 0.35;
    this.delayGain = ctx.createGain();
    this.delayGain.gain.value = 0;

    this.delayNode.connect(this.delayFeedback);
    this.delayFeedback.connect(this.delayNode);
    this.delayNode.connect(this.delayGain);
    this.delayGain.connect(this.masterGain);

    this.convolver = ctx.createConvolver();
    this.convolver.buffer = this._createImpulseResponse(1.8, 2.5);
    this.reverbGain = ctx.createGain();
    this.reverbGain.gain.value = 0;
    this.convolver.connect(this.reverbGain);
    this.reverbGain.connect(this.masterGain);

    this.waveshaper = ctx.createWaveShaper();
    this.waveshaper.curve = this._getBitcrushCurve(6);
    this.crushGain = ctx.createGain();
    this.crushGain.gain.value = 0;
    this.waveshaper.connect(this.crushGain);
    this.crushGain.connect(this.masterGain);

    this.xyFilter.connect(this.lowCutFilter);
    this.lowCutFilter.connect(this.masterGain);
    this.lowCutFilter.connect(this.delayNode);
    this.lowCutFilter.connect(this.convolver);
    this.lowCutFilter.connect(this.waveshaper);

    this.masterGain.connect(ctx.destination);
  }

  _createImpulseResponse(duration, decay) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * duration);
    const impulse = this.ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return impulse;
  }

  _getBitcrushCurve(bits) {
    const key = Math.max(2, Math.min(12, Math.round(bits)));
    if (this.crushCurves.has(key)) {
      return this.crushCurves.get(key);
    }
    const samples = 4096;
    const curve = new Float32Array(samples);
    const steps = Math.max(2, Math.pow(2, key));
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / samples - 1;
      curve[i] = Math.round(x * steps) / steps;
    }
    this.crushCurves.set(key, curve);
    return curve;
  }

  _initDefaultState() {
    const presetNames = ['KICK', 'SNARE', 'HI-HAT', 'BASS', 'SYNTH', 'FX'];
    const buffers = presetNames.map((_, idx) => this._synthesizePreset(idx));

    this.banks = BANK_NAMES.map((_, bankIdx) => {
      return Array.from({ length: NUM_PADS }, (__, padIdx) => {
        if (bankIdx === 0) {
          return createDefaultPad(padIdx, presetNames[padIdx], buffers[padIdx]);
        }
        return createDefaultPad(padIdx, `EMPTY ${padIdx + 1}`, null);
      });
    });

    this.sequences = BANK_NAMES.map(() => {
      return Array.from({ length: NUM_PADS }, () => {
        return Array.from({ length: NUM_STEPS }, () => createDefaultStep());
      });
    });

    const kickSeq = this.sequences[0][0];
    const snareSeq = this.sequences[0][1];
    const hatSeq = this.sequences[0][2];
    [0, 8, 16, 24].forEach((s) => { kickSeq[s].active = true; });
    [8, 24].forEach((s) => { snareSeq[s].active = true; });
    for (let s = 0; s < NUM_STEPS; s += 2) { hatSeq[s].active = true; }
  }

  _synthesizePreset(type) {
    const sr = this.ctx.sampleRate;
    const durations = [0.45, 0.35, 0.16, 0.55, 0.65, 0.9];
    const durSec = durations[type] || 0.5;
    const len = Math.floor(sr * durSec);
    const buf = this.ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      if (type === 0) {
        const env = Math.exp(-t * 12);
        const freq = 140 * Math.exp(-t * 28) + 45;
        data[i] = Math.sin(2 * Math.PI * freq * t) * env * 0.9;
      } else if (type === 1) {
        const noise = (Math.random() * 2 - 1) * Math.exp(-t * 20);
        const tone = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t * 26) * 0.4;
        data[i] = (noise * 0.7 + tone) * 0.8;
      } else if (type === 2) {
        const env = Math.exp(-t * 65);
        data[i] = (Math.random() * 2 - 1) * env * 0.45;
      } else if (type === 3) {
        const env = Math.exp(-t * 5.5);
        const saw = 2 * ((t * 65.41) % 1) - 1;
        data[i] = saw * env * 0.55;
      } else if (type === 4) {
        const env = Math.exp(-t * 5);
        const f1 = Math.sin(2 * Math.PI * 261.63 * t);
        const f2 = Math.sin(2 * Math.PI * 329.63 * t);
        const f3 = Math.sin(2 * Math.PI * 392.00 * t);
