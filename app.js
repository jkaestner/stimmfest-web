import { loadScore, demoScore } from './score.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = m => NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
const toMidi = f => 69 + 12 * Math.log2(f / 440);

let score, own = 0, ctx, bus, out, callSink, callPlayer, wave, stream, source, capture, worker;
let playing = null;            // { at: AudioContext-Zeit, from: Stelle im Stück, rate }
let position = 0, next = [], timer, curve = [], lastFrame = null, fresh = false, rawTap = null, busy = false;
const roundTrip = {};          // gemessene Gesamtverzögerung je Modus, Sekunden
const listeners = new Set();

// ---------- Protokoll ----------
function log(message) {
  $('log').textContent += `${new Date().toLocaleTimeString('de-DE')}  ${message}\n`;
}
function fail(error) {
  const known = { NotAllowedError: 'Mikrofon nicht erlaubt. Bitte in den Website-Einstellungen freigeben.', NotFoundError: 'Kein Mikrofon gefunden.' };
  $('error').textContent = known[error.name] ?? error.message;
  log(`FEHLER ${error.name}: ${error.message}`);
}
const guarded = f => async (...args) => { $('error').textContent = ''; try { await f(...args); } catch (e) { fail(e); } };
const dB = x => Math.round(20 * Math.log10(x + 1e-9));
const ms = s => Number.isFinite(s) ? `${Math.round(s * 1000)} ms` : 'unbekannt';

// ---------- Audio ----------
async function ensureAudio() {
  if (!ctx) {
    sessionType();
    ctx = new AudioContext({ latencyHint: 'interactive' });
    // Obertonreich, damit auch Basstöne über kleine Lautsprecher hörbar sind
    const real = new Float32Array(13), imag = Float32Array.from(real, (_, i) => i ? 1 / i : 0);
    wave = ctx.createPeriodicWave(real, imag);
    ctx.onstatechange = () => log(`Audio-Zustand: ${ctx.state}`);
  }
  if (ctx.state !== 'running') await ctx.resume();
  await (pianoReady ??= loadPiano());
}

// Klaviertöne (FluidR3, MIT-Lizenz), benannt nach der MIDI-Nummer; dazwischen wird umgestimmt
const ROOTS = [38, 42, 46, 50, 54, 58, 62, 66, 70, 74, 78, 84];
const pianoFiles = ROOTS.map(r => fetch(`klavier/${r}.m4a`).then(a => a.ok ? a.arrayBuffer() : Promise.reject(new Error(`HTTP ${a.status}`))));
pianoFiles.forEach(p => p.catch(() => {}));
let piano = null, pianoReady = null;
async function loadPiano() {
  try {
    piano = await Promise.all(pianoFiles.map(async (file, i) => {
      const buffer = await ctx.decodeAudioData(await file), x = buffer.getChannelData(0);
      let peak = 0; for (const v of x) peak = Math.max(peak, Math.abs(v));
      // Vorlauf des Audioformats überspringen (je Browser verschieden lang)
      return { root: ROOTS[i], buffer, skip: Math.max(0, x.findIndex(v => Math.abs(v) > 0.02 * peak) / buffer.sampleRate - 0.001) };
    }));
    log('Klang: Klavier');
  } catch (e) { piano = null; log(`Klavierklang nicht geladen (${e.message}), Ersatzton`); }
}

/**
 * Wählt den Ausgang. iOS senkt bei Echounterdrückung „anderen“ Ton ab, sobald jemand singt. Versuch: Ton als
 * MediaStream abspielen wie die Gegenseite eines Telefonats, dann zählt er hoffentlich nicht als „anderer“ Ton.
 */
async function route() {
  if (!ctx) return;
  const call = !!stream && $('ec').checked && $('call').checked;
  if (call && !callSink) {
    callSink = ctx.createMediaStreamDestination();
    callPlayer = new Audio(); callPlayer.srcObject = callSink.stream;
  }
  if (call) await callPlayer.play(); else callPlayer?.pause();
  const target = call ? callSink : ctx.destination;
  if (target !== out) log(`Ausgabe: ${call ? 'Telefonkanal' : 'normal'}`);
  out = target;
  if (playing) { bus.disconnect(); bus.connect(out); }
}

