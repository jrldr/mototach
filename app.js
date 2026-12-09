// MotoTach Acoustic — Pure Vanilla JS Web Audio Acoustic Tachometer

const STORAGE_KEY = 'motoTach_settings_v1';

const PRESETS = {
  '4t1c': { label: '4-Stroke 1-Cyl', ppr: 0.5, lpf: 180 },
  '2t1c': { label: '2-Stroke 1-Cyl', ppr: 1.0, lpf: 180 },
  '4t2c': { label: '4-Stroke 2-Cyl', ppr: 1.0, lpf: 240 },
  '4t4c': { label: '4-Stroke 4-Cyl', ppr: 2.0, lpf: 360 },
  custom: { label: 'Custom', ppr: 0.5, lpf: 220 },
};

const HPF_HZ = 12;
const SIGNAL_TIMEOUT_MS = 1300;
const ANALYSIS_INTERVAL_MS = 50; // ~20 Hz DSP cadence for Android CPU efficiency

const state = {
  preset: '4t1c',
  pulsesPerRev: 0.5,
  lpfHz: 180,
  idleGuard: true,
  harmonicAssist: 'auto', // 'auto' | 'off' | 'force'
  gateDb: -42,
  medianWindow: 7,
  targetIdle: 1400,
  targetTol: 100,
  calibrationOffset: 0,

  isListening: false,
  scaleMaxRpm: 6000,
  lastValidTimestamp: 0,
  lastAnalysisTime: 0,
  rafId: 0,

  // Ring buffer for median smoothing
  rpmHistory: [],
  smoothedRpm: null,
};

// Web Audio handles
let audioCtx = null;
let mediaStream = null;
let sourceNode = null;
let hpfNode = null;
let lpfNode1 = null;
let lpfNode2 = null;
let analyserNode = null;

// Pre-allocated DSP buffers (zero per-frame allocation)
let rawBuffer = null;
let decimatedBuffer = null;
let diffBuffer = null;
let cmndfBuffer = null;
let decimationFactor = 8;
let effectiveSampleRate = 6000;
let sortScratch = [];

// Cached DOM references
const dom = {
  topSummary: document.getElementById('topSummary'),
  liveStatus: document.getElementById('liveStatus'),
  statusText: document.getElementById('statusText'),
  assistBadge: document.getElementById('assistBadge'),
  heroTachPanel: document.getElementById('heroTachPanel'),
  rpmDisplay: document.getElementById('rpmDisplay'),
  heroPresetTag: document.getElementById('heroPresetTag'),
  rpmSubtitle: document.getElementById('rpmSubtitle'),
  targetRangeLabel: document.getElementById('targetRangeLabel'),
  zoneStateText: document.getElementById('zoneStateText'),
  dialTargetArc: document.getElementById('dialTargetArc'),
  dialSweepArc: document.getElementById('dialSweepArc'),
  dialTicksGroup: document.getElementById('dialTicksGroup'),
  dialLabelsGroup: document.getElementById('dialLabelsGroup'),
  dialNeedleDot: document.getElementById('dialNeedleDot'),
  gateLiveFill: document.getElementById('gateLiveFill'),
  gateMarker: document.getElementById('gateMarker'),
  instantRpmVal: document.getElementById('instantRpmVal'),
  firingHzVal: document.getElementById('firingHzVal'),
  confidenceLabel: document.getElementById('confidenceLabel'),
  qSeg1: document.getElementById('qSeg1'),
  qSeg2: document.getElementById('qSeg2'),
  qSeg3: document.getElementById('qSeg3'),
  inputLevelVal: document.getElementById('inputLevelVal'),
  filterMeta: document.getElementById('filterMeta'),
  scopeCanvas: document.getElementById('scopeCanvas'),
  errorBanner: document.getElementById('errorBanner'),
  errorTitle: document.getElementById('errorTitle'),
  errorMessage: document.getElementById('errorMessage'),
  micToggleBtn: document.getElementById('micToggleBtn'),
  micBtnLabel: document.getElementById('micBtnLabel'),
  formulaReadout: document.getElementById('formulaReadout'),
  customPprRow: document.getElementById('customPprRow'),
  customPprInput: document.getElementById('customPprInput'),
  idleGuardToggle: document.getElementById('idleGuardToggle'),
  idleGuardState: document.getElementById('idleGuardState'),
  gateSlider: document.getElementById('gateSlider'),
  gateValueText: document.getElementById('gateValueText'),
  targetIdleInput: document.getElementById('targetIdleInput'),
  targetTolInput: document.getElementById('targetTolInput'),
  calOffsetText: document.getElementById('calOffsetText'),
  resetCalBtn: document.getElementById('resetCalBtn'),
  openHelpBtn: document.getElementById('openHelpBtn'),
  closeHelpBtn: document.getElementById('closeHelpBtn'),
  helpModal: document.getElementById('helpModal'),
  installAppBtn: document.getElementById('installAppBtn'),
  offlineBanner: document.getElementById('offlineBanner'),
  iosInstallModal: document.getElementById('iosInstallModal'),
  closeIosInstallBtn: document.getElementById('closeIosInstallBtn'),
};

// Cached last UI text values to minimize DOM writes
const uiCache = {
  rpm: '',
  instant: '',
  hz: '',
  db: '',
  zoneText: '',
  zoneState: '',
  confidence: '',
  statusText: '',
  subtitle: '',
  assistText: '',
  assistVisible: false,
};

let canvasCtx = null;
let canvasWidth = 300;
let canvasHeight = 112;

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && typeof saved === 'object') {
      if (saved.preset && PRESETS[saved.preset]) state.preset = saved.preset;
      if (typeof saved.pulsesPerRev === 'number' && saved.pulsesPerRev >= 0.25 && saved.pulsesPerRev <= 8) {
        state.pulsesPerRev = saved.pulsesPerRev;
      }
      if (typeof saved.idleGuard === 'boolean') state.idleGuard = saved.idleGuard;
      if (['auto', 'off', 'force'].includes(saved.harmonicAssist)) {
        state.harmonicAssist = saved.harmonicAssist;
      }
      if (typeof saved.gateDb === 'number' && saved.gateDb >= -60 && saved.gateDb <= -15) {
        state.gateDb = saved.gateDb;
      }
      if (saved.medianWindow === 5 || saved.medianWindow === 7) {
        state.medianWindow = saved.medianWindow;
      }
      if (typeof saved.targetIdle === 'number' && saved.targetIdle >= 500 && saved.targetIdle <= 5000) {
        state.targetIdle = saved.targetIdle;
      }
      if (typeof saved.targetTol === 'number' && saved.targetTol >= 25 && saved.targetTol <= 500) {
        state.targetTol = saved.targetTol;
      }
      if (typeof saved.calibrationOffset === 'number' && Math.abs(saved.calibrationOffset) <= 2000) {
        state.calibrationOffset = saved.calibrationOffset;
      }
    }
  } catch {
    // Ignore storage access errors in private browsing
  }
}

