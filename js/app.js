import { audio, BANK_NAMES, NUM_PADS, NUM_STEPS } from './audio-engine.js';
import { storage } from './storage.js';

const ui = {
  currentTab: 'pads',
  seqPage: 0, // 0 = step 1..16, 1 = step 17..32
  seqMultiTrack: false,
  selectedSeqStep: 0,
  xyHoldMode: false, // false = SPRING, true = HOLD
  draggingHandle: null, // 'start' | 'end' | 'gran' | null
  waveformPointerId: null,
  pendingLoadPadIndex: null,
  activeEffects: new Set()
};

const padFlashTimers = new Map();
let persistTimer = null;

const els = {
  overlay: document.getElementById('audio-unlock-overlay'),
  btnPowerOn: document.getElementById('btn-power-on'),
  btnPlay: document.getElementById('btn-play'),
  btnRec: document.getElementById('btn-rec'),
  btnBpmDown: document.getElementById('btn-bpm-down'),
  btnBpmUp: document.getElementById('btn-bpm-up'),
  bpmDisplay: document.getElementById('bpm-display'),
  activeBankBadge: document.getElementById('active-bank-badge'),

  bankSelector: document.getElementById('bank-selector'),
  padsGrid: document.getElementById('pads-grid'),

  editPadTitle: document.getElementById('edit-pad-title'),
  btnToggleGranular: document.getElementById('btn-toggle-granular'),
  btnGranMode: document.getElementById('btn-gran-mode'),
  btnAutoChop: document.getElementById('btn-auto-chop'),
  waveformCanvas: document.getElementById('waveform-canvas'),
  standardControls: document.getElementById('standard-controls'),
  granularControls: document.getElementById('granular-controls'),

  ctrlPitch: document.getElementById('ctrl-pitch'),
  valPitch: document.getElementById('val-pitch'),
  ctrlLofi: document.getElementById('ctrl-lofi'),
  valLofi: document.getElementById('val-lofi'),
  ctrlFilter: document.getElementById('ctrl-filter'),
  valFilter: document.getElementById('val-filter'),
  ctrlVol: document.getElementById('ctrl-vol'),
  valVol: document.getElementById('val-vol'),

  ctrlGPos: document.getElementById('ctrl-g-pos'),
  valGPos: document.getElementById('val-g-pos'),
  ctrlGSize: document.getElementById('ctrl-g-size'),
  valGSize: document.getElementById('val-g-size'),
  ctrlGDens: document.getElementById('ctrl-g-dens'),
  valGDens: document.getElementById('val-g-dens'),
  ctrlGSpread: document.getElementById('ctrl-g-spread'),
  valGSpread: document.getElementById('val-g-spread'),

  seqPadLabel: document.getElementById('seq-pad-label'),
  btnSeqClear: document.getElementById('btn-seq-clear'),
  seqGrid: document.getElementById('seq-grid'),
  ctrlProb: document.getElementById('ctrl-prob'),
  valProb: document.getElementById('val-prob'),
  ctrlRatchet: document.getElementById('ctrl-ratchet'),
  valRatchet: document.getElementById('val-ratchet'),

  xyPad: document.getElementById('mfx-xy-pad'),
  xyCursor: document.getElementById('mfx-cursor'),
  btnXyMode: document.getElementById('btn-xy-mode'),
  btnExportWav: document.getElementById('btn-export-wav'),

  fileLoader: document.getElementById('file-loader')
};

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('SW non registrato:', err);
    });
  }
}

async function flushPersist() {
  if (!audio.ctx) return;
  const data = audio.exportSerializableState();
  await storage.saveState(data);
}

function persist(immediate = false) {
  if (!audio.ctx) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (immediate) {
    flushPersist();
    return;
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersist();
  }, 400);
}

function clearSeqPlayhead() {
  const cells = els.seqGrid.children;
  for (let i = 0; i < cells.length; i++) {
    cells[i].classList.remove('step-playhead');
  }
}

