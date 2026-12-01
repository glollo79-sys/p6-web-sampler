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
      try { card.releasePointerCapture(e.pointerId); } catch (_)
