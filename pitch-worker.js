// YIN mit Oktavprüfung und Median, übertragen aus Ton/PitchDetector.swift.
const threshold = 0.15, minClarity = 0.65, octaveRatio = 0.3, octaveFloor = 0.05, octaveMinFrequency = 72, 
  silenceRMS = 0.0002;   // −74 dB: iPhone-Mikrofone liefern im Browser ohne Echounterdrückung sehr kleine Pegel
// Verlauf: Springt die Messung auf ein Vielfaches (Oberton, Oktave darunter) der Tonhöhe der letzten halben
// Sekunde und passt diese fast genauso gut, gilt weiter die bisherige – höchstens holdMax Messungen lang,
// damit echte Sprünge (etwa eine Oktave) nur kurz verzögert werden.
const jump = 4.5, nearRef = 1.5, worseBy = 0.2, worstCmnd = 0.5, holdMax = 10, history = 25;
const RATIOS = [1 / 4, 1 / 3, 1 / 2, 2, 3, 4];
let past = [], frame = 0, held = 0;
let sampleRate, tauMin, tauMax, size, length, diff, cmnd, buffer, filled, recent;

function setup(rate) {
  sampleRate = rate;
  tauMin = Math.max(2, Math.floor(rate / 1100)); tauMax = Math.ceil(rate / 55);
  size = Math.max(1024, 2 * tauMax); length = size + tauMax + 1;
  past = []; frame = 0; held = 0;
  diff = new Float32Array(tauMax + 2); cmnd = new Float32Array(tauMax + 2).fill(1);
  buffer = new Float32Array(length); filled = 0; recent = [];
}

const midiOf = tau => 69 + 12 * Math.log2(sampleRate / tau / 440);

/** Bisherige Tonhöhe statt eines Vielfachen davon, siehe oben. */
function followHistory(estimate) {
  const recent = past.filter(p => frame - p.frame <= history).map(p => p.midi);
  if (recent.length < 5) { held = 0; return estimate; }
  const ref = [...recent].sort((a, b) => a - b)[recent.length >> 1];
  if (Math.abs(midiOf(estimate) - ref) <= jump) { held = 0; return estimate; }
  let best = -1;
  for (const r of RATIOS) {
    const lo = Math.max(tauMin, Math.floor(estimate * r * 0.97)), hi = Math.min(tauMax - 1, Math.ceil(estimate * r * 1.03));
    for (let t = lo; t <= hi; t++)
      if (Math.abs(midiOf(t) - ref) <= nearRef && (best < 0 || cmnd[t] < cmnd[best])) best = t;
  }
  if (best < 0 || cmnd[best] > Math.min(worstCmnd, cmnd[estimate] + worseBy)) { held = 0; return estimate; }
  // Zu lange festgehalten: Der Sprung ist echt (oder der Verlauf selbst war falsch), Verlauf neu aufbauen
  if (held >= holdMax) { held = 0; past = []; return estimate; }
  // lokales Minimum suchen
  while (best > tauMin && cmnd[best - 1] < cmnd[best]) best--;
  while (best + 1 < tauMax && cmnd[best + 1] < cmnd[best]) best++;
  held++;
  return best;
}

function detect(x) {
  let e0 = 0;
  for (let j = 0; j < size; j++) e0 += x[j] * x[j];
  if (!(e0 > 0)) return null;
  let eTau = e0, running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    const out = x[tau - 1], inn = x[tau + size - 1];
    eTau += inn * inn - out * out;
    let r = 0;
    for (let j = 0; j < size; j++) r += x[j] * x[j + tau];
    diff[tau] = Math.max(0, e0 + eTau - 2 * r);
    running += diff[tau];
    cmnd[tau] = running > 0 ? diff[tau] * tau / running : 1;
  }
  let estimate = -1;
  for (let tau = tauMin; tau < tauMax; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 < tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
      estimate = tau; break;
    }
  }
  if (estimate < 0) { estimate = tauMin; for (let t = tauMin; t < tauMax; t++) if (cmnd[t] < cmnd[estimate]) estimate = t; }
  while (cmnd[estimate] > octaveFloor) {
    let best = -1;
    for (const m of [2, 3]) {
      const lo = Math.floor(estimate * (m - 0.06));
      const hi = Math.min(tauMax, Math.floor(estimate * (m + 0.06)) + 1, Math.floor(sampleRate / octaveMinFrequency));
      if (lo >= hi) continue;
      for (let t = lo; t <= hi; t++) if (best < 0 || cmnd[t] < cmnd[best]) best = t;
    }
    if (best <= 0 || cmnd[best] >= octaveRatio * cmnd[estimate]) break;
    estimate = best;
  }
  estimate = followHistory(estimate);
  if (1 - cmnd[estimate] < minClarity) return null;
  let refined = estimate;
  if (estimate > 1 && estimate < tauMax) {
    const a = cmnd[estimate - 1], b = cmnd[estimate], c = cmnd[estimate + 1], d = a + c - 2 * b;
    if (Math.abs(d) > 1e-9 && Math.abs((a - c) / (2 * d)) <= 1) refined += (a - c) / (2 * d);
  }
  return sampleRate / refined;
}

onmessage = ({ data }) => {
  if (data.sampleRate) return setup(data.sampleRate);
  const x = data.samples;
  buffer.copyWithin(0, x.length); buffer.set(x, length - x.length);
  filled = Math.min(length, filled + x.length);
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
  const level = Math.sqrt(sum / x.length);
  if (filled < length) return;
  sum = 0;
  for (let i = 0; i < length; i++) sum += buffer[i] * buffer[i];
  const t0 = performance.now();
  const silent = Math.sqrt(sum / length) < silenceRMS;
  frame++;
  let frequency = silent ? null : detect(buffer);
  if (frequency) { past.push({ frame, midi: 69 + 12 * Math.log2(frequency / 440) }); if (past.length > history) past.shift(); }
  const cost = performance.now() - t0;
  if (frequency) {
    recent.push(frequency); if (recent.length > 5) recent.shift();
    frequency = [...recent].sort((a, b) => a - b)[recent.length >> 1];
  } else recent = [];
  // Fenstermitte und Median-Verzögerung (2 Schritte) abziehen
  postMessage({ time: data.endTime - length / 2 / sampleRate - 2 * x.length / sampleRate, frequency, level, silent, cost });
};