function switchTab(tabName) {
  ui.currentTab = tabName;
  ['pads', 'edit', 'seq', 'mfx', 'manual'].forEach((t) => {
    const sec = document.getElementById(`view-${t}`);
    if (sec) {
      sec.classList.toggle('hidden', t !== tabName);
    }
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('text-[#FF5500]', active);
    btn.classList.toggle('text-gray-400', !active);
  });

  if (tabName === 'edit') {
    syncEditView();
    drawWaveform();
  } else if (tabName === 'seq') {
    if (ui.seqMultiTrack) renderMultiTrackPreview();
    else renderSeqView();
  }
}

function updatePadSelectionStyles() {
  const cards = els.padsGrid.querySelectorAll('[data-pad-index]');
  cards.forEach((card) => {
    const idx = Number(card.dataset.padIndex);
    card.classList.toggle('selected', idx === audio.selectedPad);
  });
}

function renderBanks() {
  els.bankSelector.innerHTML = '';
  BANK_NAMES.forEach((letter, idx) => {
    const btn = document.createElement('button');
    const isActive = idx === audio.activeBank;
    btn.type = 'button';
    btn.textContent = letter;
    btn.className = `px-3.5 py-2 rounded-xl font-mono text-xs font-bold shrink-0 transition ${
      isActive
        ? 'bg-[#FF5500] text-white shadow shadow-[#FF5500]/30'
        : 'bg-[#181A20] text-gray-400 border border-[#282C38]'
    }`;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      audio.activeBank = idx;
      els.activeBankBadge.textContent = `BANK ${letter}`;
      renderBanks();
      renderPads();
      if (ui.currentTab === 'seq') {
        if (ui.seqMultiTrack) renderMultiTrackPreview();
        else renderSeqView();
      }
      if (ui.currentTab === 'edit') {
        syncEditView();
        drawWaveform();
      }
      persist();
    });
    els.bankSelector.appendChild(btn);
  });
}

