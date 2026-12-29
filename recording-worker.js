// Zuordnung einer Chor-Aufnahme zu den Noten, übertragen aus Ton/Score/RecordingSync.swift
// (RecordingFeatures.analyze und RecordingAligner.align, ohne feste Punkte).
// Der Worker merkt sich die Merkmale der Aufnahme, Neu-Zuordnen (nach dem Verschieben eines Strichs) geht dann schnell.
// { type: 'analyze', mono: Float32Array (22 050 Hz) } → { envelope (100/s), duration, tuningCents }
// { type: 'align', notes: [{ start, end, midi }] (s laut Noten), bars: [s], total: s, anchors: { Takt: s }, kept: [von, bis] | null }
//   → { audioTimes: [s je Taktanfang + Stückende], tuningCents, manual: [Takte] }

const SR = 22050, CHROMA_RATE = 10, FLUX_RATE = 100;

// ---------- FFT (radix 2, reell über komplex) ----------
const fftCache = new Map();
function fftSetup(n) {
  if (fftCache.has(n)) return fftCache.get(n);
  const levels = Math.log2(n), rev = new Uint32Array(n), cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b); rev[i] = r; }
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
  const s = { rev, cos, sin, re: new Float64Array(n), im: new Float64Array(n) };
  fftCache.set(n, s);
  return s;
}
/** Beträge der reellen FFT wie numpy.fft.rfft (ohne Skalierung), die ersten `count` Werte nach `out`. */
function magnitudes(input, out, count) {
  const n = input.length, { rev, cos, sin, re, im } = fftSetup(n);
  for (let i = 0; i < n; i++) { re[rev[i]] = input[i]; im[rev[i]] = 0; }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half, tr = re[b] * cos[k] - im[b] * sin[k], ti = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
  for (let i = 0; i < count; i++) out[i] = Math.hypot(re[i], im[i]);
}
const hann = n => Float64Array.from({ length: n }, (_, i) => 0.5 * (1 - Math.cos(2 * Math.PI * i / n)));
function windowed(x, start, w, out) {
  const n = out.length;
  for (let i = 0; i < n; i++) { const k = start + i; out[i] = k >= 0 && k < x.length ? x[k] * w[i] : 0; }
}
const roundAway = v => Math.sign(v) * Math.round(Math.abs(v));   // wie Swift .rounded()
const mod = (a, b) => ((a % b) + b) % b;

// ---------- Merkmale ----------
function analyze(x) {
  const count = x.length, duration = count / SR;
  const win = 8192, hop = Math.floor(SR / CHROMA_RATE), frames = Math.floor(count / hop);
  const binHz = SR / win, maxBin = Math.floor(2000 / binHz) + 1;
  const spectra = new Float32Array(frames * maxBin), rms = new Float32Array(frames);
  const w = hann(win), frame = new Float64Array(win), mags = new Float64Array(maxBin);
  for (let f = 0; f < frames; f++) {
    const center = f * hop;
    windowed(x, center - win / 2, w, frame);
    magnitudes(frame, mags, maxBin);
    spectra.set(mags, f * maxBin);
    const len = Math.min(hop, count - center);
    let r = 0; for (let i = 0; i < len; i++) r += x[center + i] ** 2;
    rms[f] = Math.sqrt(r / len);
  }
  // Stimmung: Energie je Cent-Lage (mod 100), Kreismittel
  let re = 0, im = 0;
  for (let b = 1; b < maxBin; b++) {
    const hz = b * binHz;
    if (hz <= 80 || hz >= 2000) continue;
    let energy = 0; for (let f = 0; f < frames; f++) energy += spectra[f * maxBin + b] ** 2;
    const k = mod(roundAway(1200 * Math.log2(hz / 440)), 100);
    re += energy * Math.cos(2 * Math.PI * k / 100); im += energy * Math.sin(2 * Math.PI * k / 100);
  }
  let tuning = Math.atan2(im, re) / (2 * Math.PI) * 100;
  if (tuning > 50) tuning -= 100;
  // Chroma: log1p(100 · Betrag / Spitze) je Tonklasse, 55 … 1800 Hz
  let peak = 0; for (const v of spectra) if (v > peak) peak = v;
  peak = Math.max(peak, 1e-9);
  const pitchClass = new Int8Array(maxBin).fill(-1);
  let lowBin = maxBin, highBin = 0;
  for (let b = 1; b < maxBin; b++) {
    const hz = b * binHz;
    if (hz <= 55 || hz >= 1800) continue;
    pitchClass[b] = mod(roundAway(69 + 12 * Math.log2(hz / 440) - tuning / 100) % 12, 12);
    lowBin = Math.min(lowBin, b); highBin = Math.max(highBin, b);
  }
  const chroma = [];
  for (let f = 0; f < frames; f++) {
    const c = new Float32Array(12), row = f * maxBin;
    for (let b = lowBin; b <= Math.max(lowBin, highBin); b++) if (pitchClass[b] >= 0) c[pitchClass[b]] += Math.log1p(spectra[row + b] * 100 / peak);
    chroma.push(c);
  }
  // Einsätze (Spektralfluss) und Lautstärkekurve, 100 Bilder/s
  const fwin = 2048, fhop = Math.floor(SR / FLUX_RATE), bands = 400, fframes = Math.floor(count / fhop) + 1;
  const fw = hann(fwin), fframe = new Float64Array(fwin), fm = new Float64Array(bands);
  const flux = new Float32Array(fframes), envelope = new Float32Array(fframes);
  let previous = new Float64Array(bands), current = new Float64Array(bands);
  for (let f = 0; f < fframes; f++) {
    windowed(x, f * fhop - fwin / 2, fw, fframe);
    magnitudes(fframe, fm, bands);
    for (let i = 0; i < bands; i++) current[i] = Math.log1p(fm[i] * 1000);
    if (f > 0) { let sum = 0; for (let i = 0; i < bands; i++) sum += Math.max(0, current[i] - previous[i]); flux[f] = sum; }
    [previous, current] = [current, previous];
    const lo = Math.max(0, f * fhop), hi = Math.min(count, f * fhop + fhop);
    let m = 0; for (let i = lo; i < hi; i++) m = Math.max(m, Math.abs(x[i]));
    envelope[f] = m;
  }
  const prefix = new Float64Array(fframes + 1);
  for (let i = 0; i < fframes; i++) prefix[i + 1] = prefix[i] + flux[i];
  const onsets = new Float32Array(fframes);
  for (let i = 0; i < fframes; i++) {
    const a = Math.max(0, i - 25), b = Math.min(fframes, i + 25);
    onsets[i] = Math.max(0, flux[i] - (prefix[b] - prefix[a]) / 50);
  }
  let mean = 0; for (const v of onsets) mean += v; mean /= fframes;
  let sd = 0; for (const v of onsets) sd += (v - mean) ** 2; sd = Math.sqrt(sd / fframes);
  if (sd > 0) for (let i = 0; i < fframes; i++) onsets[i] /= sd;
  return { chroma, rms, onsets, envelope, tuningCents: tuning, duration };
}

