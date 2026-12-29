// Chor-Aufnahme: Datei entschlüsseln, automatisch den Noten zuordnen, Stückzeit ↔ Aufnahme-Zeit umrechnen.
// Umrechnung wie RecordingTimeMap in Ton/Score/RecordingSync.swift.

const PLAY_RATE = 32000;   // Wiedergabe: mono, 32 kHz (4 Minuten ≈ 30 MB)
const ANALYSIS_RATE = 22050;

/** Datei → Mono-Puffer zum Abspielen. */
export async function decodeRecording(data) {
  const decoded = await new OfflineAudioContext(1, 1, PLAY_RATE).decodeAudioData(data.slice(0));
  if (decoded.numberOfChannels === 1) return decoded;
  const mono = new Float32Array(decoded.length), k = 1 / decoded.numberOfChannels;
  for (let c = 0; c < decoded.numberOfChannels; c++) { const d = decoded.getChannelData(c); for (let i = 0; i < d.length; i++) mono[i] += d[i] * k; }
  const buffer = new AudioBuffer({ length: mono.length, numberOfChannels: 1, sampleRate: decoded.sampleRate });
  buffer.copyToChannel(mono, 0);
  return buffer;
}

/** Auswertung der Aufnahme im Hintergrund (recording-worker.js); danach beliebig oft zuordnen. */
export async function createAligner(buffer) {
  const length = Math.ceil(buffer.duration * ANALYSIS_RATE);
  const off = new OfflineAudioContext(1, length, ANALYSIS_RATE), src = off.createBufferSource();
  src.buffer = buffer; src.connect(off.destination); src.start();
  const mono = (await off.startRendering()).getChannelData(0);
  const worker = new Worker('recording-worker.js');
  let chain = Promise.resolve();
  // Aufträge nacheinander, je eine Antwort
  const call = (msg, transfer = []) => {
    const run = chain.then(() => new Promise((ok, fail) => {
      worker.onmessage = e => e.data.error ? fail(new Error(e.data.error)) : ok(e.data);
      worker.onerror = e => fail(new Error(e.message || 'Zuordnung abgebrochen'));
      worker.postMessage(msg, transfer);
    }));
    chain = run.catch(() => {});
    return run;
  };
  try {
    const info = await call({ type: 'analyze', mono }, [mono.buffer]);
    return {
      envelope: info.envelope, analyzeMs: info.ms,
      /** anchors: { Takt-Index: s } fest; kept: [von, bis] (s) oder null. */
      align: async (score, { anchors = {}, kept = null } = {}) => {
        const notes = score.voices.flatMap(v => v.notes.filter(n => !n.clap).map(n => ({ start: n.start, end: n.end, midi: n.midi })));
        const r = await call({ type: 'align', notes, bars: score.bars.map(b => b.time), total: score.duration, anchors, kept });
        return { audioTimes: r.audioTimes, tuningCents: r.tuningCents, measureCount: score.bars.length, manual: r.manual, ms: r.ms };
      },
      close: () => worker.terminate(),
    };
  } catch (e) { worker.terminate(); throw e; }
}

/** Einmalige automatische Zuordnung (beim Hinzufügen). */
export async function alignRecording(buffer, score, kept = null) {
  const a = await createAligner(buffer);
  try {
    const sync = await a.align(score, { kept });
    return { ...sync, enabled: true, source: 'auto', ms: [a.analyzeMs, sync.ms] };
  } finally { a.close(); }
}

/** Passt eine Zuordnung (auch aus der App, „….abgleich.json“) zu diesen Noten? */
export const syncFits = (sync, score) => sync && sync.measureCount === score.bars.length && sync.audioTimes?.length === score.bars.length + 1;

/** Umrechnung Stückzeit ↔ Aufnahme-Zeit, stückweise linear; in Pausen der Aufnahme steht die Stückzeit still. */
export function timeMap(sync, score) {
  const merged = [];
  for (const p of [...(sync.pauses ?? [])].sort((a, b) => a.start - b.start)) {
    if (!(p.end - p.start > 0)) continue;
    const last = merged.at(-1);
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end); else merged.push({ ...p });
  }
  const removePauses = t => { let r = 0; for (const p of merged) if (p.start < t) r += Math.min(t, p.end) - p.start; return t - r; };
  const insertPauses = (c, before) => {
    let added = 0;
    for (const p of merged) { const at = p.start - added; if (c > at + 1e-9 || (!before && c >= at - 1e-9)) added += p.end - p.start; else break; }
    return c + added;
  };
  const s = [...score.bars.map(b => b.time), score.duration];
  const a = sync.audioTimes.map(removePauses);
  for (let i = 1; i < a.length; i++) if (a[i] <= a[i - 1] + 0.01) a[i] = a[i - 1] + 0.01;
  const xs = [], ys = [];
  s.forEach((x, i) => { if (!xs.length || x > xs.at(-1) + 1e-6) { xs.push(x); ys.push(a[i]); } });
  const interpolate = (t, xs, ys) => {
    if (xs.length < 2) return t + ((ys[0] ?? 0) - (xs[0] ?? 0));
    if (t <= xs[0]) return ys[0] + (t - xs[0]) * Math.min(2, Math.max(0.5, (ys[1] - ys[0]) / Math.max(xs[1] - xs[0], 1e-6)));
    if (t >= xs.at(-1)) return ys.at(-1) + (t - xs.at(-1));
    let lo = 0, hi = xs.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= t) lo = mid; else hi = mid; }
    return ys[lo] + (t - xs[lo]) / (xs[hi] - xs[lo]) * (ys[hi] - ys[lo]);
  };
  return {
    audio: (t, beforePause = false) => insertPauses(interpolate(t, xs, ys), beforePause),
    score: t => interpolate(removePauses(t), ys, xs),
  };
}

/** Das Stück in Aufnahme-Zeit: Noten, Takte, Schläge umgerechnet. Alles Weitere läuft dann unverändert. */
export function warpScore(base, sync) {
  const map = timeMap(sync, base), at = t => map.audio(t), end = t => map.audio(t, true);
  return {
    ...base, base, map,
    duration: end(base.duration),
    voices: base.voices.map(v => ({ ...v, notes: v.notes.map(n => ({ ...n, start: at(n.start), end: Math.max(at(n.start) + 0.01, end(n.end)) })) })),
    bars: base.bars.map(b => ({ ...b, time: at(b.time), end: end(b.end), clicks: b.clicks.map(c => ({ ...c, time: at(c.time) })), beats: b.beats.map(at) })),
  };
}