function renderPads() {
  els.padsGrid.innerHTML = '';
  const pads = audio.banks[audio.activeBank] || [];

  pads.forEach((pad, idx) => {
    const card = document.createElement('div');
    card.dataset.padIndex = idx;
    const isSelected = idx === audio.selectedPad;
    const isRecordingThis = audio.isRecordingMic() && audio.recordingPadIndex === idx;

    card.className = `sampler-pad rounded-2xl p-3 flex flex-col justify-between relative cursor-pointer ${
      pad.granular ? 'granular-mode' : ''
    } ${isSelected ? 'selected' : ''}`;

    const modeBadgeColor = pad.granular
      ? 'bg-[#00E5FF]/20 text-[#00E5FF] border-[#00E5FF]/40'
      : 'bg-[#FF5500]/15 text-[#FF5500] border-[#FF5500]/30';

    const modeLabel = pad.granular ? 'GRAN' : pad.playMode.toUpperCase();

    card.innerHTML = `
      <div class="flex items-center justify-between gap-1">
        <span class="font-mono text-xs font-bold text-gray-400">0${idx + 1}</span>
        <div class="flex items-center gap-1">
          <button type="button" data-stop-pad="${idx}" aria-label="Ferma pad ${idx + 1}" class="px-1.5 py-0.5 rounded-md bg-[#222632] border border-[#34394A] text-gray-300 active:bg-red-600 active:text-white text-[10px] font-bold">
            ■
          </button>
          <button type="button" data-cycle-mode="${idx}" class="px-2 py-0.5 rounded-md border text-[10px] font-bold ${modeBadgeColor}">
            ${modeLabel}
          </button>
        </div>
      </div>

      <div class="my-1">
        <div class="flex items-center justify-between gap-1">
          <div class="text-sm font-bold text-white truncate">${pad.buffer ? pad.name : 'VUOTO'}</div>
          <button type="button" data-rename-pad="${idx}" aria-label="Rinomina pad ${idx + 1}" class="shrink-0 px-1.5 py-0.5 rounded bg-[#222632]/80 border border-[#34394A] text-gray-300 text-[10px] leading-none">
            ✎
          </button>
        </div>
        <div class="text-[10px] font-mono text-gray-400">${pad.buffer ? `${pad.buffer.duration.toFixed(2)}s` : 'Tocca MIC o LOAD'}</div>
      </div>

      <div class="flex items-center gap-1.5" data-actions="true">
        <button type="button" data-mic="${idx}" class="flex-1 py-1.5 rounded-lg font-bold text-[10px] tracking-wider border transition ${
          isRecordingThis
            ? 'bg-red-600 border-red-400 text-white animate-pulse'
            : 'bg-[#222632] border-[#34394A] text-gray-200'
        }">
          ${isRecordingThis ? 'STOP MIC' : 'MIC'}
        </button>
        <button type="button" data-load="${idx}" class="flex-1 py-1.5 rounded-lg bg-[#222632] border border-[#34394A] text-gray-200 font-bold text-[10px] tracking-wider">
          LOAD
        </button>
      </div>
    `;

    let activePointerId = null;

    card.addEventListener('pointerdown', async (e) => {
      const stopBtn = e.target.closest('[data-stop-pad]');
      const renameBtn = e.target.closest('[data-rename-pad]');
      const cycleBtn = e.target.closest('[data-cycle-mode]');
      const micBtn = e.target.closest('[data-mic]');
      const loadBtn = e.target.closest('[data-load]');

      if (stopBtn) {
        e.stopPropagation();
        e.preventDefault();
        audio.stopPad(idx);
        card.classList.remove('active', 'pad-triggered');
        return;
      }

      if (renameBtn) {
        e.stopPropagation();
        e.preventDefault();
        const currentName = pad.name || `PAD ${idx + 1}`;
        const nextName = window.prompt(`Rinomina Pad 0${idx + 1}:`, currentName);
        if (nextName !== null) {
          const cleaned = nextName.trim().toUpperCase().slice(0, 14);
          if (cleaned) {
            pad.name = cleaned;
            renderPads();
            if (ui.currentTab === 'edit' && audio.selectedPad === idx) {
              syncEditView();
            }
            if (ui.currentTab === 'seq') {
              if (ui.seqMultiTrack) renderMultiTrackPreview();
              else renderSeqView();
            }
            persist(true);
          }
        }
        return;
      }

      if (cycleBtn) {
        e.stopPropagation();
        e.preventDefault();
        const modes = ['oneshot', 'gate', 'loop'];
        const nextIdx = (modes.indexOf(pad.playMode) + 1) % modes.length;
        pad.playMode = modes[nextIdx];
        renderPads();
        persist();
        return;
      }

      if (micBtn) {
        e.stopPropagation();
        e.preventDefault();
        const res = await audio.toggleMicRecording(idx);
        renderPads();
        if (!res.recording && res.pad) {
          if (ui.currentTab === 'edit' && audio.selectedPad === idx) {
            syncEditView();
            drawWaveform();
          }
          persist(true);
        }
        return;
      }

      if (loadBtn) {
        e.stopPropagation();
        e.preventDefault();
        ui.pendingLoadPadIndex = idx;
        els.fileLoader.value = '';
        els.fileLoader.click();
        return;
      }

      e.preventDefault();
      activePointerId = e.pointerId;
      try { card.setPointerCapture(e.pointerId); } catch (_) {}

      audio.selectedPad = idx;
      card.classList.add('active');
      audio.triggerPad(idx, 1);
      updatePadSelectionStyles();
      if (ui.currentTab === 'seq' && !ui.seqMultiTrack) {
        renderSeqView();
      }
    });

    const releaseHandler = (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      activePointerId = null;
      try { card.releasePointerCapture(e.pointerId); } catch (_) {}
      card.classList.remove('active');
      audio.releasePad(idx);
    };

    card.addEventListener('pointerup', releaseHandler);
    card.addEventListener('pointercancel', releaseHandler);

    els.padsGrid.appendChild(card);
  });
}