function saveSettings() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        preset: state.preset,
        pulsesPerRev: state.pulsesPerRev,
        idleGuard: state.idleGuard,
        harmonicAssist: state.harmonicAssist,
        gateDb: state.gateDb,
        medianWindow: state.medianWindow,
        targetIdle: state.targetIdle,
        targetTol: state.targetTol,
        calibrationOffset: state.calibrationOffset,
      })
    );
  } catch {
    // Ignore storage write errors
  }
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function formatRpm(rpm) {
  return Math.round(rpm).toLocaleString('en-US');
}

function updatePresetUI() {
  const presetInfo = PRESETS[state.preset] || PRESETS['4t1c'];
  if (state.preset !== 'custom') {
    state.pulsesPerRev = presetInfo.ppr;
    state.lpfHz = presetInfo.lpf;
  } else {
    state.lpfHz = state.pulsesPerRev > 1.0 ? 320 : 180;
  }

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.preset === state.preset);
  });

  dom.customPprRow.hidden = state.preset !== 'custom';
  dom.customPprInput.value = String(state.pulsesPerRev);

  const multiplier = Math.round((60 / state.pulsesPerRev) * 10) / 10;
  dom.formulaReadout.textContent = `RPM = Hz × ${multiplier}`;
  dom.filterMeta.textContent = `HPF ${HPF_HZ} Hz · LPF ${state.lpfHz} Hz`;
  dom.topSummary.textContent = `${presetInfo.label} · ${state.pulsesPerRev.toFixed(2)} pulses/rev · ${HPF_HZ}–${state.lpfHz} Hz bandpass`;
  if (dom.heroPresetTag) {
    dom.heroPresetTag.textContent =
      state.preset === 'custom' ? `${state.pulsesPerRev} PPR` : presetInfo.label.replace('-Stroke ', 'T · ');
  }

  if (audioCtx && lpfNode1 && lpfNode2) {
    lpfNode1.frequency.setValueAtTime(state.lpfHz, audioCtx.currentTime);
    lpfNode2.frequency.setValueAtTime(state.lpfHz, audioCtx.currentTime);
  }

  // Clear history when engine ratio changes
  state.rpmHistory.length = 0;
  state.smoothedRpm = null;
}

const DIAL_CX = 160;
const DIAL_CY = 148;
const DIAL_R = 116;
const DIAL_CIRC = 2 * Math.PI * DIAL_R; // 728.85
const DIAL_ARC_LEN = DIAL_CIRC * (240 / 360); // 485.90

let dialLabelNodes = [];

function buildDialTicks() {
  if (!dom.dialTicksGroup || !dom.dialLabelsGroup) return;
  const svgNS = 'http://www.w3.org/2000/svg';
  dom.dialTicksGroup.innerHTML = '';
  dom.dialLabelsGroup.innerHTML = '';
  dialLabelNodes = [];

  const totalSteps = 24; // 6 major intervals x 4 subdivisions
  for (let i = 0; i <= totalSteps; i++) {
    const p = i / totalSteps;
    const rad = ((150 + p * 240) * Math.PI) / 180;
    const isMajor = i % 4 === 0;
    const isMid = i % 2 === 0;
    const rOuter = DIAL_R - 13;
    const rInner = isMajor ? DIAL_R - 23 : isMid ? DIAL_R - 19 : DIAL_R - 16;

    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', (DIAL_CX + rInner * Math.cos(rad)).toFixed(1));
    line.setAttribute('y1', (DIAL_CY + rInner * Math.sin(rad)).toFixed(1));
    line.setAttribute('x2', (DIAL_CX + rOuter * Math.cos(rad)).toFixed(1));
    line.setAttribute('y2', (DIAL_CY + rOuter * Math.sin(rad)).toFixed(1));
    line.setAttribute('stroke-width', isMajor ? '2' : '1.2');
    if (isMajor) line.setAttribute('class', 'major');
    dom.dialTicksGroup.appendChild(line);

    if (isMajor) {
      const rLabel = DIAL_R - 35;
      const text = document.createElementNS(svgNS, 'text');
      text.setAttribute('x', (DIAL_CX + rLabel * Math.cos(rad)).toFixed(1));
      text.setAttribute('y', (DIAL_CY + rLabel * Math.sin(rad)).toFixed(1));
      const idx = i / 4;
      text.textContent = idx === 0 ? '0' : `${idx}k`;
      dom.dialLabelsGroup.appendChild(text);
      dialLabelNodes.push(text);
    }
  }
}

function updateTargetZoneUI() {
  const low = Math.max(0, state.targetIdle - state.targetTol);
  const high = state.targetIdle + state.targetTol;
  dom.targetRangeLabel.textContent = `${formatRpm(state.targetIdle)} ± ${state.targetTol} RPM`;

  const pLow = clamp(low / state.scaleMaxRpm, 0, 1);
  const pHigh = clamp(high / state.scaleMaxRpm, 0, 1);
  const gap = pLow * DIAL_ARC_LEN;
  const span = Math.max(8, (pHigh - pLow) * DIAL_ARC_LEN);

  if (dom.dialTargetArc) {
    dom.dialTargetArc.setAttribute(
      'stroke-dasharray',
      `0 ${gap.toFixed(2)} ${span.toFixed(2)} ${DIAL_CIRC.toFixed(2)}`
    );
  }
}

function updateScaleCeiling(maxRpm) {
  if (state.scaleMaxRpm === maxRpm) return;
  state.scaleMaxRpm = maxRpm;
  const ticks =
    maxRpm === 12000
      ? ['0', '2k', '4k', '6k', '8k', '10k', '12k']
      : ['0', '1k', '2k', '3k', '4k', '5k', '6k'];
  for (let i = 0; i < dialLabelNodes.length && i < ticks.length; i++) {
    dialLabelNodes[i].textContent = ticks[i];
  }
  updateTargetZoneUI();
}