/**
 * iOS-Audiositzung: Ohne Mikrofon „playback“ (Lautsprecher, auch bei Stummschalter). Mit Mikrofon „auto“: Bei
 * „play-and-record“ kommt der Ton aus der Hörmuschel, die Basstöne praktisch nicht wiedergibt (am iPhone gemessen).
 */
function sessionType() {
  if (navigator.audioSession) navigator.audioSession.type = stream ? 'auto' : 'playback';
}

async function startMic() {
  take = null; $('save').disabled = true;
  if (!navigator.mediaDevices) throw new Error('Mikrofon braucht eine HTTPS-Adresse.');
  stopMic();
  if (navigator.audioSession) navigator.audioSession.type = 'auto';
  const open = deviceId => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: $('ec').checked, noiseSuppression: false, autoGainControl: false, ...(deviceId && { deviceId: { exact: deviceId } }) } });
  const choice = $('input').value;
  stream = await open(choice);
  // Gerätenamen gibt es erst nach der Erlaubnis
  const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId);
  $('input').replaceChildren(new Option('automatisch', ''), ...inputs.map(d => new Option(d.label, d.deviceId)));
  $('input').value = inputs.some(d => d.deviceId === choice) ? choice : '';
  await ensureAudio();
  if (!worker) {
    await ctx.audioWorklet.addModule('capture-worklet.js');
    worker = new Worker('pitch-worker.js');
    worker.onmessage = ({ data }) => onFrame(data);
    worker.onerror = e => fail(new Error(`Tonerkennung: ${e.message}`));
  }
  worker.postMessage({ sampleRate: ctx.sampleRate });
  source = ctx.createMediaStreamSource(stream);
  capture = new AudioWorkletNode(ctx, 'capture', { channelCount: 1, channelCountMode: 'explicit' });
  capture.port.onmessage = ({ data }) => {
    if (rawTap) rawTap.push({ samples: data.samples.slice(), endTime: data.endTime });
    record(data);
    worker.postMessage(data, [data.samples.buffer]);
  };
  source.connect(capture).connect(ctx.destination);   // gibt nur Stille aus, hält den Knoten aber am Laufen
  const track = stream.getAudioTracks()[0], s = track.getSettings();
  track.onended = () => log('Mikrofon wurde vom System beendet');
  track.onmute = () => log('Mikrofon vom System stumm geschaltet');
  track.onunmute = () => log('Mikrofon wieder aktiv');
  log(`Mikrofon an: „${track.label}“, Echounterdrückung ${s.echoCancellation}, Rauschunterdrückung ${s.noiseSuppression}, ${ctx.sampleRate} Hz`);
  log(`Vom Browser gemeldet: baseLatency ${ms(ctx.baseLatency)}, outputLatency ${ms(ctx.outputLatency)}`);
  $('mic').textContent = 'Mikrofon ausschalten';
  $('ecHint').hidden = $('ec').checked;
  await route();
}
function stopMic() {
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  source?.disconnect(); capture?.disconnect();
  stream = source = capture = null; lastFrame = null;
  sessionType();
  $('mic').textContent = 'Mikrofon einschalten';
  $('ecHint').hidden = true;
}

// ---------- Wiedergabe ----------
const extraDelay = () => $('extra').value / 1000;   // Bluetooth-Kopfhörer: meldet der Browser nicht
const outputDelay = () => (ctx?.outputLatency || ctx?.baseLatency || 0) + extraDelay();
const modeKey = () => $('ec').checked ? 'mit' : 'ohne';
const totalDelay = () => (roundTrip[modeKey()] ?? roundTrip.ohne ?? outputDelay() - extraDelay() + 0.03) + extraDelay();
const positionAt = t => playing ? playing.from + (t - playing.at) * playing.rate : position;