function syncEditView() {
  const pad = audio.getPad(audio.selectedPad);
  els.editPadTitle.textContent = `PAD ${audio.selectedPad + 1} — ${pad.name}`;

  els.btnToggleGranular.textContent = `GRANULAR: ${pad.granular ? 'ON' : 'OFF'}`;
  if (els.btnGranMode) {
    const modeLabel = (pad.granMode || 'freeze').toUpperCase();
    els.btnGranMode.textContent = `MODE: ${modeLabel}`;
  }
  els.standardControls.classList.toggle('hidden', pad.granular);
  els.standardControls.classList.toggle('grid', !pad.granular);
  els.granularControls.classList.toggle('hidden', !pad.granular);
  els.granularControls.classList.toggle('grid', pad.granular);

  els.ctrlPitch.value = pad.pitch;
  els.valPitch.textContent = `${pad.pitch > 0 ? '+' : ''}${pad.pitch} st`;

  els.ctrlLofi.value = pad.lofi;
  els.valLofi.textContent = `${pad.lofi}%`;

  els.ctrlFilter.value = pad.filter;
  els.valFilter.textContent = pad.filter >= 98 ? 'OPEN' : `${pad.filter}%`;

  els.ctrlVol.value = pad.volume;
  els.valVol.textContent = `${pad.volume}%`;

  els.ctrlGPos.value = pad.granPos;
  els.valGPos.textContent = `${pad.granPos}%`;

  els.ctrlGSize.value = pad.granSize;
  els.valGSize.textContent = `${pad.granSize}ms`;

  els.ctrlGDens.value = pad.granDensity;
  els.valGDens.textContent = `${pad.granDensity} Hz`;

  els.ctrlGSpread.value = pad.granSpread;
  els.valGSpread.textContent = `${pad.granSpread}%`;
}

function drawWaveform() {
  const canvas = els.waveformCanvas;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const pad = audio.getPad(audio.selectedPad);
  if (!pad || !pad.buffer) {
    ctx.fillStyle = '#6B7280';
    ctx.font = '12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('NESSUN CAMPIONE CARICATO', w / 2, h / 2);
    return;
  }

  const data = pad.buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / w));

  const xStart = pad.start * w;
  const xEnd = pad.end * w;
  ctx.fillStyle = pad.granular ? 'rgba(0, 229, 255, 0.08)' : 'rgba(255, 85, 0, 0.08)';
  ctx.fillRect(xStart, 0, Math.max(2, xEnd - xStart), h);

  ctx.beginPath();
  ctx.strokeStyle = pad.granular ? '#00E5FF' : '#FF5500';
  ctx.lineWidth = 1.5;
  for (let x = 0; x < w; x++) {
    const idx = Math.min(data.length - 1, x * step);
    const val = data[idx];
    const y = (0.5 - val * 0.45) * h;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  ctx.strokeStyle = '#22C55E';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(xStart, 0);
  ctx.lineTo(xStart, h);
  ctx.stroke();

  ctx.strokeStyle = '#EF4444';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(xEnd, 0);
  ctx.lineTo(xEnd, h);
  ctx.stroke();

  if (pad.granular) {
    const xPos = (pad.granPos / 100) * w;
    ctx.fillStyle = '#00E5FF';
    ctx.beginPath();
    ctx.arc(xPos, h / 2, 6, 0, Math.PI * 2);
    ctx.fill();
  }
}