function updateCalibrationUI() {
  const sign = state.calibrationOffset > 0 ? '+' : '';
  dom.calOffsetText.textContent = `${sign}${state.calibrationOffset} RPM`;
}

function showError(title, message) {
  dom.errorTitle.textContent = title;
  dom.errorMessage.textContent = message;
  dom.errorBanner.hidden = false;
}

function clearError() {
  dom.errorBanner.hidden = true;
}

function setStatus(text, streaming, warn = false) {
  if (uiCache.statusText !== text) {
    uiCache.statusText = text;
    dom.statusText.textContent = text;
  }
  dom.liveStatus.dataset.streaming = streaming ? 'true' : 'false';
  dom.liveStatus.dataset.warn = warn ? 'true' : 'false';
}

function setSubtitle(text) {
  if (uiCache.subtitle !== text) {
    uiCache.subtitle = text;
    dom.rpmSubtitle.textContent = text;
  }
}

function setAssistBadge(visible, text = '') {
  if (uiCache.assistVisible !== visible) {
    uiCache.assistVisible = visible;
    dom.assistBadge.hidden = !visible;
  }
  if (visible && uiCache.assistText !== text) {
    uiCache.assistText = text;
    dom.assistBadge.textContent = text;
  }
}

function setConfidenceUI(level, pct) {
  const key = `${level}-${pct}`;
  if (uiCache.confidence === key) return;
  uiCache.confidence = key;

  dom.confidenceLabel.textContent = pct > 0 ? `${level} (${pct}%)` : level;
  const tone = level === 'Good' ? 'good' : level === 'Fair' ? 'fair' : 'low';

  dom.qSeg1.dataset.tone = pct > 5 ? tone : '';
  dom.qSeg2.dataset.tone = level === 'Fair' || level === 'Good' ? tone : '';
  dom.qSeg3.dataset.tone = level === 'Good' ? tone : '';
}

function resetReadoutToStandby(subtitleText) {
  if (uiCache.rpm !== '--') {
    uiCache.rpm = '--';
    dom.rpmDisplay.textContent = '--';
    dom.rpmDisplay.dataset.inZone = 'false';
  }
  if (uiCache.instant !== '--') {
    uiCache.instant = '--';
    dom.instantRpmVal.textContent = '--';
  }
  if (uiCache.hz !== '-- Hz') {
    uiCache.hz = '-- Hz';
    dom.firingHzVal.textContent = '-- Hz';
  }
  if (uiCache.db !== '-- dB' && !state.isListening) {
    uiCache.db = '-- dB';
    dom.inputLevelVal.textContent = '-- dB';
  }
  if (uiCache.zoneState !== 'idle') {
    uiCache.zoneState = 'idle';
    dom.zoneStateText.dataset.state = 'idle';
    dom.zoneStateText.textContent = 'Ready to measure';
    uiCache.zoneText = 'Ready to measure';
  }
  if (dom.heroTachPanel) {
    dom.heroTachPanel.dataset.zone = 'idle';
  }
  if (dom.dialSweepArc) {
    dom.dialSweepArc.setAttribute('stroke-dasharray', `0 ${DIAL_CIRC.toFixed(2)}`);
    dom.dialSweepArc.setAttribute('stroke', 'url(#sweepGrad)');
  }
  if (dom.dialNeedleDot) {
    dom.dialNeedleDot.setAttribute('opacity', '0');
  }
  if (dom.gateLiveFill && !state.isListening) {
    dom.gateLiveFill.style.width = '0%';
    dom.gateLiveFill.dataset.open = 'false';
  }
  setConfidenceUI('Low', 0);
  setAssistBadge(false);
  if (subtitleText) setSubtitle(subtitleText);
}

// Canvas Setup with ResizeObserver (zero per-frame resizing)
function setupScopeCanvas() {
  canvasCtx = dom.scopeCanvas.getContext('2d', { alpha: false });
  const resize = () => {
    const rect = dom.scopeCanvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvasWidth = Math.max(240, Math.floor(rect.width));
    canvasHeight = Math.max(80, Math.floor(rect.height));
    dom.scopeCanvas.width = Math.floor(canvasWidth * dpr);
    dom.scopeCanvas.height = Math.floor(canvasHeight * dpr);
    if (canvasCtx) {
      canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    drawIdleScope();
  };

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(resize);
    ro.observe(dom.scopeCanvas);
  } else {
    window.addEventListener('resize', resize);
  }
  resize();
}

function drawReticle(w, h) {
  canvasCtx.fillStyle = '#0b0d13';
  canvasCtx.fillRect(0, 0, w, h);

  canvasCtx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
  canvasCtx.lineWidth = 1;
  canvasCtx.beginPath();
  // Horizontal center & quarter lines
  const midY = Math.round((h - 8) / 2);
  canvasCtx.moveTo(0, midY);
  canvasCtx.lineTo(w, midY);
  canvasCtx.moveTo(0, Math.round(midY * 0.45));
  canvasCtx.lineTo(w, Math.round(midY * 0.45));
  canvasCtx.moveTo(0, Math.round(midY * 1.55));
  canvasCtx.lineTo(w, Math.round(midY * 1.55));

  // Vertical divisions
  const cols = 6;
  for (let i = 1; i < cols; i++) {
    const x = Math.round((w / cols) * i);
    canvasCtx.moveTo(x, 0);
    canvasCtx.lineTo(x, h - 8);
  }
  canvasCtx.stroke();
}

function drawIdleScope() {
  if (!canvasCtx) return;
  drawReticle(canvasWidth, canvasHeight);
}

