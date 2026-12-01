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
    this.convolver.buffer = this._createImpulseResponse(1.8, 2.5, ctx);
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

  _createImpulseResponse(duration, decay, targetCtx = this.ctx) {
    const rate = targetCtx.sampleRate;
    const length = Math.floor(rate * duration);
    const impulse = targetCtx.createBuffer(2, length, rate);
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
        data[i] = ((f1 + f2 + f3) / 3) * env * 0.5;
      } else {
        const env = Math.exp(-t * 2.5);
        const sweepFreq = 220 + t * 1400;
        data[i] = Math.sin(2 * Math.PI * sweepFreq * t + Math.sin(t * 25) * 3) * env * 0.45;
      }
    }
    return buf;
  }

  getPad(padIndex = this.selectedPad, bankIndex = this.activeBank) {
    return this.banks[bankIndex][padIndex];
  }

  getStep(stepIndex, padIndex = this.selectedPad, bankIndex = this.activeBank) {
    return this.sequences[bankIndex][padIndex][stepIndex];
  }

  toggleGranMode(padIndex = this.selectedPad, bankIndex = this.activeBank) {
    const pad = this.getPad(padIndex, bankIndex);
    if (!pad) return 'freeze';
    pad.granMode = pad.granMode === 'freeze' ? 'scan' : 'freeze';
    return pad.granMode;
  }

  async loadAudioFile(file, padIndex = this.selectedPad, bankIndex = this.activeBank) {
    await this.unlock();
    const arrayBuffer = await file.arrayBuffer();
    const decoded = await this.ctx.decodeAudioData(arrayBuffer);
    const pad = this.getPad(padIndex, bankIndex);
    pad.buffer = decoded;
    pad.name = file.name.replace(/\.[^/.]+$/, '').toUpperCase().slice(0, 14);
    pad.start = 0;
    pad.end = 1;
    return pad;
  }

  isRecordingMic() {
    return Boolean(this.mediaRecorder && this.mediaRecorder.state === 'recording');
  }

  async toggleMicRecording(padIndex = this.selectedPad, bankIndex = this.activeBank) {
    await this.unlock();
    if (this.isRecordingMic()) {
      this.mediaRecorder.stop();
      return { recording: false, padIndex };
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.audioChunks = [];
    this.recordingPadIndex = padIndex;
    this.mediaRecorder = new MediaRecorder(stream);

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.audioChunks.push(e.data);
    };

    return new Promise((resolve) => {
      this.mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(this.audioChunks, { type: this.mediaRecorder.mimeType || 'audio/webm' });
        const ab = await blob.arrayBuffer();
        const decoded = await this.ctx.decodeAudioData(ab);
        const targetIdx = this.recordingPadIndex;
        const pad = this.getPad(targetIdx, bankIndex);
        pad.buffer = decoded;
        pad.name = `MIC ${targetIdx + 1}`;
        pad.start = 0;
        pad.end = 1;
        this.recordingPadIndex = null;
        resolve({ recording: false, pad });
      };

      this.mediaRecorder.start();
      resolve({ recording: true, padIndex });
    });
  }

  autoChopPad(padIndex = this.selectedPad, bankIndex = this.activeBank) {
    const bank = this.banks[bankIndex];
    const sourcePad = bank[padIndex];
    if (!sourcePad || !sourcePad.buffer) return false;

    const buf = sourcePad.buffer;
    const chData = buf.getChannelData(0);
    const totalLen = chData.length;
    const windowSize = Math.max(1, Math.floor(this.ctx.sampleRate * 0.015));
    const energies = [];

    for (let i = 0; i < totalLen; i += windowSize) {
      let sum = 0;
      const end = Math.min(totalLen, i + windowSize);
      for (let j = i; j < end; j++) {
        sum += Math.abs(chData[j]);
      }
      energies.push({ pos: i / totalLen, val: sum / (end - i) });
    }

    const maxEnergy = energies.reduce((m, e) => Math.max(m, e.val), 0) || 1;
    const threshold = maxEnergy * 0.25;
    const transients = [0];

    for (let i = 1; i < energies.length; i++) {
      if (energies[i].val > threshold && energies[i - 1].val <= threshold) {
        const normPos = energies[i].pos;
        if (normPos - transients[transients.length - 1] > 0.08) {
          transients.push(normPos);
        }
      }
    }

    while (transients.length < NUM_PADS) {
      const idx = transients.length;
      transients.push(Math.min(0.95, idx / NUM_PADS));
    }

    for (let p = 0; p < NUM_PADS; p++) {
      const targetPad = bank[p];
      const startPos = transients[p] || 0;
      const endPos = p < NUM_PADS - 1 ? Math.max(startPos + 0.05, transients[p + 1] || 1) : 1;
      targetPad.buffer = buf;
      targetPad.name = `${sourcePad.name.slice(0, 8)} #${p + 1}`;
      targetPad.start = Math.min(0.95, startPos);
      targetPad.end = Math.min(1, Math.max(targetPad.start + 0.04, endPos));
    }
    return true;
  }

  triggerPad(padIndex, velocity = 1, time = null, bankIndex = this.activeBank) {
    if (!this.ctx) return;
    const pad = this.getPad(padIndex, bankIndex);
    if (!pad || !pad.buffer) return;

    const when = time !== null ? time : this.ctx.currentTime;
    const key = `${bankIndex}-${padIndex}`;
    this.stopPad(padIndex, bankIndex);

    if (this.isRecording && this.recordingPadIndex === null) {
      const step = this.getStep(this.currentStep, padIndex, bankIndex);
      step.active = true;
    }

    const padGain = this.ctx.createGain();
    const volScale = (pad.volume / 100) * Math.max(0.15, Math.min(1, velocity));
    padGain.gain.setValueAtTime(volScale, when);

    const padFilter = this.ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    const fNorm = pad.filter / 100;
    const lofiScale = 0.25 + 0.75 * (pad.lofi / 100);
    padFilter.frequency.setValueAtTime(120 * Math.pow(160, fNorm) * lofiScale, when);

    // Vero bitcrusher per pad quando LO-FI RATE < 98%
    if (pad.lofi < 98) {
      const padCrusher = this.ctx.createWaveShaper();
      const bits = 2 + ((pad.lofi - 10) / 90) * 10; // 10% -> 2 bit, 100% -> 12 bit
      padCrusher.curve = this._getBitcrushCurve(bits);
      padGain.connect(padCrusher);
      padCrusher.connect(padFilter);
    } else {
      padGain.connect(padFilter);
    }

    padFilter.connect(this.xyFilter);

    const octaveShift = this.mfxState.octave ? -12 : 0;
    const baseRate = Math.pow(2, (pad.pitch + octaveShift) / 12);
    const activeRate = this.mfxState.tapestop ? Math.max(0.05, baseRate * 0.15) : baseRate;

    if (pad.granular) {
      this._startGranularVoice(key, pad, padGain, when, baseRate);
    } else {
      const src = this.ctx.createBufferSource();
      src.buffer = pad.buffer;
      src.playbackRate.setValueAtTime(activeRate, when);
      src.loop = pad.playMode === 'loop';

      const dur = pad.buffer.duration;
      const startSec = Math.max(0, Math.min(dur - 0.01, pad.start * dur));
      const endSec = Math.max(startSec + 0.01, pad.end * dur);
      const spanSec = endSec - startSec;

      if (src.loop) {
        src.loopStart = startSec;
        src.loopEnd = endSec;
        src.start(when, startSec);
      } else {
        src.start(when, startSec, spanSec);
      }

      src.connect(padGain);
      this.activeVoices.set(key, {
        src,
        baseRate,
        stop: () => {
          try { src.stop(); } catch (_) {}
          try { src.disconnect(); } catch (_) {}
        }
      });

      src.onended = () => {
        if (this.activeVoices.get(key)?.src === src) {
          this.activeVoices.delete(key);
        }
      };
    }

    if (this.onPadTriggerCallback) {
      this.onPadTriggerCallback(padIndex);
    }
  }

  releasePad(padIndex, bankIndex = this.activeBank) {
    const pad = this.getPad(padIndex, bankIndex);
    if (!pad) return;
    if (pad.playMode === 'gate' || pad.granular) {
      this.stopPad(padIndex, bankIndex);
    }
  }

  stopPad(padIndex, bankIndex = this.activeBank) {
    const key = `${bankIndex}-${padIndex}`;
    const voice = this.activeVoices.get(key);
    if (voice) {
      if (voice.grainTimer) clearInterval(voice.grainTimer);
      if (voice.scanTimer) clearInterval(voice.scanTimer);
      if (voice.stop) voice.stop();
      this.activeVoices.delete(key);
    }
  }

  _startGranularVoice(key, pad, destNode, when, baseRate) {
    const buf = pad.buffer;
    const dur = buf.duration;
    let currentPosNorm = Math.max(pad.start, Math.min(pad.end, pad.granPos / 100));

    const spawnGrain = () => {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const grainSec = Math.max(0.015, Math.min(0.25, pad.granSize / 1000));
      const spreadOffset = ((Math.random() * 2 - 1) * (pad.granSpread / 100)) * 0.25;
      const samplePosNorm = Math.max(
        pad.start,
        Math.min(Math.max(pad.start + 0.01, pad.end - 0.02), currentPosNorm + spreadOffset)
      );
      const offsetSec = samplePosNorm * dur;

      const grainSrc = this.ctx.createBufferSource();
      grainSrc.buffer = buf;
      const rateMult = this.mfxState.tapestop ? 0.15 : 1;
      grainSrc.playbackRate.setValueAtTime(baseRate * rateMult * (0.97 + Math.random() * 0.06), now);

      const env = this.ctx.createGain();
      const fade = Math.min(0.015, grainSec * 0.35);
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(0.65, now + fade);
      env.gain.setValueAtTime(0.65, Math.max(now + fade, now + grainSec - fade));
      env.gain.linearRampToValueAtTime(0.0001, now + grainSec);

      grainSrc.connect(env);
      env.connect(destNode);
      grainSrc.start(now, offsetSec, grainSec);
      grainSrc.stop(now + grainSec + 0.01);
    };

    const intervalMs = Math.max(25, Math.floor(1000 / Math.max(2, pad.granDensity)));
    spawnGrain();
    const grainTimer = setInterval(spawnGrain, intervalMs);

    let scanTimer = null;
    if (pad.granMode === 'scan') {
      scanTimer = setInterval(() => {
        currentPosNorm += 0.015;
        if (currentPosNorm > pad.end) {
          currentPosNorm = pad.start;
        }
        pad.granPos = Math.round(Math.min(1, Math.max(0, currentPosNorm)) * 100);
        if (this.onGranScanCallback) {
          this.onGranScanCallback(pad);
        }
      }, 40);
    }

    this.activeVoices.set(key, {
      src: null,
      baseRate,
      grainTimer,
      scanTimer,
      stop: () => {
        clearInterval(grainTimer);
        if (scanTimer) clearInterval(scanTimer);
      }
    });
  }

  startSequencer() {
    if (this.isPlaying) return;
    this.isPlaying = true;
    this.nextNoteTime = this.ctx.currentTime + 0.03;
    this.schedulerTimer = setInterval(() => this._scheduler(), this.lookaheadMs);
  }

  stopSequencer() {
    this.isPlaying = false;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.activeVoices.forEach((_, key) => {
      const [b, p] = key.split('-').map(Number);
      this.stopPad(p, b);
    });
  }

  _scheduler() {
    while (this.nextNoteTime < this.ctx.currentTime + this.scheduleAheadSec) {
      this._scheduleStep(this.currentStep, this.nextNoteTime);
      const stepDuration = (60 / this.bpm) / 4;
      this.nextNoteTime += stepDuration;
      this.currentStep = (this.currentStep + 1) % NUM_STEPS;
    }
  }

  _scheduleStep(stepIndex, time) {
    const stepDuration = (60 / this.bpm) / 4;
    const bankIdx = this.activeBank;

    for (let p = 0; p < NUM_PADS; p++) {
      const step = this.sequences[bankIdx][p][stepIndex];
      if (!step || !step.active) continue;

      const roll = Math.random() * 100;
      if (roll > step.prob) continue;

      const ratchets = this.mfxState.stutter ? Math.max(4, step.ratchet) : step.ratchet;
      const subDur = stepDuration / ratchets;

      for (let r = 0; r < ratchets; r++) {
        this.triggerPad(p, 1, time + r * subDur, bankIdx);
      }
    }

    if (this.onStepCallback) {
      const delayMs = Math.max(0, (time - this.ctx.currentTime) * 1000);
      setTimeout(() => this.onStepCallback(stepIndex), delayMs);
    }
  }

  setXY(xNorm, yNorm) {
    this.mfxState.xyX = Math.max(0, Math.min(1, xNorm));
    this.mfxState.xyY = Math.max(0, Math.min(1, yNorm));
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const freq = 180 * Math.pow(110, this.mfxState.xyX);
    this.xyFilter.frequency.setTargetAtTime(freq, now, 0.02);
    this.delayGain.gain.setTargetAtTime(this.mfxState.xyY * 0.75, now, 0.02);
    this.delayFeedback.gain.setTargetAtTime(0.25 + this.mfxState.xyY * 0.45, now, 0.02);
  }

  setEffect(fxName, enabled) {
    this.mfxState[fxName] = enabled;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;

    if (fxName === 'lowcut') {
      this.lowCutFilter.frequency.setTargetAtTime(enabled ? 420 : 20, now, 0.02);
    } else if (fxName === 'lofi') {
      this.crushGain.gain.setTargetAtTime(enabled ? 0.65 : 0, now, 0.02);
    } else if (fxName === 'reverb') {
      this.reverbGain.gain.setTargetAtTime(enabled ? 0.65 : 0, now, 0.03);
    } else if (fxName === 'tapestop') {
      // Rallenta il pitch di tutte le voci attive + sfuma gradualmente il volume
      this.activeVoices.forEach((voice) => {
        if (voice.src && voice.src.playbackRate) {
          const targetRate = enabled ? 0.05 : voice.baseRate;
          voice.src.playbackRate.setTargetAtTime(targetRate, now, enabled ? 0.12 : 0.04);
        }
      });
      this.masterGain.gain.setTargetAtTime(enabled ? 0.001 : 0.85, now, enabled ? 0.24 : 0.03);
    } else if (fxName === 'gater') {
      if (this.gaterTimer) {
        clearInterval(this.gaterTimer);
        this.gaterTimer = null;
      }
      if (enabled) {
        let gateOn = true;
        const ms = Math.max(40, Math.floor(((60 / this.bpm) / 4) * 500));
        this.gaterTimer = setInterval(() => {
          gateOn = !gateOn;
          this.masterGain.gain.setValueAtTime(gateOn ? 0.85 : 0.05, this.ctx.currentTime);
        }, ms);
      } else if (!this.mfxState.tapestop) {
        this.masterGain.gain.setValueAtTime(0.85, now);
      }
    } else if (fxName === 'vinyl') {
      if (this.vinylTimer) {
        clearInterval(this.vinylTimer);
        this.vinylTimer = null;
      }
      if (enabled) {
        this.vinylTimer = setInterval(() => {
          const flutter = 1 + (Math.random() - 0.5) * 0.015;
          this.delayNode.delayTime.setTargetAtTime(0.25 * flutter, this.ctx.currentTime, 0.04);
        }, 120);
      } else {
        this.delayNode.delayTime.setTargetAtTime(0.25, now, 0.04);
      }
    }
  }

  exportPatternWav(durationSec = 4) {
    if (!this.ctx) return null;
    const sr = 44100;
    const length = Math.floor(sr * durationSec);
    const offline = new OfflineAudioContext(1, length, sr);

    // Ricostruzione catena Master & MFX nel contesto offline
    const offMaster = offline.createGain();
    offMaster.gain.value = 0.85;
    offMaster.connect(offline.destination);

    const offXyFilter = offline.createBiquadFilter();
    offXyFilter.type = 'lowpass';
    offXyFilter.frequency.value = 180 * Math.pow(110, this.mfxState.xyX);
    offXyFilter.Q.value = 1.2;

    const offLowCut = offline.createBiquadFilter();
    offLowCut.type = 'highpass';
    offLowCut.frequency.value = this.mfxState.lowcut ? 420 : 20;

    offXyFilter.connect(offLowCut);
    offLowCut.connect(offMaster);

    // Delay dal Pad X/Y
    if (this.mfxState.xyY > 0.01) {
      const offDelay = offline.createDelay(2.0);
      offDelay.delayTime.value = 0.25;
      const offFb = offline.createGain();
      offFb.gain.value = 0.25 + this.mfxState.xyY * 0.45;
      const offDelayGain = offline.createGain();
      offDelayGain.gain.value = this.mfxState.xyY * 0.75;

      offLowCut.connect(offDelay);
      offDelay.connect(offFb);
      offFb.connect(offDelay);
      offDelay.connect(offDelayGain);
      offDelayGain.connect(offMaster);
    }

    // Reverb Wash
    if (this.mfxState.reverb) {
      const offConv = offline.createConvolver();
      offConv.buffer = this._createImpulseResponse(1.8, 2.5, offline);
      const offRevGain = offline.createGain();
      offRevGain.gain.value = 0.65;
      offLowCut.connect(offConv);
      offConv.connect(offRevGain);
      offRevGain.connect(offMaster);
    }

    // Lo-Fi Crush master
    if (this.mfxState.lofi) {
      const offCrush = offline.createWaveShaper();
      offCrush.curve = this._getBitcrushCurve(6);
      const offCrushGain = offline.createGain();
      offCrushGain.gain.value = 0.65;
      offLowCut.connect(offCrush);
      offCrush.connect(offCrushGain);
      offCrushGain.connect(offMaster);
    }

    const stepDuration = (60 / this.bpm) / 4;
    const totalSteps = Math.floor(durationSec / stepDuration);
    const bankIdx = this.activeBank;
    const octaveShift = this.mfxState.octave ? -12 : 0;

    for (let s = 0; s < totalSteps; s++) {
      const stepIdx = s % NUM_STEPS;
      const stepTime = s * stepDuration;

      for (let p = 0; p < NUM_PADS; p++) {
        const step = this.sequences[bankIdx][p][stepIdx];
        const pad = this.banks[bankIdx][p];
        if (!step.active || !pad.buffer) continue;
        if (Math.random() * 100 > step.prob) continue;

        const ratchets = this.mfxState.stutter ? Math.max(4, step.ratchet || 1) : (step.ratchet || 1);
        const subDur = stepDuration / ratchets;

        for (let r = 0; r < ratchets; r++) {
          const src = offline.createBufferSource();
          const offBuf = offline.createBuffer(1, pad.buffer.length, pad.buffer.sampleRate);
          offBuf.copyToChannel(pad.buffer.getChannelData(0), 0);
          src.buffer = offBuf;
          src.playbackRate.value = Math.pow(2, (pad.pitch + octaveShift) / 12);

          const padGain = offline.createGain();
          padGain.gain.value = pad.volume / 100;

          const padFilter = offline.createBiquadFilter();
          padFilter.type = 'lowpass';
          const fNorm = pad.filter / 100;
          const lofiScale = 0.25 + 0.75 * (pad.lofi / 100);
          padFilter.frequency.value = 120 * Math.pow(160, fNorm) * lofiScale;

          src.connect(padGain);
          if (pad.lofi < 98) {
            const padCrusher = offline.createWaveShaper();
            const bits = 2 + ((pad.lofi - 10) / 90) * 10;
            padCrusher.curve = this._getBitcrushCurve(bits);
            padGain.connect(padCrusher);
            padCrusher.connect(padFilter);
          } else {
            padGain.connect(padFilter);
          }
          padFilter.connect(offXyFilter);

          const startSec = pad.start * pad.buffer.duration;
          const durSec = Math.max(0.02, (pad.end - pad.start) * pad.buffer.duration);
          src.start(stepTime + r * subDur, startSec, durSec);
        }
      }
    }

    return offline.startRendering().then((renderedBuffer) => {
      return this._encodeWav(renderedBuffer);
    });
  }

  _encodeWav(audioBuffer) {
    const samples = audioBuffer.getChannelData(0);
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);

    const writeString = (offset, str) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, audioBuffer.sampleRate, true);
    view.setUint32(28, audioBuffer.sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(36, 'data');
    view.setUint32(40, samples.length * 2, true);

    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }

    return new Blob([buffer], { type: 'audio/wav' });
  }

  exportSerializableState() {
    const serializedBanks = this.banks.map((bank) =>
      bank.map((pad) => {
        let pcm16 = null;
        let sampleRate = 44100;
        if (pad.buffer) {
          const floatData = pad.buffer.getChannelData(0);
          pcm16 = new Int16Array(floatData.length);
          for (let i = 0; i < floatData.length; i++) {
            const s = Math.max(-1, Math.min(1, floatData[i]));
            pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
          }
          sampleRate = pad.buffer.sampleRate;
        }
        return {
          ...pad,
          buffer: undefined,
          pcm: undefined,
          pcm16,
          sampleRate
        };
      })
    );

    return {
      bpm: this.bpm,
      activeBank: this.activeBank,
      selectedPad: this.selectedPad,
      banks: serializedBanks,
      sequences: this.sequences
    };
  }

  importSerializableState(saved) {
    if (!saved || !Array.isArray(saved.banks)) return;
    this.bpm = saved.bpm || 120;
    this.activeBank = saved.activeBank || 0;
    this.selectedPad = saved.selectedPad || 0;
    this.sequences = saved.sequences || this.sequences;

    this.banks = saved.banks.map((bank) =>
      bank.map((pData, pIdx) => {
        let audioBuffer = null;
        const sr = pData.sampleRate || this.ctx.sampleRate;

        if (pData.pcm16 && pData.pcm16.length > 0) {
          const int16 = pData.pcm16 instanceof Int16Array ? pData.pcm16 : new Int16Array(pData.pcm16);
          const floatData = new Float32Array(int16.length);
          for (let i = 0; i < int16.length; i++) {
            floatData[i] = int16[i] / (int16[i] < 0 ? 0x8000 : 0x7FFF);
          }
          audioBuffer = this.ctx.createBuffer(1, floatData.length, sr);
          audioBuffer.copyToChannel(floatData, 0);
        } else if (Array.isArray(pData.pcm) && pData.pcm.length > 0) {
          audioBuffer = this.ctx.createBuffer(1, pData.pcm.length, sr);
          audioBuffer.copyToChannel(new Float32Array(pData.pcm), 0);
        }

        const cleanPad = createDefaultPad(pIdx, pData.name, audioBuffer);
        return {
          ...cleanPad,
          ...pData,
          buffer: audioBuffer,
          pcm: undefined,
          pcm16: undefined
        };
      })
    );
  }
}

export const audio = new AudioEngine();