function setupWaveformTouch() {
  const canvas = els.waveformCanvas;

  canvas.addEventListener('pointerdown', (e) => {
    const pad = audio.getPad(audio.selectedPad);
    if (!pad || !pad.buffer) return;
    e.preventDefault();

    ui.waveformPointerId = e.pointerId;
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}

    const rect = canvas.getBoundingClientRect();
    const normX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));

    if (pad.granular) {
      ui.draggingHandle = 'gran';
      pad.granPos = Math.round(normX * 100);
      syncEditView();
      drawWaveform();
      return;
    }

    const distStart = Math.abs(normX - pad.start);
    const distEnd = Math.abs(normX - pad.end);
    ui.draggingHandle = distStart <= distEnd ? 'start' : 'end';
    updateHandle(normX);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!ui.draggingHandle || e.pointerId !== ui.waveformPointerId) return;
    const rect = canvas.getBoundingClientRect();
    const normX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));

    if (ui.draggingHandle === 'gran') {
      const pad = audio.getPad(audio.selectedPad);
      if (!pad) return;
      pad.granPos = Math.round(normX * 100);
      els.ctrlGPos.value = pad.granPos;
      els.valGPos.textContent = `${pad.granPos}%`;
      drawWaveform();
      return;
    }

    updateHandle(normX);
  });

  const endDrag = (e) => {
    if (!ui.draggingHandle || e.pointerId !== ui.waveformPointerId) return;
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
    ui.draggingHandle = null;
    ui.waveformPointerId = null;
    persist();
  };

  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
}

function updateHandle(normX) {
  const pad = audio.getPad(audio.selectedPad);
  if (!pad) return;
  if (ui.draggingHandle === 'start') {
    pad.start = Math.max(0, Math.min(pad.end - 0.02, normX));
  } else if (ui.draggingHandle === 'end') {
    pad.end = Math.min(1, Math.max(pad.start + 0.02, normX));
  }
  drawWaveform();
}

function syncStepControls() {
  const stepObj = audio.getStep(ui.selectedSeqStep, audio.selectedPad);
  if (!stepObj) return;
  els.ctrlProb.value = stepObj.prob;
  els.valProb.textContent = `${stepObj.prob}%`;
  if (els.ctrlRatchet && els.valRatchet) {
    const r = stepObj.ratchet || 1;
    els.ctrlRatchet.value = r;
    els.valRatchet.textContent = `${r}x`;
  }
}

function renderSeqView() {
  const pad = audio.getPad(audio.selectedPad);
  els.seqPadLabel.textContent = `PAD ${audio.selectedPad + 1} (${pad.name})`;
  els.seqGrid.innerHTML = '';

  const pageOffset = ui.seqPage * 16;

  for (let i = 0; i < 16; i++) {
    const stepIdx = pageOffset + i;
    const stepObj = audio.getStep(stepIdx, audio.selectedPad);
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.dataset.stepIndex = stepIdx;

    const isStepSelected = ui.selectedSeqStep === stepIdx;
    cell.className = `rounded-xl border flex flex-col items-center justify-center font-mono text-xs font-bold transition ${
      stepObj.active
        ? 'bg-[#FF5500] border-[#FF884D] text-white'
        : 'bg-[#181A20] border-[#2A2E39] text-gray-400'
    } ${isStepSelected ? 'ring-2 ring-white' : ''}`;

    const badges = [];
    if (stepObj.prob < 100) badges.push(`${stepObj.prob}%`);
    if ((stepObj.ratchet || 1) > 1) badges.push(`x${stepObj.ratchet}`);

    cell.innerHTML = `
      <span>${stepIdx + 1}</span>
      <span class="text-[9px] opacity-85">${badges.join(' · ')}</span>
    `;

    cell.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      ui.selectedSeqStep = stepIdx;
      stepObj.active = !stepObj.active;
      syncStepControls();
      renderSeqView();
      persist();
    });

    els.seqGrid.appendChild(cell);
  }

  syncStepControls();
}