function drawWaveformAndLevel(samples, count, rmsDb) {
  if (!canvasCtx || count <= 1) return;
  const w = canvasWidth;
  const h = canvasHeight;
  const scopeH = h - 8;
  const midY = scopeH / 2;

  drawReticle(w, h);

  // Bottom precision level meter vs noise gate
  const normLevel = clamp((rmsDb + 65) / 60, 0, 1);
  const normGate = clamp((state.gateDb + 65) / 60, 0, 1);
  const barY = h - 6;
  canvasCtx.fillStyle = '#141923';
  canvasCtx.fillRect(0, barY, w, 6);

  const aboveGate = rmsDb >= state.gateDb;
  canvasCtx.fillStyle = aboveGate ? '#10b981' : '#6c7789';
  canvasCtx.fillRect(0, barY, w * normLevel, 6);

  // Gate marker tick
  canvasCtx.fillStyle = '#f59e0b';
  canvasCtx.fillRect(Math.round(w * normGate) - 1, barY - 3, 2, 9);

  // Auto-gain display scaling for crisp waveform visibility on quiet exhausts
  let maxAbs = 0.02;
  for (let i = 0; i < count; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const gain = Math.min(18, 0.78 / maxAbs);

  // Subtle fill under waveform trace
  canvasCtx.beginPath();
  const step = Math.max(1, Math.floor(count / w));
  for (let x = 0; x < w; x++) {
    const idx = Math.min(count - 1, Math.floor((x / w) * count));
    let v = samples[idx];
    if (step > 1) {
      const end = Math.min(count, idx + step);
      let best = v;
      for (let k = idx + 1; k < end; k++) {
        if (Math.abs(samples[k]) > Math.abs(best)) best = samples[k];
      }
      v = best;
    }
    const y = clamp(midY - v * gain * (midY - 6), 4, scopeH - 4);
    if (x === 0) canvasCtx.moveTo(x, y);
    else canvasCtx.lineTo(x, y);
  }

  canvasCtx.strokeStyle = aboveGate ? '#f59e0b' : '#586478';
  canvasCtx.lineWidth = 1.75;
  canvasCtx.stroke();

  if (aboveGate) {
    canvasCtx.lineTo(w, midY);
    canvasCtx.lineTo(0, midY);
    canvasCtx.closePath();
    canvasCtx.fillStyle = 'rgba(245, 158, 11, 0.1)';
    canvasCtx.fill();
  }
}

// YIN Periodicity Estimator with Harmonic & Double/Half-RPM Guardrails
function parabolicInterpolate(arr, idx, minIdx, maxIdx) {
  if (idx <= minIdx || idx >= maxIdx) return idx;
  const s0 = arr[idx - 1];
  const s1 = arr[idx];
  const s2 = arr[idx + 1];
  const denom = 2 * (s0 - 2 * s1 + s2);
  if (Math.abs(denom) < 1e-9) return idx;
  const delta = (s0 - s2) / denom;
  return idx + clamp(delta, -0.5, 0.5);
}

function findLocalMinNear(arr, targetIdx, minIdx, maxIdx, toleranceRatio = 0.07) {
  const span = Math.max(2, Math.round(targetIdx * toleranceRatio));
  const start = Math.max(minIdx, targetIdx - span);
  const end = Math.min(maxIdx, targetIdx + span);
  let bestIdx = -1;
  let bestVal = Infinity;
  for (let t = start; t <= end; t++) {
    if (arr[t] < bestVal) {
      bestVal = arr[t];
      bestIdx = t;
    }
  }
  return { idx: bestIdx, val: bestVal };
}

function estimatePeriodicity(samples, sampleCount, fs) {
  const minFreq = 5.5; // down to ~660 RPM on 4T 1-Cyl
  const maxFreq = Math.min(state.lpfHz * 1.15, 240);
  const maxLag = Math.min(Math.floor(fs / minFreq), Math.floor(sampleCount * 0.56));
  const minLag = Math.max(4, Math.floor(fs / maxFreq));
  const integrationLen = sampleCount - maxLag;

  if (integrationLen < 64 || maxLag <= minLag + 4) return null;

  // Step 1: Difference function d(tau)
  diffBuffer[0] = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < integrationLen; j++) {
      const d = samples[j] - samples[j + tau];
      sum += d * d;
    }
    diffBuffer[tau] = sum;
  }

  // Step 2: Cumulative Mean Normalized Difference Function d'(tau)
  cmndfBuffer[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += diffBuffer[tau];
    cmndfBuffer[tau] = runningSum > 1e-12 ? (diffBuffer[tau] * tau) / runningSum : 1;
  }

  // Force 2nd Harmonic Assist mode: focus directly on 2x frequency window and halve it
  if (state.harmonicAssist === 'force') {
    const minLag2 = Math.max(4, Math.floor(fs / Math.min(state.lpfHz * 1.15, 160)));
    const maxLag2 = Math.min(maxLag, Math.floor(fs / 14)); // >= 14 Hz (840+ RPM effective)
    let bestTau = -1;
    let bestDip = Infinity;
    for (let t = minLag2 + 1; t < maxLag2; t++) {
      if (cmndfBuffer[t] < 0.28 && cmndfBuffer[t] <= cmndfBuffer[t - 1] && cmndfBuffer[t] < cmndfBuffer[t + 1]) {
        bestTau = t;
        bestDip = cmndfBuffer[t];
        break;
      }
    }
    if (bestTau === -1) {
      for (let t = minLag2; t <= maxLag2; t++) {
        if (cmndfBuffer[t] < bestDip) {
          bestDip = cmndfBuffer[t];
          bestTau = t;
        }
      }
    }
    if (bestTau === -1 || bestDip > 0.45) return null;
    const interpTau = parabolicInterpolate(cmndfBuffer, bestTau, minLag2, maxLag2);
    const harmonicHz = fs / interpTau;
    return {
      firingHz: harmonicHz / 2,
      cmndf: bestDip,
      assistActive: true,
      assistText: '2nd Harmonic Assist (Forced · f₂ / 2)',
    };
  }

  // Step 3: Standard YIN first-dip threshold search
  const yinThreshold = 0.28;
  let candidateTau = -1;
  let candidateDip = Infinity;

  for (let t = minLag + 1; t < maxLag; t++) {
    if (
      cmndfBuffer[t] < yinThreshold &&
      cmndfBuffer[t] <= cmndfBuffer[t - 1] &&
      cmndfBuffer[t] < cmndfBuffer[t + 1]
    ) {
      // Walk to the exact local valley bottom
      while (t + 1 < maxLag && cmndfBuffer[t + 1] < cmndfBuffer[t]) {
        t++;
      }
      candidateTau = t;
      candidateDip = cmndfBuffer[t];
      break;
    }
  }

  if (candidateTau === -1) {
    for (let t = minLag; t <= maxLag; t++) {
      if (cmndfBuffer[t] < candidateDip) {
        candidateDip = cmndfBuffer[t];
        candidateTau = t;
      }
    }
  }

  let assistActive = false;
  let assistText = '';

  // Auto 2nd Harmonic Assist check when low-end fundamental is attenuated by phone mic
  if (state.harmonicAssist === 'auto' && state.pulsesPerRev <= 0.75) {
    const lowEndMissing = candidateTau === -1 || candidateDip > 0.36;
    if (lowEndMissing) {
      const h2MinLag = Math.max(minLag, Math.floor(fs / 38));
      const h2MaxLag = Math.min(maxLag, Math.floor(fs / 16));
      let h2Tau = -1;
      let h2Dip = Infinity;
      for (let t = h2MinLag + 1; t < h2MaxLag; t++) {
        if (cmndfBuffer[t] < h2Dip && cmndfBuffer[t] <= cmndfBuffer[t - 1] && cmndfBuffer[t] < cmndfBuffer[t + 1]) {
          h2Dip = cmndfBuffer[t];
          h2Tau = t;
        }
      }
      if (h2Tau !== -1 && h2Dip < 0.26) {
        const subCheck = findLocalMinNear(cmndfBuffer, h2Tau * 2, minLag, maxLag, 0.08);
        if (subCheck.idx !== -1 && subCheck.val < 0.74) {
          const interpH2 = parabolicInterpolate(cmndfBuffer, h2Tau, h2MinLag, h2MaxLag);
          return {
            firingHz: fs / interpH2 / 2,
            cmndf: h2Dip,
            assistActive: true,
            assistText: '2nd Harmonic Assist (Auto · f₂ / 2)',
          };
        }
      }
    }
  }

  if (candidateTau === -1 || candidateDip > 0.46) return null;

  // Step 4: 4-Stroke Idle Guard (Anti-2x Double-RPM & Anti-0.5x Half-RPM lock)
  if (state.idleGuard) {
    const prelimHz = fs / candidateTau;
    const prelimRpm = prelimHz * (60 / state.pulsesPerRev);

    // Prevent 2x harmonic lock around ~2,100–4,400 RPM when strong sub-harmonic fundamental exists
    if (prelimRpm >= 2000 && prelimRpm <= 4400 && candidateTau * 2 <= maxLag) {
      const sub = findLocalMinNear(cmndfBuffer, candidateTau * 2, minLag, maxLag, 0.06);
      if (sub.idx !== -1 && sub.val < 0.42 && sub.val <= candidateDip * 1.55 + 0.07) {
        candidateTau = sub.idx;
        candidateDip = sub.val;
        assistActive = true;
        assistText = 'Idle Guard: 2x Harmonic Rejected';
      }
    }

    // Prevent 0.5x half-RPM lock below ~950 RPM when true fundamental sits at tau/2
    const updatedHz = fs / candidateTau;
    const updatedRpm = updatedHz * (60 / state.pulsesPerRev);
    if (updatedRpm < 950 && Math.floor(candidateTau / 2) >= minLag) {
      const half = findLocalMinNear(cmndfBuffer, Math.round(candidateTau / 2), minLag, maxLag, 0.06);
      if (half.idx !== -1 && half.val < 0.32) {
        candidateTau = half.idx;
        candidateDip = half.val;
        assistActive = true;
        assistText = 'Idle Guard: 0.5x Lock Rejected';
      }
    }
  }

  const interpTau = parabolicInterpolate(cmndfBuffer, candidateTau, minLag, maxLag);
  return {
    firingHz: fs / interpTau,
    cmndf: candidateDip,
    assistActive,
    assistText,
  };
}