let starting = false;
async function play(from = position) {
  // Erster Start lädt die Klaviertöne (am iPhone etwa 1 s): währenddessen sperren, sonst liefen bei
  // erneutem Tippen zwei Wiedergaben gegeneinander versetzt
  if (starting || playing) return;
  starting = true; $('play').disabled = true;
  const t0 = performance.now();
  if (!piano) $('live').textContent = 'Klavierklang wird geladen …';
  try { await ensureAudio(); await route(); } finally { starting = false; $('play').disabled = false; }
  const waited = performance.now() - t0;
  log(`Start bei ${from.toFixed(1)} s${waited > 300 ? ` nach ${(waited / 1000).toFixed(1)} s Laden` : ''}: Mikrofon ${stream ? `an, Echounterdrückung ${$('ec').checked ? 'an' : 'aus'}` : 'aus'}, Ausgleich ${$('extra').value} ms, outputLatency ${ms(ctx.outputLatency)}, ${ctx.sampleRate} Hz`);
  const clock = { audio: ctx.currentTime, wall: performance.now() };
  setTimeout(() => {   // läuft die Audio-Uhr mit?
    if (!playing) return;
    const audio = ctx.currentTime - clock.audio, wall = (performance.now() - clock.wall) / 1000;
    if (Math.abs(audio - wall) > 0.1) log(`Audio-Uhr: ${audio.toFixed(2)} s in ${wall.toFixed(2)} s (${ctx.state})`);
  }, 2000);
  if (from >= score.duration - 0.05) from = 0;
  // Reserve gegen Übersteuern, wenn mehrere Stimmen zugleich anschlagen
  bus = ctx.createGain(); bus.gain.value = Math.min(0.7, 1.5 / (1 + (score.voices.length - 1) * $('others').value / 100));
  bus.connect(out);
  playing = { at: ctx.currentTime + 0.15, from, rate: $('tempo').value / 100 };
  next = score.voices.map(v => v.notes.findIndex(n => n.end > from + 0.02));
  curve = curve.filter(p => p.position < from);
  schedule();
  timer = setInterval(schedule, 250);
  $('play').textContent = 'Pause';
}
function schedule() {
  const horizon = positionAt(ctx.currentTime + 2);
  score.voices.forEach((voice, v) => {
    while (next[v] >= 0 && next[v] < voice.notes.length && voice.notes[next[v]].start < horizon) {
      const n = voice.notes[next[v]++];
      const at = playing.at + (Math.max(n.start, playing.from) - playing.from) / playing.rate;
      const end = playing.at + (n.end - playing.from) / playing.rate;
      const volume = v === own ? 0.22 : 0.22 * $('others').value / 100;
      if (volume > 0) tone(n.midi, Math.max(at, ctx.currentTime), end, volume);
    }
  });
  if (positionAt(ctx.currentTime - outputDelay()) > score.duration) { pause(); position = 0; }
}
function tone(midi, at, end, volume) {
  if (end - at < 0.03) return;
  const g = ctx.createGain();
  if (piano) {
    const s = piano.find(p => p.root >= midi) ?? piano.at(-1), b = ctx.createBufferSource(), level = volume * 3;
    b.buffer = s.buffer; b.playbackRate.value = 2 ** ((midi - s.root) / 12);
    g.gain.setValueAtTime(level, at); g.gain.setValueAtTime(level, Math.max(at, end - 0.02)); g.gain.linearRampToValueAtTime(0, end + 0.08);
    b.connect(g).connect(bus); b.start(at, s.skip); b.stop(end + 0.09);
    b.onended = () => g.disconnect();
    return;
  }
  const o = ctx.createOscillator();
  o.setPeriodicWave(wave); o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(volume, at + 0.015);
  g.gain.setValueAtTime(volume, Math.max(at + 0.015, end - 0.05)); g.gain.linearRampToValueAtTime(0, end);
  o.connect(g).connect(bus); o.start(at); o.stop(end + 0.01);
  o.onended = () => g.disconnect();
}
function pause() {
  if (!playing) return;
  position = Math.min(score.duration, Math.max(0, positionAt(ctx.currentTime - outputDelay())));
  clearInterval(timer); playing = null;
  const old = bus; old.gain.setTargetAtTime(0, ctx.currentTime, 0.01); setTimeout(() => old.disconnect(), 100);
  $('play').textContent = 'Start';
  const rated = curve.filter(p => p.cents != null);
  if (fresh && rated.length > 25 && !busy) {
    fresh = false;
    report(rated);
  }
}

const noteAt = (voice, p) => score.voices[voice].notes.find(n => n.start <= p && p < n.end);