function setupSeqHeaderControls() {
  const headerBar = els.btnSeqClear.parentElement;
  if (!headerBar.querySelector('#btn-seq-page')) {
    const pageBtn = document.createElement('button');
    pageBtn.type = 'button';
    pageBtn.id = 'btn-seq-page';
    pageBtn.className = 'px-2.5 py-1.5 rounded-lg bg-[#22252F] border border-gray-600 text-gray-200 text-xs font-mono font-bold';
    pageBtn.textContent = '1-16';
    pageBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      ui.seqPage = ui.seqPage === 0 ? 1 : 0;
      pageBtn.textContent = ui.seqPage === 0 ? '1-16' : '17-32';
      if (ui.seqMultiTrack) renderMultiTrackPreview();
      else renderSeqView();
    });

    const multiBtn = document.createElement('button');
    multiBtn.type = 'button';
    multiBtn.id = 'btn-seq-multi';
    multiBtn.className = 'px-2.5 py-1.5 rounded-lg bg-[#22252F] border border-gray-600 text-gray-200 text-xs font-bold';
    multiBtn.textContent = '1-TRK';
    multiBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      ui.seqMultiTrack = !ui.seqMultiTrack;
      multiBtn.textContent = ui.seqMultiTrack ? 'ALL-6' : '1-TRK';
      if (ui.seqMultiTrack) {
        renderMultiTrackPreview();
      } else {
        renderSeqView();
      }
    });

    headerBar.prepend(multiBtn);
    headerBar.prepend(pageBtn);
  }
}

function renderMultiTrackPreview() {
  const pad = audio.getPad(audio.selectedPad);
  els.seqPadLabel.textContent = `ALL-6 (${BANK_NAMES[audio.activeBank]} · SEL ${pad.name})`;
  els.seqGrid.innerHTML = '';
  const pageOffset = ui.seqPage * 16;

  for (let i = 0; i < 16; i++) {
    const stepIdx = pageOffset + i;
    const activePads = [];
    for (let p = 0; p < NUM_PADS; p++) {
      if (audio.sequences[audio.activeBank][p][stepIdx].active) {
        activePads.push(p + 1);
      }
    }

    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = `rounded-xl border p-1 flex flex-col items-center justify-center font-mono ${
      activePads.length > 0
        ? 'bg-[#261710] border-[#FF5500] text-[#FF5500]'
        : 'bg-[#181A20] border-[#2A2E39] text-gray-500'
    }`;
    cell.innerHTML = `
      <span class="text-xs font-bold">${stepIdx + 1}</span>
      <span class="text-[9px] text-white truncate max-w-full">${activePads.length ? activePads.join(',') : '·'}</span>
    `;

    cell.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      ui.selectedSeqStep = stepIdx;
      const targetStep = audio.getStep(stepIdx, audio.selectedPad);
      targetStep.active = !targetStep.active;
      syncStepControls();
      renderMultiTrackPreview();
      persist();
    });

    els.seqGrid.appendChild(cell);
  }
}