function computeMedian(arr) {
  const len = arr.length;
  if (len === 0) return 0;
  for (let i = 0; i < len; i++) sortScratch[i] = arr[i];
  // Simple insertion sort on tiny 5-7 item array (zero allocation)
  for (let i = 1; i < len; i++) {
    const key = sortScratch[i];
    let j = i - 1;
    while (j >= 0 && sortScratch[j] > key) {
      sortScratch[j + 1] = sortScratch[j];
      j--;
    }
    sortScratch[j + 1] = key;
  }
  const mid = Math.floor(len / 2);
  return len % 2 === 1 ? sortScratch[mid] : (sortScratch[mid - 1] + sortScratch[mid]) / 2;
}

function computeConfidence(cmndf, rmsDb, history) {
  const clarity = clamp((1 - cmndf / 0.48) * 100, 0, 100);
  const snr = clamp((rmsDb - state.gateDb) / 18, 0.15, 1.0) * 100;

  let stability = 75;
  if (history.length >= 3) {
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < history.length; i++) {
      if (history[i] < minV) minV = history[i];
      if (history[i] > maxV) maxV = history[i];
    }
    const spread = maxV - minV;
    stability = spread < 70 ? 100 : spread < 180 ? 80 : spread < 350 ? 55 : 30;
  }

  const score = Math.round(clarity * 0.52 + snr * 0.24 + stability * 0.24);
  const level = score >= 70 ? 'Good' : score >= 42 ? 'Fair' : 'Low';
  return { level, score };
}