/** Auswertung des letzten Durchgangs, soll zeigen, woher falsche Töne kommen. */
function report(rated) {
  const percent = (n, of) => `${Math.round(100 * n / Math.max(1, of))} %`;
  const onNote = curve.filter(p => p.target), good = rated.filter(p => Math.abs(p.cents) <= 60), wrong = rated.filter(p => Math.abs(p.cents) > 60);
  log(`Mitsingen (${modeKey()} Echounterdrückung, ${out === ctx.destination ? 'normal' : 'Telefonkanal'}): ${percent(good.length, rated.length)} von ${rated.length} Messungen auf ±60 Cent, mittlere Abweichung ${Math.round(median(rated.map(p => p.cents)))} Cent`);
  const bins = {};
  for (const p of rated) { const k = Math.round(p.cents / 100); bins[k] = (bins[k] ?? 0) + 1; }
  log(`  Abweichung in Halbtönen: ${Object.entries(bins).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k > 0 ? '+' : ''}${k}: ${percent(n, rated.length)}`).join(', ')}`);
  const others = wrong.filter(p => score.voices.some((_, v) => { const n = v !== own && noteAt(v, p.position); return n && Math.abs(p.midi - n.midi) <= 0.6; }));
  log(`  falsche Messungen auf dem Ton einer anderen Stimme: ${percent(others.length, wrong.length)}; Pegel richtig ${good.length ? dB(median(good.map(p => p.level))) : '–'} dB, falsch ${wrong.length ? dB(median(wrong.map(p => p.level))) : '–'} dB`);
  // Passt die Kurve besser, wenn man sie zeitlich verschiebt?
  let best = { hits: -1 };
  for (let k = -6; k <= 16; k++) {
    const shift = k * 0.05;
    const hits = rated.filter(p => { const n = noteAt(own, p.position - shift * p.rate); return n && Math.abs(p.midi - n.midi) <= 0.6; }).length;
    if (hits > best.hits || (hits === best.hits && Math.abs(shift) < Math.abs(best.shift))) best = { hits, shift };
  }
  log(`  Verzögerung angesetzt ${ms(totalDelay())}; am besten passt ${best.shift >= 0 ? '+' : '−'}${Math.round(Math.abs(best.shift) * 1000)} ms zusätzlich (${percent(best.hits, rated.length)} richtig)`);
  let jumps = 0;
  for (let i = 1; i < curve.length; i++) if (curve[i].midi != null && curve[i - 1].midi != null && Math.abs(curve[i].midi - curve[i - 1].midi) > 2.5) jumps++;
  log(`  Sprünge über 2,5 Halbtöne: ${jumps}; während der Noten ${percent(onNote.filter(p => p.silent).length, onNote.length)} Stille, ${percent(onNote.filter(p => !p.silent && p.midi == null).length, onNote.length)} kein klarer Ton`);
}

// ---------- Aufnahme zur Fehlersuche ----------
// Letzter Durchgang, unbearbeitet, nur im Arbeitsspeicher. Verlässt das Gerät erst über „Aufnahme sichern“.
let take = null;
function record(data) {
  if (!playing || busy) return;
  if (!take || take.playing !== playing) {
    const begin = positionAt(data.endTime - data.samples.length / ctx.sampleRate);
    take = { playing, begin, rate: playing.rate, sampleRate: ctx.sampleRate, voice: score.voices[own].label, mode: modeKey(), delay: totalDelay(), blocks: [] };
    $('save').disabled = false;
  }
  if (take.blocks.length < 15000) take.blocks.push(data.samples.slice());   // höchstens 5 Minuten
}
/** 32-Bit-Float-WAV: Der Pegel ist teils so klein, dass 16 Bit Auflösung kosten würden. */
function wav({ blocks, sampleRate }) {
  const bytes = 4 * blocks.reduce((n, b) => n + b.length, 0), head = new DataView(new ArrayBuffer(44));
  const text = (o, s) => [...s].forEach((c, i) => head.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF'); head.setUint32(4, 36 + bytes, true); text(8, 'WAVEfmt '); head.setUint32(16, 16, true);
  head.setUint16(20, 3, true); head.setUint16(22, 1, true); head.setUint32(24, sampleRate, true); head.setUint32(28, 4 * sampleRate, true);
  head.setUint16(32, 4, true); head.setUint16(34, 32, true); text(36, 'data'); head.setUint32(40, bytes, true);
  return new Blob([head, ...blocks], { type: 'audio/wav' });
}
async function saveTake() {
  // Für die Auswertung nötige Angaben stehen im Namen
  const name = `gesang_${take.voice}_ab${take.begin.toFixed(3)}s_tempo${Math.round(take.rate * 100)}_${take.mode}EC_verz${Math.round(take.delay * 1000)}ms.wav`.replace(/[^\w.\-äöüÄÖÜß]+/g, '-');
  const file = new File([wav(take)], name, { type: 'audio/wav' });
  log(`Aufnahme: ${name}`);
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (e) { if (e.name !== 'AbortError') throw e; }
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
}

// ---------- Tonhöhe ----------
function onFrame(f) {
  listeners.forEach(l => l(f));
  if (!stream) return;
  lastFrame = f;
  if (!playing || busy) return;
  const p = positionAt(f.time - totalDelay());
  if (p < playing.from) return;
  const midi = f.frequency ? toMidi(f.frequency) : null;
  const target = noteAt(own, p);
  curve.push({ position: p, midi, cents: midi != null && target ? 100 * (midi - target.midi) : null,
    rate: playing.rate, level: f.level, silent: f.silent, target: !!target });
  fresh = true;
}

// ---------- Messungen ----------
async function measure(f) {
  if (busy) return;
  pause(); busy = true;
  const before = $('ec').checked, hadMic = !!stream;
  for (const id of ['latency', 'echo', 'play', 'mic', 'input', 'extra', 'ec', 'call', 'rewind', 'voice', 'file']) $(id).disabled = true;
  try { await f(); } finally {
    pause(); rawTap = null; busy = false; $('ec').checked = before; $('live').textContent = '';
    for (const id of ['latency', 'echo', 'play', 'mic', 'input', 'extra', 'ec', 'call', 'rewind', 'voice', 'file']) $(id).disabled = false;
    if (hadMic) await startMic(); else { stopMic(); await route(); }
  }
}

/** Kurzer Gleitton 800 → 4000 Hz. */
export function makeChirp(rate) {
  const n = Math.round(rate * 0.04), T = n / rate;
  return Float32Array.from({ length: n }, (_, i) => { const t = i / rate; return Math.sin(2 * Math.PI * (800 * t + 1600 * t * t / T)) * Math.sin(Math.PI * i / n) ** 2; });
}
/** Beste Übereinstimmung des Gleittons in x: Versatz in Samples und normierte Korrelation 0…1. */
export function findChirp(x, chirp) {
  let ec = 0, ex = 0, best = { offset: -1, match: 0 };
  for (const c of chirp) ec += c * c;
  for (let i = 0; i < chirp.length; i++) ex += x[i] * x[i];
  for (let o = 0; o + chirp.length < x.length; o++) {
    let r = 0;
    for (let i = 0; i < chirp.length; i++) r += x[o + i] * chirp[i];
    const match = Math.abs(r) / Math.sqrt(ec * Math.max(ex, 1e-9));
    if (match > best.match) best = { offset: o, match };
    ex += x[o + chirp.length] ** 2 - x[o] ** 2;
  }
  return best;
}

async function measureLatency() {
  for (const ec of [false, true]) {
    $('ec').checked = ec;
    $('live').textContent = `Verzögerung wird gemessen (${modeKey()} Echounterdrückung) …`;
    await startMic(); await sleep(800);
    const chirp = makeChirp(ctx.sampleRate), audio = ctx.createBuffer(1, chirp.length, ctx.sampleRate);
    audio.copyToChannel(chirp, 0);
    const delays = [];
    for (let k = 0; k < 6; k++) {
      rawTap = [];
      const at = ctx.currentTime + 0.1, s = ctx.createBufferSource(), g = ctx.createGain();
      g.gain.value = 0.6; s.buffer = audio; s.connect(g).connect(out); s.start(at);
      await sleep(900);
      const blocks = rawTap; rawTap = null;
      if (!blocks.length) continue;
      const x = new Float32Array(blocks.reduce((n, b) => n + b.samples.length, 0));
      let o = 0; for (const b of blocks) { x.set(b.samples, o); o += b.samples.length; }
      const begin = blocks.at(-1).endTime - x.length / ctx.sampleRate;
      const skip = Math.max(0, Math.round((at - begin) * ctx.sampleRate));
      const hit = findChirp(x.subarray(skip), chirp);
      if (hit.match > 0.35) delays.push(begin + (skip + hit.offset) / ctx.sampleRate - at);
    }
    if (delays.length >= 3) {
      roundTrip[modeKey()] = median(delays);
      log(`Gesamtverzögerung ${modeKey()} Echounterdrückung: ${ms(median(delays))} (${delays.length}/6 erkannt, Streuung ${ms(Math.max(...delays) - Math.min(...delays))}); outputLatency gemeldet ${ms(ctx.outputLatency)}`);
    } else log(`Gesamtverzögerung ${modeKey()} Echounterdrückung: nicht messbar (${delays.length}/6 erkannt)${ec ? ' – normal, wenn die Unterdrückung gut arbeitet' : ' – Lautstärke erhöhen, Kopfhörer abziehen'}`);
  }
}

async function measureEcho() {
  const collect = async seconds => {
    const frames = [], l = f => frames.push(f);
    listeners.add(l); await sleep(seconds * 1000); listeners.delete(l);
    if (!frames.length) throw new Error('Keine Daten vom Mikrofon');
    return { dB: 20 * Math.log10(Math.sqrt(frames.reduce((a, f) => a + f.level ** 2, 0) / frames.length) + 1e-9),
      pitched: Math.round(100 * frames.filter(f => f.frequency).length / frames.length), silent: Math.round(100 * frames.filter(f => f.silent).length / frames.length),
      cost: frames.reduce((a, f) => a + f.cost, 0) / Math.max(1, frames.filter(f => !f.silent).length) };
  };
  for (const ec of [false, true]) {
    $('ec').checked = ec;
    $('live').textContent = `Echo wird gemessen (${modeKey()} Echounterdrückung), bitte nicht singen …`;
    await startMic(); await sleep(800);
    const quiet = await collect(1.5);
    await play(0); await sleep(1500);           // Einschwingen der Unterdrückung abwarten
    const loud = await collect(5);
    pause(); position = 0;
    log(`Echo ${modeKey()} Echounterdrückung: Ruhe ${quiet.dB.toFixed(0)} dB, Wiedergabe ${loud.dB.toFixed(0)} dB; in ${loud.pitched} % der Zeit fälschlich ein Ton erkannt (Ruhe ${quiet.pitched} %), ${loud.silent} % unter der Stilleschwelle. Rechenzeit je Messung ${loud.cost.toFixed(1)} ms von 20 ms`);
  }
}

// ---------- Pianorolle ----------
const canvas = $('roll'), g2 = canvas.getContext('2d');
let scale = 80;   // Punkte je Sekunde
function draw() {
  requestAnimationFrame(draw);
  if (!score) return;
  const w = canvas.clientWidth, h = canvas.clientHeight, d = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) { canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); }
  g2.setTransform(d, 0, 0, d, 0, 0); g2.clearRect(0, 0, w, h);
  const style = getComputedStyle(document.body), fg = style.color, line = style.getPropertyValue('--line');
  const now = playing ? Math.max(playing.from, positionAt(ctx.currentTime - outputDelay())) : position;
  const x0 = w * 0.35, x = p => x0 + (p - now) * scale;
  let lo = Infinity, hi = -Infinity;
  for (const n of score.voices[own].notes) { lo = Math.min(lo, n.midi - 5); hi = Math.max(hi, n.midi + 8); }
  // Angehalten: auch Ausreißer der Kurve zeigen
  if (!playing) for (const p of curve) if (p.midi != null) { lo = Math.min(lo, Math.max(31, Math.floor(p.midi) - 1)); hi = Math.max(hi, Math.min(86, Math.ceil(p.midi) + 1)); }
  const row = h / (hi - lo + 1), y = m => h - (m - lo + 0.5) * row;
  g2.font = '12px system-ui'; g2.textBaseline = 'middle';
  for (const b of score.bars) if (x(b.time) > -30 && x(b.time) < w) {
    g2.fillStyle = line; g2.fillRect(x(b.time), 0, 1, h); g2.fillStyle = fg; g2.fillText(b.number, x(b.time) + 4, 9);
  }
  score.voices.forEach((v, i) => {
    g2.fillStyle = i === own ? '#2f7de1' : '#8e8e93';
    for (const n of v.notes) if (x(n.end) > 0 && x(n.start) < w) {
      g2.globalAlpha = i === own ? (n.start <= now && now < n.end ? 1 : 0.65) : 0.3;
      g2.fillRect(x(n.start), y(n.midi) - row * 0.42, Math.max(2, (n.end - n.start) * scale - 1.5), row * 0.84);
    }
  });
  g2.globalAlpha = 1;
  const color = c => c == null ? fg : Math.abs(c) <= 30 ? '#28a745' : Math.abs(c) <= 60 ? '#ff9500' : '#e02020';
  g2.lineWidth = 3; g2.lineCap = 'round';
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    if (a.midi == null || b.midi == null || b.position - a.position > 0.1 || b.position < a.position || x(b.position) < 0 || x(a.position) > w) continue;
    g2.strokeStyle = color(b.cents); g2.beginPath(); g2.moveTo(x(a.position), y(a.midi)); g2.lineTo(x(b.position), y(b.midi)); g2.stroke();
  }
  g2.fillStyle = fg; for (let m = lo; m <= hi; m++) if (row >= 13 || m % 12 === 0) g2.fillText(noteName(m), 4, y(m));
  g2.fillStyle = '#e02020'; g2.fillRect(x0 - 1, 0, 2, h);
  if (busy) return;
  if (lastFrame?.frequency) {
    const m = toMidi(lastFrame.frequency), r = Math.round(m), c = Math.round(100 * (m - r));
    $('live').textContent = `Gesungen: ${noteName(r)} ${c >= 0 ? '+' : '−'}${Math.abs(c)} Cent`;
    g2.fillStyle = fg; g2.beginPath(); g2.arc(x0, y(m), 4, 0, 7); g2.fill();
  } else $('live').textContent = stream ? 'Mikrofon hört zu' : '';
}

let drag = null;
canvas.onpointerdown = e => { if (!playing && !busy) { drag = { x: e.clientX, position }; canvas.setPointerCapture(e.pointerId); } };
canvas.onpointermove = e => { if (drag) position = Math.min(score.duration, Math.max(0, drag.position - (e.clientX - drag.x) / scale)); };
canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };

// ---------- Bedienung ----------
function show(s) {
  pause(); score = s; position = 0; curve = []; own = s.suggested;
  $('title').textContent = s.title;
  $('voice').replaceChildren(...s.voices.map((v, i) => new Option(v.label, i, false, i === own)));
  if ($('forget')) $('forget').hidden = true;
  log(`Stück „${s.title}“: ${s.voices.length} Stimmen, ${s.voices.reduce((n, v) => n + v.notes.length, 0)} Noten, ${s.bars.length} Takte, ${Math.round(s.duration)} s`);
}
const restart = () => { if (playing) { pause(); return play(); } };
$('mic').onclick = guarded(() => { if (!stream) return startMic(); stopMic(); return route(); });
$('play').onclick = guarded(() => playing ? pause() : play());
$('rewind').onclick = guarded(() => { const was = playing; pause(); position = 0; curve = []; if (was) return play(); });
$('voice').onchange = guarded(() => { own = +$('voice').value; curve = []; return restart(); });
$('tempo').oninput = () => { $('tempoText').textContent = `${$('tempo').value} %`; };
$('tempo').onchange = $('others').onchange = guarded(restart);
$('ec').onchange = guarded(() => { if (stream) return startMic(); });
$('input').onchange = guarded(() => { if (stream) return startMic(); });
$('extra').oninput = () => { $('extraText').textContent = `${$('extra').value} ms`; };
$('zoomTime').oninput = () => { scale = +$('zoomTime').value; };
$('zoomPitch').oninput = () => { canvas.style.height = `${$('zoomPitch').value}px`; };
$('save').onclick = guarded(saveTake);
$('call').onchange = guarded(route);
$('file').onchange = guarded(async () => {
  const f = $('file').files[0]; $('file').value = '';
  if (!f) return;
  $('title').textContent = `„${f.name}“ wird geladen …`;
  show(await loadScore(f));
  await library.save(f).catch(e => log(`Speichern fehlgeschlagen: ${e.message}`));
  await fillLibrary();
});
$('library').onchange = guarded(async () => {
  const name = $('library').value; $('library').value = '';
  if (!name) return;
  $('title').textContent = `„${name}“ wird geladen …`;
  show(await loadScore(await library.get(name)));
  await library.touch(name); await fillLibrary();
});
$('forget').onclick = guarded(async () => {
  if (!score.file || !confirm(`„${score.file}“ aus den gespeicherten Stücken entfernen?`)) return;
  await library.remove(score.file); await fillLibrary();
});

// ---------- Gespeicherte Stücke (IndexedDB, nur auf diesem Gerät) ----------
const library = (() => {
  const db = new Promise((ok, fail) => {
    const r = indexedDB.open('stimmfest', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('stuecke', { keyPath: 'name' });
    r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
  });
  const run = async (mode, f) => { const t = (await db).transaction('stuecke', mode), s = t.objectStore('stuecke');
    return new Promise((ok, fail) => { const r = f(s); t.oncomplete = () => ok(r?.result); t.onerror = () => fail(t.error); }); };
  return {
    // Blob als ArrayBuffer ablegen: Safari verliert Blobs in IndexedDB gelegentlich
    save: async file => { const data = await file.arrayBuffer(); return run('readwrite', s => s.put({ name: file.name, data, used: Date.now() })); },
    get: async name => { const e = await run('readonly', s => s.get(name)); return new File([e.data], e.name); },
    touch: async name => { const e = await run('readonly', s => s.get(name)); e.used = Date.now(); return run('readwrite', s => s.put(e)); },
    remove: name => run('readwrite', s => s.delete(name)),
    list: async () => (await run('readonly', s => s.getAll())).map(e => ({ name: e.name, used: e.used })).sort((a, b) => b.used - a.used),
  };
})();
async function fillLibrary() {
  const items = await library.list();
  $('library').replaceChildren(new Option(items.length ? `Gespeicherte Stücke (${items.length})` : 'Noch keine gespeicherten Stücke', ''), ...items.map(i => new Option(i.name.replace(/\.(mxl|musicxml|xml)$/i, ''), i.name)));
  $('forget').hidden = !items.some(i => i.name === score?.file);
}
$('latency').onclick = guarded(() => measure(measureLatency));
$('echo').onclick = guarded(() => measure(measureEcho));
$('copy').onclick = guarded(async () => { await navigator.clipboard.writeText($('log').textContent); $('copy').textContent = 'Kopiert'; setTimeout(() => { $('copy').textContent = 'Protokoll kopieren'; }, 1500); });

// Sperrtest: Lief die Audio-Uhr weiter, während die Seite nicht sichtbar war?
let hidden = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hidden = { wall: Date.now(), audio: ctx?.currentTime ?? 0, playing: !!playing };
  else if (hidden) {
    const wall = (Date.now() - hidden.wall) / 1000, audio = (ctx?.currentTime ?? 0) - hidden.audio;
    if (hidden.playing) log(`Im Hintergrund/gesperrt: ${wall.toFixed(1)} s, Audio lief davon ${audio.toFixed(1)} s`);
    hidden = null;
    if (playing && ctx.state !== 'running') { pause(); log('Wiedergabe war unterbrochen, bitte neu starten'); }
  }
});

log(navigator.userAgent);
log(`Als App gestartet: ${matchMedia('(display-mode: standalone)').matches ? 'ja' : 'nein'}, HTTPS: ${isSecureContext ? 'ja' : 'nein'}`);
show(demoScore());
// Zuletzt benutztes Stück wieder öffnen; Speicher als dauerhaft anmelden (sonst darf iOS ihn räumen)
(async () => {
  navigator.storage?.persist?.().then(p => log(`Dauerhafter Speicher: ${p ? 'ja' : 'nein'}`));
  const items = await library.list();
  if (items.length) { $('title').textContent = `„${items[0].name}“ wird geladen …`; show(await loadScore(await library.get(items[0].name))); }
  await fillLibrary();
})().catch(e => { log(`Gespeicherte Stücke nicht lesbar: ${e.message}`); fillLibrary().catch(() => {}); });
draw();
navigator.serviceWorker?.register('sw.js').catch(e => log(`Offline-Betrieb nicht verfügbar: ${e.message}`));
export const debug = { get curve() { return curve; }, get score() { return score; }, roundTrip, show, loadScore };