/** Außerhalb von `kept` (abgeschnitten) gilt die Aufnahme als still. */
function masked(f, [lo, hi]) {
  const inside = t => t >= lo && t <= hi;
  return { ...f, rms: f.rms.map((v, i) => inside(i / CHROMA_RATE) ? v : 0), onsets: f.onsets.map((v, i) => inside(i / FLUX_RATE) ? v : 0) };
}

// ---------- Zuordnung ----------
// anchors: von Hand festgelegte Taktanfänge (Takt-Index → Zeit in der Aufnahme); die Zuordnung führt durch diese Punkte.
function align(score, features, anchors = {}) {
  let scale = 1, sync = alignAt(score, features, scale, anchors);
  for (let k = 0; k < 2; k++) {
    const ratio = tempoRatio(sync, score, scale);
    if (ratio == null || Math.abs(ratio - 1) <= 0.02) break;
    scale = Math.min(2, Math.max(0.5, scale * ratio));
    sync = alignAt(score, features, scale, anchors);
  }
  return { ...sync, manual: Object.keys(anchors).map(Number).sort((a, b) => a - b) };
}
function tempoRatio(sync, score, scale) {
  const s = [...score.bars, score.total], K = s.length - 1;
  if (K < 6 || sync.audioTimes.length !== s.length) return null;
  const a = Math.floor(K * 0.15), b = Math.floor(K * 0.85), span = (s[b] - s[a]) * scale;
  return span > 1 ? (sync.audioTimes[b] - sync.audioTimes[a]) / span : null;
}
const median = v => { const s = [...v].sort((a, b) => a - b); return !s.length ? 0 : s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

function alignAt(score, features, scale, anchors) {
  const rate = CHROMA_RATE, total = score.total * scale, audio = features.chroma, n = audio.length;
  const m = Math.ceil(total * rate) + 1;
  // Noten als Tonklassen-Profil (mit Obertönen)
  const notesChroma = Array.from({ length: m }, () => new Float32Array(12));
  const starts = new Set();
  for (const note of score.notes) {
    const s = note.start * scale, e = note.end * scale;
    starts.add(roundAway(s * 100) / 100);
    const a = Math.floor(s * rate), b = Math.max(a + 1, Math.floor(e * rate));
    for (const [h, w] of [[0, 1], [12, 0.5], [19, 0.33], [24, 0.25]]) for (let j = a; j < Math.min(b, m); j++) notesChroma[j][(note.midi + h) % 12] += w;
  }
  const noteStarts = [...starts].sort((a, b) => a - b);
  if (n <= 2 || m <= 2) return linear(score, features.tuningCents);
  const normalized = v => { let l = 0; for (const x of v) l += x * x; l = Math.sqrt(l); return l > 1e-9 ? v.map(x => x / l) : v; };
  const A = audio.map(normalized), S = notesChroma.map(normalized);
  let maxRms = 0; for (const v of features.rms) maxRms = Math.max(maxRms, v);
  const quiet = maxRms * 0.01, audioSilent = Array.from(features.rms, v => v < quiet || v === 0);
  const scoreSilent = notesChroma.map(c => c.every(v => v === 0));
  const flatS = new Float32Array(m * 12); S.forEach((c, j) => flatS.set(c, j * 12));
  const silentRow = Float32Array.from(scoreSilent, s => s ? 0 : 0.7);
  // Feste Punkte: vor einem solchen Punkt der Aufnahme darf der Weg nicht hinter den Takt in den Noten, danach nicht davor
  const measureStarts = [...score.bars, score.total];
  const anchorFrames = Object.entries(anchors).flatMap(([k, t]) => {
    k = +k; if (k < 0 || k >= measureStarts.length) return [];
    const i = roundAway(t * rate), j = roundAway(measureStarts[k] * scale * rate);
    return i >= 0 && i < n && j >= 0 && j < m ? [{ i, j }] : [];
  });
  const blocked = 1e6;
  const costRow = (i, row) => {
    if (audioSilent[i]) row.set(silentRow);
    else {
      const a = A[i];
      for (let j = 0; j < m; j++) {
        const o = j * 12;
        let d = 0; for (let k = 0; k < 12; k++) d += flatS[o + k] * a[k];
        row[j] = scoreSilent[j] ? 0.35 : 1 - d;
      }
    }
    if (!anchorFrames.length) return;
    let low = 0, high = m - 1;
    for (const f of anchorFrames) { if (f.i < i) low = Math.max(low, f.j); if (f.i > i) high = Math.min(high, f.j); }
    for (let j = 0; j < Math.min(low, m); j++) row[j] = blocked;
    for (let j = Math.max(0, high + 1); j < m; j++) row[j] = blocked;
  };
  // DTW mit Schritten (1,1), (2,1), (1,2), Abweichung vom Tempo kostet
  const penalty = 0.6, inf = 3.4e38 / 4;
  const back = new Int8Array(n * m).fill(-1);
  let cost = new Float32Array(m), costPrev = new Float32Array(m);
  let prev2 = new Float32Array(m).fill(inf), prev = new Float32Array(m).fill(inf), cur = new Float32Array(m).fill(inf);
  const lastColumn = new Float32Array(n).fill(inf);
  let lead = 0;
  for (let i = 0; i < n; i++) {
    [costPrev, cost] = [cost, costPrev];
    costRow(i, cost);
    const row = i * m;
    cur.fill(inf);
    cur[0] = lead + cost[0]; back[row] = 3;
    if (i > 0) {
      for (let j = 1; j < m; j++) {
        const cj = cost[j];
        let best = prev[j - 1] + 2 * cj, step = 0;
        if (i >= 2) { const v = prev2[j - 1] + costPrev[j] + cj + penalty; if (v < best) { best = v; step = 1; } }
        if (j >= 2) { const v = prev[j - 2] + cost[j - 1] + cj + penalty; if (v < best) { best = v; step = 2; } }
        cur[j] = best; back[row + j] = step;
      }
    }
    lead += audioSilent[i] ? 0 : 0.5;
    lastColumn[i] = cur[m - 1];
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  let tail = 0, endRow = n - 1, endCost = inf;
  for (let i = n - 1; i >= 0; i--) { if (lastColumn[i] + tail < endCost) { endCost = lastColumn[i] + tail; endRow = i; } tail += audioSilent[i] ? 0 : 0.5; }
  const pa = [], ps = [];
  let i = endRow, j = m - 1;
  for (;;) {
    pa.push(i); ps.push(j);
    const step = back[i * m + j];
    if (j === 0 || step === 3 || step < 0) break;
    if (step === 0) { i -= 1; j -= 1; }
    else if (step === 1) { pa.push(i - 1); ps.push(j); i -= 2; j -= 1; }
    else { pa.push(i); ps.push(j - 1); i -= 1; j -= 2; }
    if (i < 0 || j < 0) break;
  }
  pa.reverse(); ps.reverse();
  const pathS = ps.map(v => v / rate), pathA = pa.map(v => v / rate);
  const measureTimes = [...score.bars.map(b => b * scale), total], K = measureTimes.length - 1;
  const audioOnPath = s => {
    let lo = 0, hi = pathS.length - 1;
    if (s <= pathS[0]) return pathA[0] + (s - pathS[0]);
    if (s >= pathS[hi]) return pathA[hi] + (s - pathS[hi]);
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pathS[mid] < s) lo = mid; else hi = mid; }
    const f = (s - pathS[lo]) / Math.max(1e-9, pathS[hi] - pathS[lo]);
    return pathA[lo] + f * (pathA[hi] - pathA[lo]);
  };
  const raw = measureTimes.map(t => audioOnPath(t) - t);
  const hasNotes = measureTimes.map((t, k) => k === K || noteStarts.some(s => s >= t && s < measureTimes[k + 1]));
  const good = hasNotes.flatMap((h, k) => h ? [k] : []);
  const coarse = new Array(K + 1).fill(0);
  for (const k of good) coarse[k] = median(good.filter(g => Math.abs(g - k) <= 4).map(g => raw[g]));
  // Feinausrichtung an den Einsätzen (± 0,15 s)
  const fine = [...coarse];
  for (const k of good) {
    if (k >= K) continue;
    const from = measureTimes[Math.max(0, k - 1)], to = measureTimes[Math.min(K, k + 2)];
    const st = noteStarts.filter(s => s >= from && s < to);
    let bestOffset = coarse[k], bestScore = -1;
    for (let step = -15; step <= 15; step++) {
      const o = coarse[k] + step / 100, v = onsetScore(st.map(s => s + o), features.onsets);
      if (v > bestScore) { bestScore = v; bestOffset = o; }
    }
    fine[k] = bestOffset;
  }
  const smooth = [...fine];
  for (const k of good) smooth[k] = median(good.filter(g => Math.abs(g - k) <= 2).map(g => fine[g]));
  const offsets = [...smooth];
  for (let k = 0; k <= K; k++) {
    if (hasNotes[k]) continue;
    const b = good.findLast(g => g < k), a = good.find(g => g > k);
    if (b != null && a != null) offsets[k] = smooth[b] + (measureTimes[k] - measureTimes[b]) / (measureTimes[a] - measureTimes[b]) * (smooth[a] - smooth[b]);
    else offsets[k] = b != null ? smooth[b] : a != null ? smooth[a] : 0;
  }
  const audioTimes = measureTimes.map((t, k) => t + offsets[k]);
  // Was die Aufnahme an den festen Punkten nicht hergibt, als gleitende Verschiebung auf die übrigen Takte verteilen
  const fixed = Object.keys(anchors).map(Number).filter(k => k >= 0 && k < audioTimes.length).sort((a, b) => a - b);
  if (fixed.length) {
    const shift = fixed.map(k => anchors[k] - audioTimes[k]);
    for (let k = 0; k < audioTimes.length; k++) {
      const after = fixed.findIndex(f => f >= k);
      let d;
      if (after < 0) d = shift.at(-1);
      else if (after === 0) d = shift[0];
      else {
        const k0 = fixed[after - 1], k1 = fixed[after];
        d = shift[after - 1] + (measureTimes[k] - measureTimes[k0]) / Math.max(1e-9, measureTimes[k1] - measureTimes[k0]) * (shift[after] - shift[after - 1]);
      }
      audioTimes[k] += d;
    }
    for (const k of fixed) audioTimes[k] = anchors[k];
  }
  for (let k = 1; k < audioTimes.length; k++) if (audioTimes[k] <= audioTimes[k - 1] + 0.05 && anchors[k] == null) audioTimes[k] = audioTimes[k - 1] + 0.05;
  for (let k = audioTimes.length - 2; k >= 0; k--) if (audioTimes[k] >= audioTimes[k + 1] - 0.05 && anchors[k] == null) audioTimes[k] = audioTimes[k + 1] - 0.05;
  return { audioTimes, tuningCents: features.tuningCents };
}
function onsetScore(times, onsets) {
  let sum = 0, count = 0;
  for (const t of times) {
    const idx = roundAway(t * FLUX_RATE);
    if (idx <= 3 || idx >= onsets.length - 4) continue;
    let best = 0; for (let d = -2; d <= 2; d++) best = Math.max(best, onsets[idx + d]);
    sum += best; count++;
  }
  return count ? sum / count : 0;
}
function linear(score, tuningCents) { return { audioTimes: [...score.bars, score.total], tuningCents }; }

let features = null;
self.onmessage = ({ data }) => {
  try {
    const t0 = performance.now();
    if (data.type === 'analyze') {
      features = analyze(data.mono);
      self.postMessage({ envelope: features.envelope, duration: features.duration, tuningCents: features.tuningCents, ms: Math.round(performance.now() - t0) });
    } else {
      const f = data.kept ? masked(features, data.kept) : features;
      self.postMessage({ ...align(data, f, data.anchors ?? {}), ms: Math.round(performance.now() - t0) });
    }
  } catch (e) { self.postMessage({ error: e.message }); }
};