function processAudioFrame(now) {
  if (!state.isListening || !analyserNode) return;

  state.rafId = requestAnimationFrame(processAudioFrame);

  if (now - state.lastAnalysisTime < ANALYSIS_INTERVAL_MS) return;
  state.lastAnalysisTime = now;

  analyserNode.getFloatTimeDomainData(rawBuffer);

  // Compute raw peak for clipping check
  let peak = 0;
  for (let i = 0; i < rawBuffer.length; i++) {
    const a = Math.abs(rawBuffer[i]);
    if (a > peak) peak = a;
  }

  // Boxcar anti-alias + decimate
  const decLen = decimatedBuffer.length;
  let mean = 0;
  for (let i = 0; i < decLen; i++) {
    let sum = 0;
    const base = i * decimationFactor;
    for (let k = 0; k < decimationFactor; k++) {
      sum += rawBuffer[base + k];
    }
    const avg = sum / decimationFactor;
    decimatedBuffer[i] = avg;
    mean += avg;
  }
  mean /= decLen;

  // Remove DC offset and compute filtered RMS
  let sqSum = 0;
  for (let i = 0; i < decLen; i++) {
    const centered = decimatedBuffer[i] - mean;
    decimatedBuffer[i] = centered;
    sqSum += centered * centered;
  }
  const rms = Math.sqrt(sqSum / decLen);
  const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -96;

  // Render live waveform
  drawWaveformAndLevel(decimatedBuffer, decLen, rmsDb);

  const dbStr = `${Math.round(rmsDb)} dB`;
  if (uiCache.db !== dbStr) {
    uiCache.db = dbStr;
    dom.inputLevelVal.textContent = dbStr;
  }

  if (dom.gateLiveFill) {
    const levelPct = clamp(((rmsDb + 60) / 45) * 100, 0, 100);
    dom.gateLiveFill.style.width = `${levelPct.toFixed(1)}%`;
    dom.gateLiveFill.dataset.open = rmsDb >= state.gateDb ? 'true' : 'false';
  }

  // Noise Gate & Clipping Guard
  if (peak >= 0.985) {
    setStatus('Signal Clipping', true, true);
    setSubtitle('Too close to muffler — move phone 15–20 cm further back');
    return;
  }

  if (rmsDb < state.gateDb) {
    setStatus('Listening · Below Gate', true, false);
    if (now - state.lastValidTimestamp > SIGNAL_TIMEOUT_MS) {
      resetReadoutToStandby('Signal below noise gate — move closer to exhaust or lower gate');
    }
    return;
  }

  // Run YIN Periodicity Estimation
  const result = estimatePeriodicity(decimatedBuffer, decLen, effectiveSampleRate);
  if (!result) {
    setStatus('Listening · Searching', true, false);
    if (now - state.lastValidTimestamp > SIGNAL_TIMEOUT_MS) {
      resetReadoutToStandby('No steady firing pulse detected — avoid wind & background voices');
    }
    return;
  }

  const instantRawRpm = result.firingHz * (60 / state.pulsesPerRev);
  if (!Number.isFinite(instantRawRpm) || instantRawRpm < 300 || instantRawRpm > 18000) {
    return;
  }

  state.lastValidTimestamp = now;
  setStatus('Listening', true, false);

  // Push into rolling median window
  state.rpmHistory.push(instantRawRpm);
  while (state.rpmHistory.length > state.medianWindow) {
    state.rpmHistory.shift();
  }

  const medianRawRpm = computeMedian(state.rpmHistory);
  const calibratedRpm = Math.max(0, Math.round(medianRawRpm + state.calibrationOffset));
  const calibratedInstant = Math.max(0, Math.round(instantRawRpm + state.calibrationOffset));

  // Scale ceiling adaptation
  if (calibratedRpm > 5500) updateScaleCeiling(12000);
  else if (calibratedRpm < 4700) updateScaleCeiling(6000);

  // Update primary display
  const rpmStr = formatRpm(calibratedRpm);
  if (uiCache.rpm !== rpmStr) {
    uiCache.rpm = rpmStr;
    dom.rpmDisplay.textContent = rpmStr;
  }

  const instStr = formatRpm(calibratedInstant);
  if (uiCache.instant !== instStr) {
    uiCache.instant = instStr;
    dom.instantRpmVal.textContent = instStr;
  }

  const hzStr = `${result.firingHz.toFixed(1)} Hz`;
  if (uiCache.hz !== hzStr) {
    uiCache.hz = hzStr;
    dom.firingHzVal.textContent = hzStr;
  }

  // Confidence & Assist Badge
  const { level, score } = computeConfidence(result.cmndf, rmsDb, state.rpmHistory);
  setConfidenceUI(level, score);
  setAssistBadge(result.assistActive, result.assistText);

  // Target Idle Zone Evaluation
  const diff = calibratedRpm - state.targetIdle;
  const absDiff = Math.abs(diff);
  let nextZoneState = 'in-zone';
  let nextZoneText = `In Target Zone (${diff >= 0 ? '+' : ''}${diff} RPM)`;

  if (diff < -state.targetTol) {
    nextZoneState = 'below';
    nextZoneText = `Below Target (${diff} RPM)`;
  } else if (diff > state.targetTol) {
    nextZoneState = 'above';
    nextZoneText = `Above Target (+${absDiff} RPM)`;
  }

  dom.rpmDisplay.dataset.inZone = nextZoneState === 'in-zone' ? 'true' : 'false';

  if (uiCache.zoneState !== nextZoneState) {
    uiCache.zoneState = nextZoneState;
    dom.zoneStateText.dataset.state = nextZoneState;
  }
  if (uiCache.zoneText !== nextZoneText) {
    uiCache.zoneText = nextZoneText;
    dom.zoneStateText.textContent = nextZoneText;
  }

  // Update 240-degree SVG dial sweep & pointer dot
  const p = clamp(calibratedRpm / state.scaleMaxRpm, 0, 1);
  const sweepLen = p * DIAL_ARC_LEN;
  if (dom.dialSweepArc) {
    dom.dialSweepArc.setAttribute('stroke-dasharray', `${sweepLen.toFixed(2)} ${DIAL_CIRC.toFixed(2)}`);
    dom.dialSweepArc.setAttribute(
      'stroke',
      nextZoneState === 'in-zone' ? 'url(#zoneSweepGrad)' : 'url(#sweepGrad)'
    );
  }
  if (dom.dialNeedleDot) {
    const rad = ((150 + p * 240) * Math.PI) / 180;
    dom.dialNeedleDot.setAttribute('cx', (DIAL_CX + DIAL_R * Math.cos(rad)).toFixed(1));
    dom.dialNeedleDot.setAttribute('cy', (DIAL_CY + DIAL_R * Math.sin(rad)).toFixed(1));
    dom.dialNeedleDot.setAttribute('stroke', nextZoneState === 'in-zone' ? '#10b981' : '#f59e0b');
    dom.dialNeedleDot.setAttribute('opacity', '1');
  }
  if (dom.heroTachPanel) {
    dom.heroTachPanel.dataset.zone = nextZoneState;
  }

  setSubtitle(
    level === 'Good'
      ? 'Locked onto exhaust firing pulse'
      : 'Partial lock — hold steady 30–50 cm to side of muffler'
  );
}