function bindEvents() {
  els.btnPowerOn.addEventListener('click', async () => {
    await audio.unlock();
    await storage.init();
    const saved = await storage.loadState();
    if (saved) {
      audio.importSerializableState(saved);
    }

    els.bpmDisplay.textContent = audio.bpm;
    els.activeBankBadge.textContent = `BANK ${BANK_NAMES[audio.activeBank]}`;
    els.overlay.classList.add('hidden');

    renderBanks();
    renderPads();
    setupSeqHeaderControls();
    syncEditView();
  });

  els.btnPlay.addEventListener('pointerdown', async (e) => {
    e.preventDefault();
    await audio.unlock();
    if (audio.isPlaying) {
      audio.stopSequencer();
      clearSeqPlayhead();
      els.btnPlay.textContent = '▶';
      els.btnPlay.classList.remove('bg-[#FF5500]');
    } else {
      audio.startSequencer();
      els.btnPlay.textContent = '■';
      els.btnPlay.classList.add('bg-[#FF5500]');
    }
  });

  els.btnRec.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.isRecording = !audio.isRecording;
    els.btnRec.classList.toggle('bg-red-600', audio.isRecording);
    els.btnRec.classList.toggle('text-white', audio.isRecording);
    els.btnRec.classList.toggle('text-red-500', !audio.isRecording);
  });

  els.btnBpmDown.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.bpm = Math.max(50, audio.bpm - 1);
    els.bpmDisplay.textContent = audio.bpm;
    persist();
  });

  els.btnBpmUp.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.bpm = Math.min(220, audio.bpm + 1);
    els.bpmDisplay.textContent = audio.bpm;
    persist();
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      switchTab(btn.dataset.tab);
    });
  });

  els.fileLoader.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || ui.pendingLoadPadIndex === null) return;
    await audio.loadAudioFile(file, ui.pendingLoadPadIndex);
    ui.pendingLoadPadIndex = null;
    renderPads();
    if (ui.currentTab === 'edit') {
      syncEditView();
      drawWaveform();
    }
    persist(true);
  });

  els.btnToggleGranular.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const pad = audio.getPad(audio.selectedPad);
    pad.granular = !pad.granular;
    syncEditView();
    renderPads();
    drawWaveform();
    persist();
  });

  if (els.btnGranMode) {
    els.btnGranMode.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const mode = audio.toggleGranMode(audio.selectedPad);
      els.btnGranMode.textContent = `MODE: ${mode.toUpperCase()}`;
      persist();
    });
  }

  els.btnAutoChop.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const ok = audio.autoChopPad(audio.selectedPad);
    if (ok) {
      renderPads();
      drawWaveform();
      persist(true);
    }
  });

  els.ctrlPitch.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.pitch = Number(els.ctrlPitch.value);
    els.valPitch.textContent = `${pad.pitch > 0 ? '+' : ''}${pad.pitch} st`;
    persist();
  });

  els.ctrlLofi.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.lofi = Number(els.ctrlLofi.value);
    els.valLofi.textContent = `${pad.lofi}%`;
    persist();
  });

  els.ctrlFilter.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.filter = Number(els.ctrlFilter.value);
    els.valFilter.textContent = pad.filter >= 98 ? 'OPEN' : `${pad.filter}%`;
    persist();
  });

  els.ctrlVol.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.volume = Number(els.ctrlVol.value);
    els.valVol.textContent = `${pad.volume}%`;
    persist();
  });

  els.ctrlGPos.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.granPos = Number(els.ctrlGPos.value);
    els.valGPos.textContent = `${pad.granPos}%`;
    drawWaveform();
    persist();
  });

  els.ctrlGSize.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.granSize = Number(els.ctrlGSize.value);
    els.valGSize.textContent = `${pad.granSize}ms`;
    persist();
  });

  els.ctrlGDens.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.granDensity = Number(els.ctrlGDens.value);
    els.valGDens.textContent = `${pad.granDensity} Hz`;
    persist();
  });

  els.ctrlGSpread.addEventListener('input', () => {
    const pad = audio.getPad(audio.selectedPad);
    pad.granSpread = Number(els.ctrlGSpread.value);
    els.valGSpread.textContent = `${pad.granSpread}%`;
    persist();
  });

  els.ctrlProb.addEventListener('input', () => {
    const stepObj = audio.getStep(ui.selectedSeqStep, audio.selectedPad);
    stepObj.prob = Number(els.ctrlProb.value);
    els.valProb.textContent = `${stepObj.prob}%`;
    renderSeqView();
    persist();
  });

  if (els.ctrlRatchet) {
    els.ctrlRatchet.addEventListener('input', () => {
      const stepObj = audio.getStep(ui.selectedSeqStep, audio.selectedPad);
      stepObj.ratchet = Number(els.ctrlRatchet.value);
      els.valRatchet.textContent = `${stepObj.ratchet}x`;
      renderSeqView();
      persist();
    });
  }

  els.btnSeqClear.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.sequences[audio.activeBank][audio.selectedPad].forEach((s) => {
      s.active = false;
      s.prob = 100;
      s.ratchet = 1;
    });
    if (ui.seqMultiTrack) renderMultiTrackPreview();
    else renderSeqView();
    persist();
  });

  els.btnXyMode.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    ui.xyHoldMode = !ui.xyHoldMode;
    els.btnXyMode.textContent = ui.xyHoldMode ? 'HOLD' : 'SPRING';
  });

  const updateXYFromEvent = (e) => {
    const rect = els.xyPad.getBoundingClientRect();
    const xNorm = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const yNorm = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    audio.setXY(xNorm, yNorm);

    els.xyCursor.classList.remove('hidden');
    els.xyCursor.style.left = `${xNorm * 100}%`;
    els.xyCursor.style.top = `${(1 - yNorm) * 100}%`;
  };

  let xyPointerId = null;
  els.xyPad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    xyPointerId = e.pointerId;
    try { els.xyPad.setPointerCapture(e.pointerId); } catch (_) {}
    updateXYFromEvent(e);
  });

  els.xyPad.addEventListener('pointermove', (e) => {
    if (xyPointerId === null || e.pointerId !== xyPointerId) return;
    updateXYFromEvent(e);
  });

  const endXY = (e) => {
    if (xyPointerId === null || e.pointerId !== xyPointerId) return;
    try { els.xyPad.releasePointerCapture(e.pointerId); } catch (_) {}
    xyPointerId = null;
    if (!ui.xyHoldMode) {
      audio.setXY(1, 0);
      els.xyCursor.classList.add('hidden');
    }
  };

  els.xyPad.addEventListener('pointerup', endXY);
  els.xyPad.addEventListener('pointercancel', endXY);

  document.querySelectorAll('.mfx-btn').forEach((btn) => {
    const fx = btn.dataset.fx;
    let fxPointerId = null;

    const pressFx = (e) => {
      e.preventDefault();
      fxPointerId = e.pointerId;
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
      btn.classList.add('bg-[#FF5500]', 'text-white');
      audio.setEffect(fx, true);
    };

    const releaseFx = (e) => {
      if (fxPointerId === null || e.pointerId !== fxPointerId) return;
      try { btn.releasePointerCapture(e.pointerId); } catch (_) {}
      fxPointerId = null;
      btn.classList.remove('bg-[#FF5500]', 'text-white');
      audio.setEffect(fx, false);
    };

    btn.addEventListener('pointerdown', pressFx);
    btn.addEventListener('pointerup', releaseFx);
    btn.addEventListener('pointercancel', releaseFx);
  });

  els.btnExportWav.addEventListener('pointerdown', async (e) => {
    e.preventDefault();
    const blob = await audio.exportPatternWav(4);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `p6-bank-${BANK_NAMES[audio.activeBank].toLowerCase()}-${audio.bpm}bpm.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });

  audio.onStepCallback = (stepIdx) => {
    if (ui.currentTab !== 'seq') return;
    const pageOffset = ui.seqPage * 16;
    const localIdx = stepIdx - pageOffset;
    const cells = els.seqGrid.children;
    for (let i = 0; i < cells.length; i++) {
      cells[i].classList.toggle('step-playhead', i === localIdx);
    }
  };

  audio.onPadTriggerCallback = (padIndex) => {
    if (ui.currentTab !== 'pads') return;
    const card = els.padsGrid.querySelector(`[data-pad-index="${padIndex}"]`);
    if (!card) return;
    card.classList.add('pad-triggered');
    if (padFlashTimers.has(padIndex)) {
      clearTimeout(padFlashTimers.get(padIndex));
    }
    const timer = setTimeout(() => {
      card.classList.remove('pad-triggered');
      padFlashTimers.delete(padIndex);
    }, 110);
    padFlashTimers.set(padIndex, timer);
  };

  audio.onGranScanCallback = (pad) => {
    if (ui.currentTab !== 'edit' || pad.id !== audio.selectedPad) return;
    els.ctrlGPos.value = pad.granPos;
    els.valGPos.textContent = `${pad.granPos}%`;
    drawWaveform();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && persistTimer) {
      persist(true);
    }
  });

  window.addEventListener('pagehide', () => {
    if (persistTimer) {
      persist(true);
    }
  });

  setupWaveformTouch();
}

registerServiceWorker();
bindEvents();