async function startMicrophone() {
  clearError();

  // Secure context & MediaDevices check (HTTPS required on Android Chrome)
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(
      'HTTPS Required for Microphone Access',
      'Mobile browsers block microphone capture on insecure http:// origins. Host this app on GitHub Pages (https://<username>.github.io/<repo>/) or open via https:// / localhost.'
    );
    return;
  }

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      showError('Web Audio Unsupported', 'This browser does not support the Web Audio API.');
      return;
    }

    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtx();
    }
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    // Request raw acoustic audio without voice DSP distortion
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    // Re-resume if needed after permission prompt on Android
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    sourceNode = audioCtx.createMediaStreamSource(mediaStream);

    hpfNode = audioCtx.createBiquadFilter();
    hpfNode.type = 'highpass';
    hpfNode.frequency.value = HPF_HZ;
    hpfNode.Q.value = 0.707;

    lpfNode1 = audioCtx.createBiquadFilter();
    lpfNode1.type = 'lowpass';
    lpfNode1.frequency.value = state.lpfHz;
    lpfNode1.Q.value = 0.707;

    lpfNode2 = audioCtx.createBiquadFilter();
    lpfNode2.type = 'lowpass';
    lpfNode2.frequency.value = state.lpfHz;
    lpfNode2.Q.value = 0.707;

    analyserNode = audioCtx.createAnalyser();
    try {
      analyserNode.fftSize = 16384;
    } catch {
      analyserNode.fftSize = 8192;
    }
    analyserNode.smoothingTimeConstant = 0;

    sourceNode.connect(hpfNode);
    hpfNode.connect(lpfNode1);
    lpfNode1.connect(lpfNode2);
    lpfNode2.connect(analyserNode);

    // Pre-allocate DSP arrays
    const fftSize = analyserNode.fftSize;
    const sr = audioCtx.sampleRate || 48000;
    decimationFactor = Math.max(1, Math.floor(sr / 6000));
    effectiveSampleRate = sr / decimationFactor;
    const decLen = Math.floor(fftSize / decimationFactor);

    rawBuffer = new Float32Array(fftSize);
    decimatedBuffer = new Float32Array(decLen);
    diffBuffer = new Float32Array(decLen);
    cmndfBuffer = new Float32Array(decLen);
    sortScratch = new Array(7).fill(0);

    state.rpmHistory.length = 0;
    state.lastValidTimestamp = performance.now();
    state.lastAnalysisTime = 0;
    state.isListening = true;

    dom.micToggleBtn.dataset.active = 'true';
    dom.micBtnLabel.textContent = 'Stop Microphone';
    setStatus('Listening', true, false);
    setSubtitle('Listening for exhaust firing pulses...');

    state.rafId = requestAnimationFrame(processAudioFrame);
  } catch (err) {
    stopMicrophone();
    const name = err && err.name ? err.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      showError(
        'Microphone Permission Denied',
        'Allow microphone access in Android Chrome site settings (lock icon in address bar -> Permissions -> Microphone), then tap Start Microphone again.'
      );
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      showError('No Microphone Found', 'No audio input device was detected on this device.');
    } else if (name === 'NotReadableError' || name === 'AbortError') {
      showError(
        'Microphone Busy',
        'Another app or phone call is currently using the microphone. Close it and try again.'
      );
    } else {
      showError(
        'Could Not Start Audio',
        err && err.message ? err.message : 'Unable to initialize microphone audio stream.'
      );
    }
  }
}

function stopMicrophone(reasonSubtitle = 'Microphone stopped — tap Start Microphone to resume') {
  state.isListening = false;

  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }

  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }

  try {
    if (sourceNode) sourceNode.disconnect();
    if (hpfNode) hpfNode.disconnect();
    if (lpfNode1) lpfNode1.disconnect();
    if (lpfNode2) lpfNode2.disconnect();
  } catch {
    // Ignore disconnect errors during cleanup
  }

  sourceNode = null;
  hpfNode = null;
  lpfNode1 = null;
  lpfNode2 = null;
  analyserNode = null;

  if (audioCtx && audioCtx.state !== 'closed') {
    audioCtx.close().catch(() => {});
  }
  audioCtx = null;

  dom.micToggleBtn.dataset.active = 'false';
  dom.micBtnLabel.textContent = 'Start Microphone';
  setStatus('Standby', false, false);
  resetReadoutToStandby(reasonSubtitle);
  drawIdleScope();
}

function bindEvents() {
  // Primary Start/Stop Mic button
  dom.micToggleBtn.addEventListener('click', () => {
    if (state.isListening) {
      stopMicrophone();
    } else {
      startMicrophone();
    }
  });

  // Cleanly pause/release mic on Android tab switch or screen lock
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.isListening) {
      stopMicrophone('Paused when backgrounded — tap Start Microphone to resume');
    }
  });

  window.addEventListener('pagehide', () => {
    if (state.isListening) {
      stopMicrophone();
    }
  });

  // Engine Presets
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.preset = btn.dataset.preset;
      updatePresetUI();
      saveSettings();
    });
  });

  dom.customPprInput.addEventListener('change', () => {
    const val = parseFloat(dom.customPprInput.value);
    if (Number.isFinite(val)) {
      state.pulsesPerRev = clamp(val, 0.25, 8);
      dom.customPprInput.value = String(state.pulsesPerRev);
      updatePresetUI();
      saveSettings();
    }
  });

  // 4-Stroke Idle Guard switch
  dom.idleGuardToggle.addEventListener('click', () => {
    state.idleGuard = !state.idleGuard;
    dom.idleGuardToggle.setAttribute('aria-checked', String(state.idleGuard));
    dom.idleGuardState.textContent = state.idleGuard ? 'On' : 'Off';
    saveSettings();
  });

  // 2nd Harmonic Assist selector
  document.querySelectorAll('[data-assist]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.harmonicAssist = btn.dataset.assist;
      document.querySelectorAll('[data-assist]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      saveSettings();
    });
  });

  // Tuning console tabs
  document.querySelectorAll('[data-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const targetKey = tabBtn.dataset.tab;
      document.querySelectorAll('[data-tab]').forEach((b) => {
        const active = b === tabBtn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      const panels = {
        setup: document.getElementById('tabSetup'),
        signal: document.getElementById('tabSignal'),
        calibrate: document.getElementById('tabCalibrate'),
      };
      Object.entries(panels).forEach(([key, panel]) => {
        if (panel) panel.hidden = key !== targetKey;
      });
    });
  });

  // Noise Gate slider
  dom.gateSlider.addEventListener('input', () => {
    state.gateDb = parseInt(dom.gateSlider.value, 10);
    dom.gateValueText.textContent = `${state.gateDb} dB`;
    if (dom.gateMarker) {
      const pct = clamp(((state.gateDb + 60) / 45) * 100, 0, 100);
      dom.gateMarker.style.left = `${pct.toFixed(1)}%`;
    }
    saveSettings();
  });

  // Median Window selector
  document.querySelectorAll('[data-median]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.medianWindow = parseInt(btn.dataset.median, 10);
      document.querySelectorAll('[data-median]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      while (state.rpmHistory.length > state.medianWindow) {
        state.rpmHistory.shift();
      }
      saveSettings();
    });
  });

  // Target Idle & Tolerance
  dom.targetIdleInput.addEventListener('change', () => {
    const val = parseInt(dom.targetIdleInput.value, 10);
    if (Number.isFinite(val)) {
      state.targetIdle = clamp(val, 500, 5000);
      dom.targetIdleInput.value = String(state.targetIdle);
      updateTargetZoneUI();
      saveSettings();
    }
  });

  dom.targetTolInput.addEventListener('change', () => {
    const val = parseInt(dom.targetTolInput.value, 10);
    if (Number.isFinite(val)) {
      state.targetTol = clamp(val, 25, 500);
      dom.targetTolInput.value = String(state.targetTol);
      updateTargetZoneUI();
      saveSettings();
    }
  });

  // Touch-friendly numeric steppers
  document.querySelectorAll('[data-step-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.stepTarget;
      const step = parseFloat(btn.dataset.step);
      if (target === 'customPpr') {
        state.pulsesPerRev = clamp(Math.round((state.pulsesPerRev + step) * 100) / 100, 0.25, 8);
        updatePresetUI();
        saveSettings();
      } else if (target === 'targetIdle') {
        state.targetIdle = clamp(state.targetIdle + step, 500, 5000);
        dom.targetIdleInput.value = String(state.targetIdle);
        updateTargetZoneUI();
        saveSettings();
      } else if (target === 'targetTol') {
        state.targetTol = clamp(state.targetTol + step, 25, 500);
        dom.targetTolInput.value = String(state.targetTol);
        updateTargetZoneUI();
        saveSettings();
      }
    });
  });

  // Shop Tach Calibration Trim
  document.querySelectorAll('[data-cal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = parseInt(btn.dataset.cal, 10);
      state.calibrationOffset = clamp(state.calibrationOffset + delta, -1500, 1500);
      updateCalibrationUI();
      saveSettings();
    });
  });

  dom.resetCalBtn.addEventListener('click', () => {
    state.calibrationOffset = 0;
    updateCalibrationUI();
    saveSettings();
  });

  // Help Modal
  const openModal = () => {
    dom.helpModal.hidden = false;
    dom.closeHelpBtn.focus();
  };
  const closeModal = () => {
    dom.helpModal.hidden = true;
    dom.openHelpBtn.focus();
  };

  dom.openHelpBtn.addEventListener('click', openModal);
  dom.closeHelpBtn.addEventListener('click', closeModal);
  dom.helpModal.addEventListener('click', (e) => {
    if (e.target === dom.helpModal) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dom.helpModal.hidden) {
      closeModal();
    }
  });
}

function hydrateControlsFromState() {
  dom.idleGuardToggle.setAttribute('aria-checked', String(state.idleGuard));
  dom.idleGuardState.textContent = state.idleGuard ? 'On' : 'Off';

  document.querySelectorAll('[data-assist]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.assist === state.harmonicAssist);
  });

  dom.gateSlider.value = String(state.gateDb);
  dom.gateValueText.textContent = `${state.gateDb} dB`;
  if (dom.gateMarker) {
    const pct = clamp(((state.gateDb + 60) / 45) * 100, 0, 100);
    dom.gateMarker.style.left = `${pct.toFixed(1)}%`;
  }

  document.querySelectorAll('[data-median]').forEach((btn) => {
    btn.classList.toggle('active', parseInt(btn.dataset.median, 10) === state.medianWindow);
  });

  dom.targetIdleInput.value = String(state.targetIdle);
  dom.targetTolInput.value = String(state.targetTol);

  updatePresetUI();
  updateTargetZoneUI();
  updateCalibrationUI();

  if (!window.isSecureContext) {
    showError(
      'Insecure Origin Detected',
      'Microphone access requires HTTPS (such as GitHub Pages) or localhost. Please open this page over https:// before starting.'
    );
  }
}

function setupPWA() {
  // Register offline Service Worker with relative scope for GitHub Pages subpaths
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        // Ignore registration errors in unsupported environments
      });
    });
  }

  // Offline / Online indicator
  const syncOfflineBanner = () => {
    if (dom.offlineBanner) {
      dom.offlineBanner.hidden = navigator.onLine !== false;
    }
  };
  window.addEventListener('online', syncOfflineBanner);
  window.addEventListener('offline', syncOfflineBanner);
  syncOfflineBanner();

  // In-app Install Prompt (Android Chrome + iOS Safari guide)
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  if (isStandalone || !dom.installAppBtn) return;

  let deferredPrompt = null;
  const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

  if (isIOS) {
    dom.installAppBtn.hidden = false;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    dom.installAppBtn.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    dom.installAppBtn.hidden = true;
  });

  dom.installAppBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        deferredPrompt = null;
        dom.installAppBtn.hidden = true;
      }
    } else if (isIOS && dom.iosInstallModal) {
      dom.iosInstallModal.hidden = false;
      dom.closeIosInstallBtn.focus();
    }
  });

  if (dom.iosInstallModal && dom.closeIosInstallBtn) {
    const closeIosModal = () => {
      dom.iosInstallModal.hidden = true;
      dom.installAppBtn.focus();
    };
    dom.closeIosInstallBtn.addEventListener('click', closeIosModal);
    dom.iosInstallModal.addEventListener('click', (e) => {
      if (e.target === dom.iosInstallModal) closeIosModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !dom.iosInstallModal.hidden) {
        closeIosModal();
      }
    });
  }
}

function init() {
  loadSettings();
  buildDialTicks();
  setupScopeCanvas();
  hydrateControlsFromState();
  bindEvents();
  setupPWA();
}

init();
