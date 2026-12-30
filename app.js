import { loadScore, demoScore } from './score.js';
import { initEar } from './ear.js';
import { decodeRecording, alignRecording, createAligner, syncFits, warpScore } from './recording.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = m => NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
const toMidi = f => 69 + 12 * Math.log2(f / 440);

let score, own = 0, ctx, bus, mixOwn, mixOthers, mixClick, out, callSink, callPlayer, wave, stream, source, capture, worker;
let clickSounds, clapSound, workletCtx = null;
// Chor-Aufnahme des geöffneten Stücks: { piece, name, sync, buffer (AudioBuffer, sobald entschlüsselt), ready }.
// Ist sie eingeschaltet, ist `score` das in Aufnahme-Zeit umgerechnete Stück (score.base = Original).
let baseScore = null, rec = null, mixRec = null;
const recOn = () => !!score?.base;
const tempoRate = () => recOn() ? 1 : $('tempo').value / 100;
// Korrekturansicht „Aufnahme zuordnen“: { aligner, envelope, undo: [], selected, draft, status, token }
let syncView = null;
/** Ende der Zeitleiste: beim Zuordnen bis zum Ende der Aufnahme (Applaus abschneiden), sonst Ende der Noten. */
const endPos = () => syncView && rec?.buffer ? Math.max(score.duration, rec.buffer.duration) : score.duration;
// Wiedergabe in Abschnitten („Durchgängen“): ohne Schleife einer bis zum Ende, mit Schleife je Durchgang einer.
// playing = { rate, from, loop, segs: [{ at: AudioContext-Zeit, from, to: Stelle im Stück, … }] }
let playing = null;
let meterDb = -120, position = 0, timer, curve = [], lastFrame = null, fresh = false, rawTap = null, busy = false;
let loop = null;               // { a, b } in Sekunden, auf Taktgrenzen
const ratings = new Map();     // Note der eigenen Stimme → { rating: 'good'|'close'|'off'|'none', cents }
let lastSeg = null;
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
function createAudio() {
  sessionType();
  ctx = new AudioContext({ latencyHint: 'interactive' });
  // Obertonreich, damit auch Basstöne über kleine Lautsprecher hörbar sind
  const real = new Float32Array(13), imag = Float32Array.from(real, (_, i) => i ? 1 / i : 0);
  wave = ctx.createPeriodicWave(real, imag);
  const c = ctx; c.onstatechange = () => { log(`Audio-Zustand: ${c.state}`); suspect = true; };
}

// Am iPhone (2026-12-19 nachgestellt): Nach etwa einer Minute in einer anderen App meldet die Audioumgebung
// „running“, ihre Uhr steht aber still – kein Ton, keine Bewegung, keine Mikrofondaten, kein Fehler. Darum nach
// jeder Rückkehr (und nach Gerätewechseln) prüfen, ob die Uhr läuft, und die Audioumgebung sonst neu aufbauen.
let suspect = false, healing = null;
async function clockRuns(ms = 300) { const t = ctx.currentTime; await sleep(ms); return ctx.currentTime > t + ms / 1000 * 0.3; }
function healAudio(reason) {
  if (!ctx) return;
  return healing ??= (async () => {
    try {
      if (ctx.state !== 'running') await Promise.race([ctx.resume(), sleep(1000)]);
      if (ctx.state === 'running' && await clockRuns()) return;
      if (ctx.state !== 'running' && document.hidden) return;
      log(`Audio-Uhr steht (${reason}, Zustand ${ctx.state}), Audio wird neu aufgebaut`);
      const hadMic = !!stream;
      if (playing) pause();
      if (hadMic) stopMic();   // ein gerade startendes Mikrofon nicht abbrechen, es nimmt die neue Audioumgebung
      callPlayer?.pause(); callSink = callPlayer = null; out = null;
      const old = ctx; old.onstatechange = null; old.close().catch(() => {});
      createAudio();
      suspect = false;
      if (ctx.state !== 'running') await Promise.race([ctx.resume(), sleep(1000)]);
      await route();
      if (hadMic) await startMic();
      log(`Audio neu: Zustand ${ctx.state}`);
    } finally { healing = null; suspect = false; }
  })();
}

async function ensureAudio() {
  if (!ctx) createAudio();
  else if (healing) await healing;
  else if (suspect) await healAudio('nach Wechsel');
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), sleep(1500)]);
  if (!clickSounds) makeSounds();
  await (pianoReady ??= loadPiano());
}

/** Metronom-Klopfton (Holzblock-artig, betont/unbetont) und Klatschen, berechnet statt geladen. */
function makeSounds() {
  const make = (seconds, f) => {
    const n = Math.round(ctx.sampleRate * seconds), b = ctx.createBuffer(1, n, ctx.sampleRate), x = b.getChannelData(0);
    for (let i = 0; i < n; i++) x[i] = f(i / ctx.sampleRate);
    return b;
  };
  clickSounds = [1100, 1600].map(f0 => make(0.08, t => (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(2 * Math.PI * 2.7 * f0 * t) * Math.exp(-t / 0.004)) * Math.exp(-t / 0.015) * Math.min(1, t / 0.0005)));
  let seed = 12345;
  const noise = () => (seed = (seed * 16807) % 2147483647) / 1073741823.5 - 1;
  // Mehrere kurze Stöße, dann Nachhall: klingt nach Händeklatschen
  clapSound = make(0.25, t => noise() * (t < 0.03 ? Math.exp(-(t % 0.01) / 0.002) : 0.8 * Math.exp(-(t - 0.03) / 0.05)));
}
function click(at, strong) {
  if (at < ctx.currentTime - 0.01) return;
  const b = ctx.createBufferSource(); b.buffer = clickSounds[strong ? 1 : 0];
  b.connect(mixClick); b.start(Math.max(at, ctx.currentTime));
}
function clap(at, dest) {
  const b = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  b.buffer = clapSound; f.type = 'bandpass'; f.frequency.value = 1400; f.Q.value = 0.8; g.gain.value = 1.6;
  b.connect(f).connect(g).connect(dest); b.start(at);
  b.onended = () => g.disconnect();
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
 * Wählt den Ausgang. iOS senkt bei Echounterdrückung „anderen“ Ton ab, sobald jemand singt. Wahlweise: Ton als
 * MediaStream abspielen wie die Gegenseite eines Telefonats, dann zählt er nicht als „anderer“ Ton.
 * Am iPhone des Users knattert das, wenn vorher normal ausgegeben wurde; darum nur auf Wunsch (gespeichert).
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

// ---------- Kopfhörer ----------
// Mit Kopfhörern: Echounterdrückung aus, Ton in die Kopfhörer, Mikrofon des Geräts. Ohne: Echounterdrückung nach Wahl
// (voreingestellt am iPhone an, sonst aus; laut User nimmt Android mit Echounterdrückung fast nichts auf).
// Android (Chrome) nennt das eingebaute Mikrofon „Speakerphone“ (und mit Hörmuschel-Weg „Headset earpiece“, kein Headset)
const BUILT_IN = /iphone|ipad|integriert|built-in|internal|macbook|imac|speakerphone/i;
const NOT_HEADSET = /earpiece|^(standard|default)$/i;
const isMobile = /Android|iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
/** Mikrofon-Auswahl: am Handy nur „automatisch“, „Gerät“ und „Kopfhörer“; am Computer alle Eingänge. */
function micOptions(inputs) {
  const builtIn = inputs.find(d => BUILT_IN.test(d.label));
  const headset = inputs.find(d => d.label && !BUILT_IN.test(d.label) && !NOT_HEADSET.test(d.label) && !['default', 'communications'].includes(d.deviceId));
  const opt = (text, d, kind) => { const o = new Option(text, d.deviceId); o.dataset.kind = kind; return o; };
  if (!isMobile) return inputs.map(d => opt(d.label, d, d === builtIn ? 'builtin' : 'other'));
  return [builtIn && opt('Mikrofon des Geräts', builtIn, 'builtin'), headset && opt(`Mikrofon der Kopfhörer („${headset.label}“)`, headset, 'headset')].filter(Boolean);
}
const SPEAKER = /lautsprecher|empfänger|hörmuschel|speaker|receiver|earpiece|integriert|built-in|internal/i;
const isApple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
// iPhone/iPad ohne Kopfhörer: immer mit Echounterdrückung. Ohne sie kommt der Ton bei eingeschaltetem Mikrofon aus
// der Hörmuschel (mehrfach am iPhone gesehen; User: „Die Ohrmuschel sollte nie verwendet werden“).
const ecWanted = () => isApple || (localStorage.getItem('stimmfest.ec') ?? '0') === '1';
if (isApple) document.getElementById('ecLabel').textContent = 'Echounterdrückung ohne Kopfhörer (am iPhone immer an, sonst käme der Ton aus der Hörmuschel)';
let phones = { on: false, name: '' };
/** Kopfhörer erkennen: am Namen des Standard-Ausgangs (Safari nennt ihn nach der Mikrofon-Erlaubnis, z. B.
 *  „Standard - Lautsprecher“), sonst an einem zusätzlichen Mikrofon (Headset), sonst an Bluetooth-typischer Verzögerung. */
function detectPhones(devices) {
  // Nur ein echter Name zählt: „Standard - Lautsprecher“ (Safari), nicht ein bloßes „Standard“ (Android)
  const named = d => { const n = d.label.replace(/^(standard|default)\s*-\s*/i, '').trim(); return NOT_HEADSET.test(n) ? '' : n; };
  const output = devices.find(d => d.kind === 'audiooutput' && d.deviceId === 'default' && named(d));
  if (output) return { on: !SPEAKER.test(named(output)), name: named(output), how: 'Ausgang' };
  const headset = devices.find(d => d.kind === 'audioinput' && d.label && !['default', 'communications'].includes(d.deviceId) && !BUILT_IN.test(d.label) && !NOT_HEADSET.test(d.label));
  if (headset) return { on: true, name: headset.label, how: 'Mikrofon' };
  if (ctx?.outputLatency > 0.06) return { on: true, name: 'Bluetooth', how: 'Verzögerung' };
  return { on: false, name: '', how: devices.some(d => d.label) ? 'Geräteliste' : '' };
}
/** Stellt die Echounterdrückung passend ein; gibt zurück, ob sie sich geändert hat. */
function applyPhones(devices) {
  if (busy) return false;
  const mode = $('phones').value, found = detectPhones(devices);
  phones = mode === 'ja' ? { on: true, name: found.on ? found.name : '' } : mode === 'nein' ? { on: false, name: '' } : found;
  if (mode === 'auto' && found.how && (found.on !== lastPhones?.on || found.name !== lastPhones?.name)) log(`Kopfhörer: ${found.on ? `ja („${found.name}“, erkannt am ${found.how})` : `nein${found.name ? ` (Ausgang „${found.name}“)` : ''}`}`);
  lastPhones = found;
  loadExtra();
  const want = phones.on ? false : ecWanted(), changed = $('ec').checked !== want;
  $('ec').checked = want; $('ec').disabled = phones.on || isApple;
  phonesLine(found.how);
  $('ecHint').hidden = !stream || $('ec').checked || phones.on;
  return changed;
}
/** Zeile unter „Kopfhörer“: was erkannt wurde und welches Mikrofon wirklich aufnimmt. */
function phonesLine(how = lastPhones?.how) {
  const mode = $('phones').value, label = stream?.getAudioTracks()[0]?.label;
  const mic = label ? ` Mikrofon: „${label}“.` : phones.on && !$('input').value ? ' Bei „automatisch“ nimmt das Mikrofon des Geräts auf.' : '';
  setText('phonesText', mode !== 'auto' ? mic.trim() : phones.on ? `Kopfhörer erkannt${phones.name && phones.name !== 'Bluetooth' ? ` („${phones.name}“)` : ''}: Echounterdrückung aus.${mic}` : (how ? 'Keine Kopfhörer erkannt.' : 'Kopfhörer werden nach dem Einschalten des Mikrofons erkannt.') + mic);
}
let lastPhones = null, deviceTimer = null;
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  suspect = true;
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(guarded(async () => {
    if (busy || micStarting) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    // Das Einschalten selbst löst am iPhone Gerätewechsel aus: nur neu starten, wenn sich wirklich etwas geändert hat
    if (stream && deviceSig(devices) !== micDevices) return startMic();
    if (!stream) applyPhones(devices);
  }), 600);
});

// Einschalten nur einmal zugleich: Ein zweiter Aufruf (Gerätewechsel, Neuaufbau des Audios, Antippen) bricht einen
// laufenden ab. Sonst stoppte er dessen Stream mittendrin („createMediaStreamSource must be an instance of
// MediaStream“, am iPhone gesehen) oder es entstanden zwei Abgriffe nebeneinander.
let micGen = 0, micStarting = false, micDevices = '', loggedDevices = '';
const deviceSig = devices => devices.map(d => d.kind + d.deviceId + d.label).join('|');
async function startMic() {
  take = null; $('save').disabled = true;
  if (!navigator.mediaDevices) throw new Error('Mikrofon braucht eine HTTPS-Adresse.');
  stopMic();
  const gen = ++micGen;
  micStarting = true;
  try { await openMic(gen); } finally { if (gen === micGen) micStarting = false; }
}
async function openMic(gen) {
  let st = null;
  const stale = () => { if (gen === micGen) return false; st?.getTracks().forEach(t => t.stop()); return true; };
  if (navigator.audioSession) navigator.audioSession.type = 'auto';
  const open = deviceId => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: $('ec').checked, noiseSuppression: false, autoGainControl: false, ...(deviceId && { deviceId: { exact: deviceId } }) } });
  const choice = $('input').value;
  applyPhones(await navigator.mediaDevices.enumerateDevices());
  st = await open(choice);
  if (stale()) return;
  // Gerätenamen gibt es erst nach der Erlaubnis
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (stale()) return;
  const inputs = devices.filter(d => d.kind === 'audioinput' && d.deviceId);
  if (applyPhones(devices)) {   // jetzt erst erkannt: mit passender Echounterdrückung neu öffnen
    st.getTracks().forEach(t => t.stop());
    st = await open(choice);
    if (stale()) return;
  }
  // „automatisch“ ohne Echounterdrückung: eingebautes Mikrofon statt Headset. Safari nimmt sonst das Mikrofon von
  // Bluetooth-Kopfhörern (Telefonqualität bis 8 kHz, eigene Geräuschunterdrückung, am iPhone gemessen rund 30 dB
  // leiser). Wie in der App; der Ton bleibt dabei in den Kopfhörern (vom User am iPhone bestätigt).
  const builtIn = inputs.find(d => BUILT_IN.test(d.label));
  if (!choice && !$('ec').checked && builtIn && st.getAudioTracks()[0]?.getSettings().deviceId !== builtIn.deviceId
      && !BUILT_IN.test(st.getAudioTracks()[0]?.label ?? '')) {
    log(`Statt „${st.getAudioTracks()[0]?.label}“ eingebautes Mikrofon „${builtIn.label}“`);
    st.getTracks().forEach(t => t.stop());
    st = await open(builtIn.deviceId);
    if (stale()) return;
  }
  $('input').replaceChildren(new Option('automatisch', ''), ...micOptions(inputs));
  $('input').value = [...$('input').options].some(o => o.value === choice) ? choice : '';
  await ensureAudio();
  if (workletCtx !== ctx) { await ctx.audioWorklet.addModule('capture-worklet.js'); workletCtx = ctx; }
  if (stale()) return;
  devices = await navigator.mediaDevices.enumerateDevices();
  if (stale()) return;
  micDevices = deviceSig(devices);
  stream = st;
  if (!worker) {
    worker = new Worker('pitch-worker.js');
    worker.onmessage = ({ data }) => onFrame(data);
    worker.onerror = e => fail(new Error(`Tonerkennung: ${e.message}`));
  }
  worker.postMessage({ sampleRate: ctx.sampleRate });
  source = ctx.createMediaStreamSource(stream);
  capture = new AudioWorkletNode(ctx, 'capture', { channelCount: 1, channelCountMode: 'explicit' });
  capture.port.onmessage = ({ data }) => {
    if (perf) {
      const dur = data.samples.length / ctx.sampleRate;
      if (perf.lastEnd != null && data.endTime - perf.lastEnd > dur * 1.5) { perf.gaps++; perf.gapMs += (data.endTime - perf.lastEnd - dur) * 1000; }
      perf.lastEnd = data.endTime; perf.chunks++;
    }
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
  // Gerätenamen einmal je Gerätestand ins Protokoll (Android nennt sie anders als iOS; zum Erkennen des eingebauten Mikrofons)
  const names = kind => devices.filter(d => d.kind === kind).map(d => `„${d.label || '?'}“${kind === 'audioinput' && d.deviceId === s.deviceId ? ' ✓' : ''}`).join(', ');
  if (micDevices !== loggedDevices) { loggedDevices = micDevices; log(`Geräte – Eingänge: ${names('audioinput')}; Ausgänge: ${names('audiooutput') || 'keine gemeldet'}`); }
  log(`Vom Browser gemeldet: baseLatency ${ms(ctx.baseLatency)}, outputLatency ${ms(ctx.outputLatency)}`);
  micButton(true); phonesLine();
  $('ecHint').hidden = $('ec').checked || phones.on;
  await route();
}
function stopMic() {
  micGen++; micStarting = false;
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  source?.disconnect(); capture?.disconnect();
  stream = source = capture = null; lastFrame = null; meterDb = -120;
  sessionType();
  micButton(false); phonesLine();
  $('ecHint').hidden = true;
}

// ---------- Wiedergabe ----------
const extraDelay = () => $('extra').value / 1000;   // Bluetooth-Kopfhörer: meldet der Browser nicht
// Nach einer Bluetooth-Messung gilt deren Wert (gesamt minus Mikrofon) unabhängig davon, was der Browser gerade
// als outputLatency meldet: am iPhone mit denselben Kopfhörern mal 112 ms, nach einem Neuaufbau 10 ms.
const outputDelay = () => { const r = btRecord(); return r?.rt != null ? Math.max(0, r.rt - inputLatency()) : (ctx?.outputLatency || ctx?.baseLatency || 0) + extraDelay(); };
const modeKey = () => $('ec').checked ? 'mit' : 'ohne';
const totalDelay = () => btRecord()?.rt ?? (roundTrip[modeKey()] ?? roundTrip.ohne ?? outputDelay() - extraDelay() + 0.03) + extraDelay();
const segEnd = s => s.at + (s.to - s.from) / playing.rate;
/** Abschnitt zur Wiedergabe-Zeit t; vor seinem Anfang (Einzähler, Pause der Schleife) schon der nächste. */
const segAt = t => playing.segs.find(s => t < segEnd(s)) ?? playing.segs.at(-1);
const positionAt = t => { if (!playing) return position; const s = segAt(t); return s.from + (t - s.at) * playing.rate; };
const first = (list, test) => { const i = list.findIndex(test); return i < 0 ? list.length : i; };
const barAt = p => score.bars.findLast(b => b.time <= p + 1e-6) ?? score.bars[0];
/** Ein voller Takt zum Einzählen vor p (bei Auftakt der folgende volle Takt): Länge und Schläge. */
function countBar(p) {
  let bar = barAt(p);
  const k = score.bars.indexOf(bar), next = score.bars[k + 1];
  if (next && bar.end - bar.time < 0.95 * (next.end - next.time)) bar = next;
  const length = bar.end - bar.time, n = Math.max(1, bar.clicks.length);
  return { length, clicks: Array.from({ length: n }, (_, i) => ({ t: i * length / n, strong: i === 0 })) };
}
function leadClicks(at, lead) { for (const c of lead.clicks) click(at - (lead.length - c.t) / playing.rate, c.strong); }
function addSeg(at, from, to) {
  const s = { at, from, to, index: playing.segs.length, done: false,
    next: score.voices.map(v => first(v.notes, n => n.end > from + 0.02)),
    click: first(score.clicks, c => c.time >= from - 1e-3),
    rateIdx: first(score.voices[own].notes, n => n.start >= from - 0.01) };
  playing.segs.push(s);
  if (recOn() && rec?.buffer) startRec(s);
  return s;
}
/** Aufnahme für einen Abschnitt starten (Stelle im Stück = Zeit in der Aufnahme). */
function startRec(s) {
  const lo = Math.max(s.from, rec.sync.trimStart ?? 0), hi = Math.min(s.to, rec.sync.trimEnd ?? Infinity, rec.buffer.duration);
  if (hi - lo < 0.05) return;
  const at = s.at + (lo - s.from), late = Math.max(0, ctx.currentTime - at), src = ctx.createBufferSource();
  src.buffer = rec.buffer; src.connect(mixRec);
  src.start(at + late, lo + late, hi - lo - late);
  playing.recs.push(src);
}
/** Lautstärken aus dem Mischpult, wirken sofort. */
function levels() {
  if (!bus) return;
  const o = $('ownMute').checked ? 0 : $('ownVol').value / 100, a = $('othersMute').checked ? 0 : $('others').value / 100;
  const set = (g, v) => g.gain.setTargetAtTime(v, ctx.currentTime, 0.02);
  // Reserve gegen Übersteuern, wenn mehrere Stimmen zugleich anschlagen
  set(bus, Math.min(0.7, 1.5 / Math.max(0.01, o + (score.voices.length - 1) * a)));
  set(mixOwn, o); set(mixOthers, a);
  if (mixRec) set(mixRec, $('recMute').checked ? 0 : $('recVol').value / 100);
}

let starting = false;
async function play(from = position, { countIn = $('countIn').checked } = {}) {
  stopPreview();
  // Erster Start lädt die Klaviertöne (am iPhone etwa 1 s): währenddessen sperren, sonst liefen bei
  // erneutem Tippen zwei Wiedergaben gegeneinander versetzt
  if (starting || playing) return;
  starting = true; $('play').disabled = true;
  const t0 = performance.now();
  if (!piano) setText('live', 'Klavierklang wird geladen …');
  try {
    await ensureAudio(); await route();
    if (recOn() && !rec.buffer) { setText('live', 'Aufnahme wird geladen …'); await rec.ready; setText('live', ''); }
  } finally { starting = false; $('play').disabled = false; }
  const waited = performance.now() - t0;
  log(`Start bei ${from.toFixed(1)} s${waited > 300 ? ` nach ${(waited / 1000).toFixed(1)} s Laden` : ''}: Mikrofon ${stream ? `an, Echounterdrückung ${$('ec').checked ? 'an' : 'aus'}` : 'aus'}, Ausgleich ${$('extra').value} ms, outputLatency ${ms(ctx.outputLatency)}, ${ctx.sampleRate} Hz`);
  const clock = { audio: ctx.currentTime, wall: performance.now() };
  setTimeout(() => {   // läuft die Audio-Uhr mit?
    if (!playing) return;
    const audio = ctx.currentTime - clock.audio, wall = (performance.now() - clock.wall) / 1000;
    if (Math.abs(audio - wall) > 0.1) log(`Audio-Uhr: ${audio.toFixed(2)} s in ${wall.toFixed(2)} s (${ctx.state})`);
  }, 2000);
  if (from >= endPos() - 0.05) from = 0;
  if (loop && (from < loop.a - 1e-3 || from >= loop.b - 0.05)) from = loop.a;
  bus = ctx.createGain(); mixOwn = ctx.createGain(); mixOthers = ctx.createGain(); mixClick = ctx.createGain();
  mixClick.gain.value = 0.5;
  for (const g of [mixOwn, mixOthers, mixClick]) g.connect(bus);
  bus.connect(out);
  mixRec = ctx.createGain(); mixRec.connect(out);   // Aufnahme ohne die Reserve der Notenstimmen
  const rate = tempoRate(), lead = countIn ? countBar(from) : null;
  perfStart();
  playing = { rate, from, loop: loop && { ...loop }, segs: [], recs: [] };
  levels();
  const at = ctx.currentTime + 0.15 + (lead ? lead.length / rate : 0);
  addSeg(at, from, playing.loop ? playing.loop.b : endPos());
  if (lead) leadClicks(at, lead);
  curve = curve.filter(p => p.position < from);
  for (const n of [...ratings.keys()]) if (n.start >= from - 0.01) ratings.delete(n);
  lastSeg = null;
  schedule();
  timer = setInterval(schedule, 250);
  $('play').textContent = 'Pause';
}
function schedule() {
  const now = ctx.currentTime, rate = playing.rate, L = playing.loop;
  // Schleife: nächsten Durchgang anhängen, davor ein Takt Pause (mit Einzähler oder Metronom geklopft)
  while (L) {
    const end = segEnd(playing.segs.at(-1));
    if (end > now + 3) break;
    const gap = countBar(L.a), at = end + gap.length / rate;
    addSeg(at, L.a, L.b);
    if ($('countIn').checked || $('metronome').checked) leadClicks(at, gap);
  }
  for (const s of playing.segs) {
    if (s.done || s.at > now + 2) continue;
    const until = Math.min(s.to, s.from + (now + 2 - s.at) * rate);
    score.voices.forEach((voice, v) => {
      while (s.next[v] < voice.notes.length && voice.notes[s.next[v]].start < until) {
        const n = voice.notes[s.next[v]++];
        const at = s.at + (Math.max(n.start, s.from) - s.from) / rate, end = s.at + (Math.min(n.end, s.to) - s.from) / rate;
        tone(n, Math.max(at, now), end, v === own ? mixOwn : mixOthers);
      }
    });
    while (s.click < score.clicks.length && score.clicks[s.click].time < until) {
      const c = score.clicks[s.click++];
      if ($('metronome').checked && c.time < s.to - 1e-3) click(s.at + (c.time - s.from) / rate, c.strong);
    }
    s.done = until >= s.to - 1e-6;
  }
  const heard = now - totalDelay();
  for (const s of playing.segs) rateUpTo(s, s.from + (heard - s.at) * rate);
  if (playing.segs.length > 4) playing.segs.splice(0, playing.segs.length - 4);
  if (!L && positionAt(now - outputDelay()) > endPos()) { pause(); position = 0; }
}

// ---------- Bewertung je Note (wie in der App: ±30 Cent gut, ±60 knapp, 60 % der Messungen) ----------
function rateUpTo(s, p) {
  const notes = score.voices[own].notes;
  while (s.rateIdx < notes.length && notes[s.rateIdx].start < s.to - 0.01 && Math.min(notes[s.rateIdx].end, s.to) <= p - 0.05) {
    const n = notes[s.rateIdx++];
    if (n.clap) continue;
    const r = evaluate(n, s);
    if (r) ratings.set(n, r);
  }
}
function evaluate(n, s) {
  // Einschwingen am Notenanfang nicht bewerten
  const from = n.start + Math.min(0.2 * (n.end - n.start), 0.5), to = Math.min(n.end, s.to);
  const points = curve.filter(p => p.seg === s.index && p.position >= from && p.position <= to);
  if (!points.length) return null;
  const voiced = points.filter(p => p.midi != null);
  if (voiced.length < 0.3 * points.length) return { rating: 'none', cents: 0 };
  const d = voiced.map(p => (p.midi - n.midi) * 100);
  const good = d.filter(c => Math.abs(c) <= 30).length, close = d.filter(c => Math.abs(c) <= 60).length;
  return { rating: good >= 0.6 * d.length ? 'good' : close >= 0.6 * d.length ? 'close' : 'off', cents: median(d) };
}
const RATING_COLOR = { good: '#28a745', close: '#ff9500', off: '#e02020', none: '#8e8e93' };

function tone(n, at, end, dest) {
  if (n.clap) return clap(at, dest);
  const midi = n.midi;
  if (end - at < 0.03) return;
  const g = ctx.createGain();
  if (piano) {
    const s = piano.find(p => p.root >= midi) ?? piano.at(-1), b = ctx.createBufferSource(), level = 0.66;
    b.buffer = s.buffer; b.playbackRate.value = 2 ** ((midi - s.root) / 12);
    g.gain.setValueAtTime(level, at); g.gain.setValueAtTime(level, Math.max(at, end - 0.02)); g.gain.linearRampToValueAtTime(0, end + 0.08);
    b.connect(g).connect(dest); b.start(at, s.skip); b.stop(end + 0.09);
    b.onended = () => g.disconnect();
    return;
  }
  const o = ctx.createOscillator(), volume = 0.22;
  o.setPeriodicWave(wave); o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(volume, at + 0.015);
  g.gain.setValueAtTime(volume, Math.max(at + 0.015, end - 0.05)); g.gain.linearRampToValueAtTime(0, end);
  o.connect(g).connect(dest); o.start(at); o.stop(end + 0.01);
  o.onended = () => g.disconnect();
}
function pause() {
  if (!playing) return;
  const t = ctx.currentTime - outputDelay(), s = segAt(t);
  // In Einzähler oder Pause der Schleife: an den Anfang des Abschnitts
  position = Math.min(endPos(), Math.max(0, s.from, s.from + (t - s.at) * playing.rate));
  if (loop && position >= loop.b - 0.05) position = loop.a;
  for (const r of playing.recs) try { r.stop(ctx.currentTime + 0.05); } catch {}
  clearInterval(timer); playing = null;
  perfReport();
  const old = bus; old.gain.setTargetAtTime(0, ctx.currentTime, 0.01); setTimeout(() => old.disconnect(), 100);
  const oldRec = mixRec; oldRec.gain.setTargetAtTime(0, ctx.currentTime, 0.01); setTimeout(() => oldRec.disconnect(), 100);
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
  if (perf && ctx) {
    const lag = ctx.currentTime - f.time;
    perf.n++; perf.cost += f.cost ?? 0; perf.costMax = Math.max(perf.costMax, f.cost ?? 0); perf.lag += lag; perf.lagMax = Math.max(perf.lagMax, lag);
  }
  lastFrame = f;
  const db = 20 * Math.log10(f.level + 1e-9);
  meterDb = Math.max(db, meterDb - 0.6);   // fällt um 30 dB/s ab, damit die Anzeige nicht flackert
  if (!playing || busy) return;
  const t = f.time - totalDelay(), s = segAt(t), p = s.from + (t - s.at) * playing.rate;
  if (p < s.from || p > s.to) return;
  if (s.index !== lastSeg) {
    // Neuer Durchgang der Schleife: alten fertig bewerten, dann dessen Kurve und Bewertungen verwerfen
    const prev = playing.segs.find(x => x.index === lastSeg);
    if (prev) {
      rateUpTo(prev, Infinity);
      curve = curve.filter(q => q.position < s.from || q.position > s.to);
      for (const n of [...ratings.keys()]) if (n.start >= s.from - 0.01 && n.start < s.to) ratings.delete(n);
    }
    lastSeg = s.index;
  }
  const midi = f.frequency ? toMidi(f.frequency) : null;
  const target = noteAt(own, p);
  curve.push({ position: p, seg: s.index, midi, cents: midi != null && target ? 100 * (midi - target.midi) : null,
    rate: playing.rate, level: f.level, silent: f.silent, target: !!target });
  fresh = true;
}

// ---------- Messungen ----------
const LOCKED = ['btMeasure', 'voiceBtn', 'latency', 'echo', 'play', 'mic', 'input', 'extra', 'ec', 'call', 'rewind', 'barBack', 'seek', 'loop', 'voice', 'libOpen'];
// Während einer Messung zeigt ihr Knopf „Messung läuft …“ mit Fortschritt, danach kurz das Ergebnis.
let measuring = null;
const progress = text => { if (measuring) measuring.b.textContent = `Messung läuft … ${text}`; };
async function measure(f, id) {
  if (busy) return;
  pause(); busy = true;
  const before = $('ec').checked, hadMic = !!stream, b = $(id), label = (b.dataset.label ??= b.textContent);
  measuring = { b }; b.classList.add('running'); b.textContent = 'Messung läuft …';
  for (const id of LOCKED) $(id).disabled = true;
  let result = null;
  let failed = false;
  try { result = await f(); } catch (e) { failed = true; throw e; } finally {
    measuring = null; b.classList.remove('running'); b.textContent = failed ? 'Fehlgeschlagen' : result ? `Fertig: ${result}` : 'Fertig';
    setTimeout(() => { if (!measuring) b.textContent = label; }, 5000);
    pause(); rawTap = null; busy = false; $('ec').checked = before; setText('live', '');
    for (const id of LOCKED) $(id).disabled = false;
    $('ec').disabled = phones.on || isApple;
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
    setText('live', `Verzögerung wird gemessen (${modeKey()} Echounterdrückung) …`);
    await startMic(); await sleep(800);
    const chirp = makeChirp(ctx.sampleRate), audio = ctx.createBuffer(1, chirp.length, ctx.sampleRate);
    audio.copyToChannel(chirp, 0);
    const delays = [];
    for (let k = 0; k < 6; k++) {
      progress(`${(ec ? 6 : 0) + k + 1}/12`);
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
      if (!ec && phones.on) applyBluetooth(median(delays), delays.length, 6, Math.max(...delays) - Math.min(...delays));
      if (!ec && !phones.on) try { localStorage.setItem('stimmfest.inputLatency', String(Math.max(0, median(delays) - (ctx.outputLatency || 0)))); } catch {}
      log(`Gesamtverzögerung ${modeKey()} Echounterdrückung: ${ms(median(delays))} (${delays.length}/6 erkannt, Streuung ${ms(Math.max(...delays) - Math.min(...delays))}); outputLatency gemeldet ${ms(ctx.outputLatency)}`);
    } else log(`Gesamtverzögerung ${modeKey()} Echounterdrückung: nicht messbar (${delays.length}/6 erkannt)${ec ? ' – normal, wenn die Unterdrückung gut arbeitet' : ' – Lautstärke erhöhen, Kopfhörer abziehen'}`);
  }  return roundTrip.ohne != null ? ms(roundTrip.ohne) : null;
}

/** Bluetooth-Verzögerung: Gleittöne über die Kopfhörer, ein Ohrhörer liegt am Mikrofon des Geräts. Der Ausgleich ist
 *  die Gesamtverzögerung minus der vom Browser gemeldeten Ausgabeverzögerung und der Eingangsverzögerung des Mikrofons
 *  (am iPhone gemessen: Lautsprecher→Mikrofon 73 ms bei 10 ms gemeldet; per „Verzögerung messen“ ohne Kopfhörer genauer). */
async function measureBluetooth() {
  log('Bluetooth-Messung startet');
  $('ec').checked = false;
  setText('live', 'Ohrhörer ans Mikrofon unten halten, bitte still sein …');
  await startMic(); await sleep(800);
  // Gemessen werden muss mit dem Mikrofon des Geräts; das der Kopfhörer hört ihren eigenen Ton nicht
  let restoreInput = null;
  const label = stream?.getAudioTracks()[0]?.label ?? '';
  if (!BUILT_IN.test(label)) {
    const builtIn = [...$('input').options].find(o => o.dataset.kind === 'builtin');
    if (builtIn) {
      restoreInput = $('input').value; $('input').value = builtIn.value;
      log(`Bluetooth-Messung: statt „${label}“ mit „${builtIn.textContent}“`);
      await startMic(); await sleep(800);
    } else log(`Bluetooth-Messung: kein eingebautes Mikrofon gefunden, gemessen wird mit „${label}“`);
  }
  if (!phones.on) log('Bluetooth-Messung: keine Kopfhörer erkannt, gemessen wird trotzdem');
  const chirp = makeChirp(ctx.sampleRate), audio = ctx.createBuffer(1, chirp.length, ctx.sampleRate);
  audio.copyToChannel(chirp, 0);
  const delays = [];
  for (let k = 0; k < 8; k++) {
    setText('live', `Ohrhörer ans Mikrofon unten halten, bitte still sein … ${k + 1}/8`); progress(`${k + 1}/8`);
    rawTap = [];
    const at = ctx.currentTime + 0.1, s = ctx.createBufferSource(), g = ctx.createGain();
    g.gain.value = 0.8; s.buffer = audio; s.connect(g).connect(out); s.start(at);
    await sleep(1400);
    const blocks = rawTap; rawTap = null;
    if (!blocks.length) continue;
    const x = new Float32Array(blocks.reduce((n, b) => n + b.samples.length, 0));
    let o = 0; for (const b of blocks) { x.set(b.samples, o); o += b.samples.length; }
    const begin = blocks.at(-1).endTime - x.length / ctx.sampleRate;
    const skip = Math.max(0, Math.round((at - begin) * ctx.sampleRate));
    const hit = findChirp(x.subarray(skip), chirp);
    if (hit.match > 0.25) delays.push(begin + (skip + hit.offset) / ctx.sampleRate - at);
  }
  if (restoreInput != null) $('input').value = restoreInput;
  if (delays.length < 4) {
    log(`Bluetooth-Verzögerung: nicht messbar (${delays.length}/8 erkannt)`);
    throw new Error('Bluetooth-Verzögerung nicht messbar: Ohrhörer näher ans Mikrofon unten halten, Lautstärke erhöhen und noch einmal messen.');
  }
  return `${applyBluetooth(median(delays), delays.length, 8, Math.max(...delays) - Math.min(...delays))} ms`;
}
/** Ausgleich aus der gemessenen Gesamtverzögerung setzen und für diese Kopfhörer speichern. */
function applyBluetooth(rt, found, tries, spread) {
  const input = inputLatency();
  const extra = Math.round(Math.max(0, Math.min(500, (rt - (ctx.outputLatency || 0) - input) * 1000)) / 10) * 10;
  log(`Bluetooth-Verzögerung: gesamt ${ms(rt)} (${found}/${tries} erkannt, Streuung ${ms(spread)}), gemeldet ${ms(ctx.outputLatency)}, Eingang ${ms(input)} → Ausgleich ${extra} ms${phones.on ? ` für „${btKey()}“` : ''}`);
  showExtra(extra);
  storeExtra({ extra, rt });
  return extra;
}
/** Eingangsverzögerung des Mikrofons: aus „Verzögerung messen“ ohne Kopfhörer, sonst am iPhone gemessener Wert. */
function inputLatency() {
  const v = parseFloat(localStorage.getItem('stimmfest.inputLatency'));
  return Number.isFinite(v) ? v : isApple ? 0.063 : 0.03;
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
    setText('live', `Echo wird gemessen (${modeKey()} Echounterdrückung), bitte nicht singen …`); progress(ec ? '2/2' : '1/2');
    await startMic(); await sleep(800);
    const quiet = await collect(1.5);
    await play(0, { countIn: false }); await sleep(1500);           // Einschwingen der Unterdrückung abwarten
    const loud = await collect(5);
    pause(); position = 0;
    log(`Echo ${modeKey()} Echounterdrückung: Ruhe ${quiet.dB.toFixed(0)} dB, Wiedergabe ${loud.dB.toFixed(0)} dB; in ${loud.pitched} % der Zeit fälschlich ein Ton erkannt (Ruhe ${quiet.pitched} %), ${loud.silent} % unter der Stilleschwelle. Rechenzeit je Messung ${loud.cost.toFixed(1)} ms von 20 ms`);
  }
}

// ---------- Pianorolle ----------
const canvas = $('roll'), g2 = canvas.getContext('2d');
let scale = 80;   // Punkte je Sekunde
// Sichtbarer Tonhöhenbereich (MIDI, Unter- und Oberkante); Standard: eingestellter Stimmumfang
let pitchLo = 38.5, pitchHi = 66.5;
const voiceRange = () => { const a = +$('rangeLow').value, b = +$('rangeHigh').value; return [Math.min(a, b), Math.max(a, b)]; };
function fitPitch(lo, hi) {
  const mid = (lo + hi) / 2, span = Math.max(4, hi - lo);
  pitchLo = mid - span / 2; pitchHi = mid + span / 2;
}
function fitVoiceRange() { const [a, b] = voiceRange(); fitPitch(a - 1.5, b + 1.5); }
function fitOwnVoice() {
  const m = score.voices[own].notes.filter(n => !n.clap).map(n => n.midi);
  if (m.length) fitPitch(Math.min(...m) - 1.5, Math.max(...m) + 1.5);
}
/** Tonhöhenbereich um `center` auf `span` Halbtöne setzen, in sinnvollen Grenzen. */
function setPitchView(center, span) {
  span = Math.min(60, Math.max(4, span));
  center = Math.min(108 - span / 2, Math.max(21 + span / 2, center));
  pitchLo = center - span / 2; pitchHi = center + span / 2;
}
let view = null;  // zuletzt gezeichnet: { x0, now }
let playhead = 0.35;   // Lage der roten Linie (Anteil der Breite), verschiebbar
const shown = {};
function setText(id, text) { if (shown[id] !== text) $(id).textContent = shown[id] = text; }
/** Stimme, deren Liedtext gezeigt wird: die eigene, sonst die nächstgelegene mit Text. */
function lyricVoice() {
  const v = score.voices.map((x, i) => i).filter(i => score.voices[i].lyrics);
  return v.length ? v.reduce((a, b) => Math.abs(a - own) <= Math.abs(b - own) ? a : b) : null;
}
function draw() {
  requestAnimationFrame(draw);
  if (!score) return;
  const t0 = performance.now();
  try { drawRoll(); drawSync(); } catch (e) { console.error(e); }
  if (perf) {
    const t1 = performance.now();
    if (perf.lastRaf) perf.maxGap = Math.max(perf.maxGap, t0 - perf.lastRaf);
    perf.lastRaf = t0; perf.frames++; perf.drawMs += t1 - t0;
  }
}

// ---------- Leistung (für langsame Geräte): je Wiedergabe sammeln, beim Anhalten ins Protokoll ----------
let perf = null;
const stats = () => ctx?.playoutStats;   // Chrome: Aussetzer der Tonausgabe, falls vorhanden
function perfStart() {
  const p = stats();
  perf = { wall: performance.now(), audio: ctx.currentTime, frames: 0, drawMs: 0, maxGap: 0, lastRaf: 0, longN: 0, longMs: 0,
    chunks: 0, gaps: 0, gapMs: 0, lastEnd: null, n: 0, cost: 0, costMax: 0, lag: 0, lagMax: 0,
    fallback0: p?.fallbackFramesDuration ?? null, fallbackN0: p?.fallbackFramesEvents ?? null };
}
function perfReport() {
  const p = perf; perf = null;
  if (!p) return;
  const secs = (performance.now() - p.wall) / 1000;
  if (secs < 3) return;
  const r = x => Math.round(x), parts = [];
  parts.push(`Bild ${(p.frames / secs).toFixed(0)}/s (längste Pause ${r(p.maxGap)} ms, Zeichnen ⌀ ${(p.drawMs / Math.max(1, p.frames)).toFixed(1)} ms)`);
  if (longTasks) parts.push(`lange Aufgaben ${p.longN} (${r(p.longMs)} ms)`);
  if (p.chunks) parts.push(`Mikrofon: ${p.gaps} Lücken (${r(p.gapMs)} ms) in ${p.chunks} Abschnitten`);
  if (p.n) parts.push(`Tonerkennung ⌀ ${(p.cost / p.n).toFixed(1)} ms je Messung (max ${r(p.costMax)}), Verzug ⌀ ${r(p.lag / p.n * 1000)} ms (max ${r(p.lagMax * 1000)})`);
  parts.push(`Audio-Uhr ${(ctx.currentTime - p.audio).toFixed(1)} s in ${secs.toFixed(1)} s`);
  const st = stats();
  if (st && p.fallback0 != null) parts.push(`Ton-Aussetzer ${(st.fallbackFramesEvents ?? 0) - p.fallbackN0} (${r((st.fallbackFramesDuration - p.fallback0))} ms)`);
  log(`Leistung (${secs.toFixed(0)} s): ${parts.join('; ')}`);
}
let longTasks = false;
try {
  new PerformanceObserver(list => { if (perf) for (const e of list.getEntries()) { perf.longN++; perf.longMs += e.duration; } }).observe({ type: 'longtask', buffered: false });
  longTasks = true;
} catch {}
function drawRoll() {
  const w = canvas.clientWidth, h = canvas.clientHeight, d = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) { canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); }
  g2.setTransform(d, 0, 0, d, 0, 0); g2.clearRect(0, 0, w, h);
  const style = getComputedStyle(document.body), fg = style.color, line = style.getPropertyValue('--line'), accent = style.getPropertyValue('--accent');
  const now = playing ? positionAt(ctx.currentTime - outputDelay()) : position;
  const x0 = w * playhead, x = p => x0 + (p - now) * scale;
  view = { x0, now };
  const lv = lyricVoice(), top = 22, bottom = lv != null ? 22 : 0, rollH = h - top - bottom;
  const row = rollH / (pitchHi - pitchLo), y = m => top + rollH - (m - pitchLo) * row;
  const lo = Math.ceil(pitchLo), hi = Math.floor(pitchHi);
  Object.assign(view, { row, rollH, x, y, top });
  g2.font = '12px system-ui'; g2.textBaseline = 'middle';
  // Zeilen wie Klaviertasten: schwarze Tasten leicht schattiert, unter jedem C eine Oktavlinie
  const BLACK = [1, 3, 6, 8, 10];
  for (let m = lo; m <= hi; m++) {
    if (BLACK.includes(((m % 12) + 12) % 12)) { g2.fillStyle = fg; g2.globalAlpha = 0.07; g2.fillRect(0, y(m) - row / 2, w, row); }
    if (m % 12 === 0) { g2.fillStyle = fg; g2.globalAlpha = 0.35; g2.fillRect(0, Math.round(y(m) + row / 2), w, 1); }
  }
  g2.globalAlpha = 1;
  // Schleife
  if (loop) {
    g2.fillStyle = accent; g2.globalAlpha = 0.12; g2.fillRect(x(loop.a), 0, (loop.b - loop.a) * scale, h);
    g2.globalAlpha = 1; for (const t of [loop.a, loop.b]) g2.fillRect(x(t) - 5, 0, 10, 22);
  }
  // Pausen der Aufnahme (dort warten die Noten): lila
  if (score.base) for (const p of (syncView?.draft ?? rec.sync).pauses ?? []) {
    if (x(p.end) < 0 || x(p.start) > w) continue;
    g2.fillStyle = PAUSE_COLOR; g2.globalAlpha = 0.12; g2.fillRect(x(p.start), top, (p.end - p.start) * scale, rollH);
    g2.globalAlpha = 0.8; g2.fillRect(x(p.start), top, 2, rollH); g2.fillRect(x(p.end) - 2, top, 2, rollH); g2.globalAlpha = 1;
  }
  // Takt- und Schlaglinien
  for (const b of score.bars) {
    if (x(b.end) < -30 || x(b.time) > w) continue;
    g2.fillStyle = line;
    if ((b.end - b.time) / Math.max(1, b.beats.length) * scale > 10) { g2.globalAlpha = 0.45; for (const t of b.beats.slice(1)) g2.fillRect(x(t), top, 1, rollH); }
    g2.globalAlpha = 1; g2.fillRect(x(b.time), top - 6, 1, rollH + 6); g2.fillStyle = fg; g2.fillText(b.number, x(b.time) + 8, 14);
  }
  score.voices.forEach((v, i) => {
    if (i === own) return;
    // wie in der App: andere Stimmen in ihrer Farbe abgeschwächt, stumm noch schwächer (außer mit Aufnahme)
    const base = $('othersMute').checked && !recOn() ? 0.12 : 0.4;
    g2.fillStyle = voiceColor(i);
    for (const n of v.notes) if (!n.clap && x(n.end) > 0 && x(n.start) < w) g2.globalAlpha = n === preview?.note ? 0.9 : n.start <= now && now < n.end ? base + 0.3 : base, g2.fillRect(x(n.start), y(n.midi) - row * 0.42, Math.max(2, (n.end - n.start) * scale - 1.5), row * 0.84);
  });
  for (const n of score.voices[own].notes) {
    if (x(n.end) < 0 || x(n.start) > w) continue;
    const sounding = (n.start <= now && now < n.end) || n === preview?.note, nx = x(n.start), nw = Math.max(2, (n.end - n.start) * scale - 1.5);
    if (n.clap) {   // Klatschen: Kreuz auf der Mittellinie
      const cy = top + rollH / 2; g2.strokeStyle = voiceColor(own); g2.lineWidth = 2; g2.globalAlpha = sounding ? 1 : 0.65;
      g2.beginPath(); g2.moveTo(nx, cy - 6); g2.lineTo(nx + 12, cy + 6); g2.moveTo(nx + 12, cy - 6); g2.lineTo(nx, cy + 6); g2.stroke();
      continue;
    }
    g2.globalAlpha = sounding ? 1 : 0.8; g2.fillStyle = voiceColor(own);
    g2.fillRect(nx, y(n.midi) - row * 0.42, nw, row * 0.84);
    const r = ratings.get(n);
    if (sounding && !r) { g2.globalAlpha = 0.8; g2.strokeStyle = fg; g2.lineWidth = 1.5; g2.strokeRect(nx - 0.75, y(n.midi) - row * 0.42 - 0.75, nw + 1.5, row * 0.84 + 1.5); }
    if (r) { g2.globalAlpha = 1; g2.strokeStyle = RATING_COLOR[r.rating]; g2.lineWidth = 2.5; g2.strokeRect(nx - 1, y(n.midi) - row * 0.42 - 1.5, nw + 2, row * 0.84 + 3); }
  }
  g2.globalAlpha = 1;
  // Liedtext unten, überlappende Silben weglassen
  if (lv != null) {
    g2.font = '13px system-ui'; g2.fillStyle = fg; let right = -Infinity;
    for (const n of score.voices[lv].notes) {
      if (!n.lyric || x(n.end) < 0 || x(n.start) > w) continue;
      const tx = x(n.start), tw = g2.measureText(n.lyric).width;
      if (tx < right + 4) continue;
      g2.globalAlpha = n.start <= now && now < n.end ? 1 : 0.7; g2.fillText(n.lyric, tx, h - 11); right = tx + tw;
    }
    g2.globalAlpha = 1; g2.font = '12px system-ui';
  }
  const color = c => c == null ? fg : Math.abs(c) <= 30 ? '#28a745' : Math.abs(c) <= 60 ? '#ff9500' : '#e02020';
  g2.lineWidth = 3; g2.lineCap = 'round';
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    if (a.midi == null || b.midi == null || b.position - a.position > 0.1 || b.position < a.position || x(b.position) < 0 || x(a.position) > w) continue;
    g2.strokeStyle = color(b.cents); g2.beginPath(); g2.moveTo(x(a.position), y(a.midi)); g2.lineTo(x(b.position), y(b.midi)); g2.stroke();
  }
  // Notennamen am Rand: nur Stammtöne, etwa 6–8 über die Höhe, fest an den Tasten verankert (springt beim Verschieben nicht)
  const STEP = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6], white = m => !BLACK.includes(m % 12), whiteIndex = m => Math.floor(m / 12) * 7 + STEP[m % 12];
  const naturals = []; for (let m = lo; m <= hi; m++) if (white(m) && y(m) > top + 40 && y(m) < top + rollH - 36) naturals.push(m);
  const every = Math.max(1, Math.ceil(naturals.length / 7));
  g2.font = '11px system-ui'; g2.fillStyle = fg; g2.globalAlpha = 0.75;
  for (const m of naturals) if (whiteIndex(m) % every === 0) g2.fillText(noteName(m), 4, y(m));
  g2.globalAlpha = 1; g2.font = '12px system-ui';
  // Übersicht über das ganze Stück: Bewertungen und aktuelle Stelle
  if (ratings.size) {
    for (const [n, r] of ratings) { g2.fillStyle = RATING_COLOR[r.rating]; g2.fillRect(n.start / score.duration * w, 0, Math.max(1.5, (n.end - n.start) / score.duration * w), 4); }
    g2.fillStyle = fg; g2.fillRect(now / score.duration * w - 1, 0, 2, 6);
  }
  g2.fillStyle = '#e02020'; g2.fillRect(x0 - 1, top - 6, 2, rollH + 6);
  // Transport und Bewertung
  const bar = barAt(Math.max(0, now));
  setText('barText', `Takt ${bar.number} / ${score.bars.at(-1).number}`);
  if (!seeking) $('seek').value = Math.max(0, Math.min(endPos(), now));
  const all = [...ratings.values()], good = all.filter(r => r.rating === 'good').length, close = all.filter(r => r.rating === 'close').length;
  setText('stats', all.length ? `Bewertet ${all.length} Noten: ${good} getroffen, ${close} knapp, ${all.length - good - close} daneben oder nicht gesungen` : '');
  if (busy) { $('sing').hidden = true; return; }
  $('sing').hidden = !stream;
  if (!starting) setText('live', '');
  if (!stream) return;
  // Erkannter Ton und Pegel; Pegel in fester Breite, damit er nicht springt
  const tone = !!lastFrame?.frequency, shownDb = lastFrame ? Math.max(-99, Math.round(meterDb)) : null;
  setText('singNote', tone ? `Gesungen: ${noteName(Math.round(toMidi(lastFrame.frequency)))}` : 'Mikrofon hört zu');
  setText('singDb', shownDb == null ? '' : `${shownDb < 0 ? '−' : ''}${Math.abs(shownDb)} dB`);
  const meterBar = $('singBar'), width = `${Math.round(Math.max(0, Math.min(1, (meterDb + 70) / 60)) * 100)}%`;
  if (meterBar.style.width !== width) meterBar.style.width = width;
  meterBar.classList.toggle('tone', tone);
  if (tone) { g2.fillStyle = fg; g2.beginPath(); g2.arc(x0, y(toMidi(lastFrame.frequency)), 4, 0, 7); g2.fill(); }
}

// ---------- Antippen: Note vorspielen (wie in der App) ----------
let preview = null;   // { note, gain, timer }
/** Note unter dem Punkt: Fangbereich mindestens ±14 Punkte senkrecht, 6 waagrecht; eigene Stimme bevorzugt. */
function noteUnder(px, py) {
  if (!view?.x || py < view.top || py > view.top + view.rollH) return null;
  const reachY = Math.max(view.row * 0.5, 14), othersMuted = $('othersMute').checked;
  let best = null;
  score.voices.forEach((v, i) => {
    if (i !== own && othersMuted) return;
    for (const n of v.notes) {
      if (n.clap) continue;
      const x0 = view.x(n.start), x1 = x0 + Math.max(2, (n.end - n.start) * scale - 1.5);
      if (px < x0 - 6 || px > x1 + 6) continue;
      const dy = Math.abs(py - view.y(n.midi));
      if (dy > reachY) continue;
      const d = dy + (px < x0 ? x0 - px : px > x1 ? px - x1 : 0) - (i === own ? 3 : 0);
      if (!best || d < best.d) best = { n, d, voice: i };
    }
  });
  return best;
}
async function previewAt(px, py) {
  const hit = noteUnder(px, py);
  if (!hit) return;
  await ensureAudio(); await route();
  stopPreview();
  // Lautstärke der Stimme; ist die eigene stumm geschaltet, in normaler Lautstärke
  const own_ = hit.voice === own, level = own_ ? ($('ownMute').checked ? 1 : $('ownVol').value / 100) : $('others').value / 100;
  const gain = ctx.createGain(); gain.gain.value = 0.7 * Math.max(level, 0.05); gain.connect(out);
  // So lang wie im aktuellen Tempo, aber kurz genug zum schnellen Durchtippen
  const seconds = Math.min(2.5, Math.max(0.25, (hit.n.end - hit.n.start) / tempoRate()));
  tone(hit.n, ctx.currentTime + 0.01, ctx.currentTime + 0.01 + seconds, gain);
  preview = { note: hit.n, gain, timer: setTimeout(stopPreview, seconds * 1000 + 100) };
}
function stopPreview() {
  if (!preview) return;
  clearTimeout(preview.timer);
  const g = preview.gain; g.gain.setTargetAtTime(0, ctx.currentTime, 0.02); setTimeout(() => g.disconnect(), 200);
  preview = null;
}

// Gesten: ein Finger verschiebt (angehalten) oder zieht die Grenzen der Schleife, zwei Finger zoomen die Zeit
const pointers = new Map();
let drag = null, pinch = null;
const timeAtX = px => view.now + (px - view.x0) / scale;
function snapToBar(t) {
  const edges = [...score.bars.map(b => b.time), score.duration];
  return edges.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a);
}
canvas.onpointerdown = e => {
  if (busy || !view) return;
  pointers.set(e.pointerId, e); try { canvas.setPointerCapture(e.pointerId); } catch {}
  if (pointers.size === 2) {
    const [p, q] = [...pointers.values()];
    pinch = { dx: Math.abs(p.clientX - q.clientX), dy: Math.abs(p.clientY - q.clientY), scale, lo: pitchLo, hi: pitchHi }; drag = null; return;
  }
  const px = e.offsetX, x0 = e.clientX, y0 = e.clientY, near = t => Math.abs(px - (view.x0 + (t - view.now) * scale)) < 24;
  if (loop && e.offsetY < 60 && (near(loop.a) || near(loop.b))) drag = { handle: near(loop.a) && (!near(loop.b) || Math.abs(px - (view.x0 + (loop.a - view.now) * scale)) < Math.abs(px - (view.x0 + (loop.b - view.now) * scale))) ? 'a' : 'b' };
  else if (Math.abs(px - view.x0) < 24) drag = { line: true, x: e.clientX, playhead };
  else drag = { x: e.clientX, y: e.clientY, lo: pitchLo, hi: pitchHi };
  if (drag) Object.assign(drag, { x0, y0 });
};
canvas.onpointermove = e => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, e);
  if (drag && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 6) drag.moved = true;
  if (pinch && pointers.size === 2) {
    // Waagrechter Fingerabstand zoomt die Zeit, senkrechter die Tonhöhe (wie in der App, unter 40 Punkten nicht)
    const [p, q] = [...pointers.values()], dx = Math.abs(p.clientX - q.clientX), dy = Math.abs(p.clientY - q.clientY);
    if (pinch.dx >= 40) scale = Math.min(400, Math.max(20, pinch.scale * Math.max(dx, 1) / pinch.dx));
    if (pinch.dy >= 40) setPitchView((pinch.lo + pinch.hi) / 2, (pinch.hi - pinch.lo) * pinch.dy / Math.max(dy, 1));
    return;
  }
  if (!drag) return;
  if (drag.handle) {
    const t = snapToBar(timeAtX(e.offsetX)), minBar = 0.3;
    if (drag.handle === 'a' && t < loop.b - minBar) loop.a = t;
    if (drag.handle === 'b' && t > loop.a + minBar) loop.b = t;
    drag.moved = true;
  } else if (drag.line) {
    playhead = Math.min(0.95, Math.max(0.05, drag.playhead + (e.clientX - drag.x) / canvas.clientWidth));
  } else {
    // Senkrecht: Tonhöhe verschieben; waagrecht: spulen (läuft die Wiedergabe, hält sie dafür an)
    setPitchView((drag.lo + drag.hi) / 2 + (e.clientY - drag.y) / view.row, drag.hi - drag.lo);
    if (drag.position == null && Math.abs(e.clientX - drag.x) > 4) { drag.resume = !!playing; pause(); drag.position = position; drag.x = e.clientX; }
    if (drag.position != null) position = Math.min(endPos(), Math.max(0, drag.position - (e.clientX - drag.x) / scale));
  }
};
canvas.onpointerup = canvas.onpointercancel = e => {
  pointers.delete(e.pointerId);
  // Antippen ohne Bewegung bei stehender Wiedergabe: Ton der Note vorspielen
  if (e.type === 'pointerup' && drag && !drag.moved && !drag.handle && !pinch && !playing && !busy) guarded(previewAt)(e.offsetX, e.offsetY);
  if (pointers.size < 2) pinch = null;
  if (drag?.handle && drag.moved && playing) guarded(restart)();
  if (drag?.resume) guarded(() => play(position, { countIn: false }))();
  drag = null;
};

// ---------- Bedienung ----------
// Einstellungen je Stück (eigene Stimme, Tempo) und allgemein (Metronom, Einzähler), nur auf diesem Gerät
const pieceKey = () => `stimmfest.stueck.${score.file ?? score.title}`;
function savePiece() { try { localStorage.setItem(pieceKey(), JSON.stringify({ voice: score.voices[own].label, tempo: +$('tempo').value })); } catch {} }
function show(s) {
  pause(); closeSync(); score = baseScore = s; rec = null; position = 0; curve = []; ratings.clear(); loop = null; $('loop').classList.remove('on');
  s.clicks = s.bars.flatMap(b => b.clicks);
  if ($('rangeLow').options.length) fitVoiceRange();
  let saved = {}; try { saved = JSON.parse(localStorage.getItem(pieceKey())) ?? {}; } catch {}
  const v = s.voices.findIndex(x => x.label === saved.voice);
  own = v >= 0 ? v : s.suggested;
  $('tempo').value = saved.tempo ?? 100; $('tempoText').textContent = `${$('tempo').value} %`;
  $('seek').max = s.duration;
  $('title').textContent = s.title;
  $('voice').replaceChildren(...s.voices.map((v, i) => new Option(voiceText(v), i, false, i === own)));
  voiceButton();
  log(`Stück „${s.title}“: ${s.voices.length} Stimmen, ${s.voices.reduce((n, v) => n + v.notes.length, 0)} Noten, ${s.bars.length} Takte, ${Math.round(s.duration)} s`);
  recUI();
}
const restart = () => { if (playing) { pause(); return play(position, { countIn: false }); } };
const jump = p => { const was = playing; pause(); position = Math.max(0, Math.min(endPos(), p)); if (was) return play(position, { countIn: false }); };
function micButton(on) {
  const t = on ? 'Mikrofon ausschalten' : 'Mikrofon einschalten', b = $('mic');
  b.classList.toggle('micon', on); b.setAttribute('aria-label', t); b.title = t; b.setAttribute('aria-pressed', on);
}
$('mic').onclick = guarded(() => { if (!stream) return startMic(); stopMic(); return route(); });
$('play').onclick = guarded(() => playing ? pause() : play());
$('rewind').onclick = guarded(() => { curve = []; ratings.clear(); return jump(loop ? loop.a : 0); });
// Takt zurück: an den Anfang des Takts, kurz danach in den vorigen
$('barBack').onclick = guarded(() => {
  const now = playing ? positionAt(ctx.currentTime - outputDelay()) : position, bar = barAt(now), k = score.bars.indexOf(bar);
  return jump(now - bar.time < 1 * tempoRate() && k > 0 ? score.bars[k - 1].time : bar.time);
});
let seeking = false;
// Zeitleiste: beim Ziehen anhalten und mitlaufen lassen, beim Loslassen dort weiterspielen
let seekResume = false;
$('seek').oninput = () => { if (!seeking) { seeking = true; seekResume = !!playing; pause(); } position = +$('seek').value; };
$('seek').onchange = guarded(() => { seeking = false; position = +$('seek').value; if (seekResume) { seekResume = false; return play(position, { countIn: false }); } });
$('loop').onclick = guarded(() => {
  if (loop) loop = null;
  else {
    // Vier Takte ab dem aktuellen
    const now = playing ? positionAt(ctx.currentTime - outputDelay()) : position, k = score.bars.indexOf(barAt(now));
    loop = { a: score.bars[k].time, b: score.bars[Math.min(score.bars.length - 1, k + 3)].end };
  }
  $('loop').classList.toggle('on', !!loop);
  return restart();
});
// Stimmfarben wie in der App (SwiftUI pink, orange, teal, indigo, green, brown, purple, mint; hell und dunkel)
const VOICE_COLORS = { light: ['#ff2d55', '#ff9500', '#30b0c7', '#5856d6', '#34c759', '#a2845e', '#af52de', '#00c7be'],
  dark: ['#ff375f', '#ff9f0a', '#40c8e0', '#5e5ce6', '#30d158', '#ac8e68', '#bf5af2', '#63e6e2'] };
const darkMode = matchMedia('(prefers-color-scheme: dark)');
const voiceColor = i => (darkMode.matches ? VOICE_COLORS.dark : VOICE_COLORS.light)[i % 8];
const voiceText = v => v.label + (v.accompaniment ? ' (Begleitung)' : '');
function dot(i) { const d = document.createElement('span'); d.className = 'dot'; d.style.background = voiceColor(i); return d; }
function voiceButton() {
  const v = score?.voices[own];
  $('voiceBtn').replaceChildren(...(v ? [dot(own), voiceText(v), ' ▾'] : []));
  $('ownDot').style.background = v ? voiceColor(own) : 'transparent';
}
darkMode.addEventListener?.('change', voiceButton);
$('voiceBtn').onclick = () => {
  if (!score) return;
  $('voiceList').replaceChildren(...score.voices.map((v, i) => {
    const b = document.createElement('button'), mark = document.createElement('span');
    mark.className = 'check'; mark.textContent = i === own ? '✓' : '';
    b.append(dot(i), voiceText(v), mark);
    b.onclick = () => { $('voiceDialog').close(); if (i !== own) { $('voice').value = i; $('voice').onchange(); } };
    return b;
  }));
  $('voiceDialog').showModal();
};
$('voiceDialog').onclick = e => { if (e.target === $('voiceDialog')) $('voiceDialog').close(); };   // daneben tippen schließt
$('voice').onchange = guarded(() => { own = +$('voice').value; voiceButton(); curve = []; ratings.clear(); savePiece(); fitVoiceRange(); return restart(); });
$('tempo').oninput = () => { $('tempoText').textContent = `${$('tempo').value} %`; };
$('tempo').onchange = guarded(() => { savePiece(); return restart(); });
for (const id of ['ownVol', 'others', 'ownMute', 'othersMute', 'recMute']) $(id).oninput = levels;
$('recVol').value = localStorage.getItem('stimmfest.recVol') ?? 80;
$('recVol').oninput = () => { levels(); try { localStorage.setItem('stimmfest.recVol', $('recVol').value); } catch {} };
for (const id of ['metronome', 'countIn']) {
  $(id).checked = localStorage.getItem(`stimmfest.${id}`) === '1';
  $(id).onchange = () => { try { localStorage.setItem(`stimmfest.${id}`, $(id).checked ? '1' : '0'); } catch {} };
}
$('call').checked = localStorage.getItem('stimmfest.call') === '1';
$('call').onchange = guarded(() => { localStorage.setItem('stimmfest.call', $('call').checked ? '1' : '0'); return route(); });
$('ec').onchange = guarded(() => { try { localStorage.setItem('stimmfest.ec', $('ec').checked ? '1' : '0'); } catch {} if (stream) return startMic(); });
$('phones').onchange = guarded(async () => { if (stream) return startMic(); applyPhones(await navigator.mediaDevices.enumerateDevices()); });
$('ec').checked = ecWanted(); $('ec').disabled = isApple;
$('input').onchange = guarded(() => { if (stream) return startMic(); });
// Bluetooth-Ausgleich: je Ausgabegerät gespeichert (Name der Kopfhörer, sonst „Lautsprecher“); vor der Erkennung
// gilt der zuletzt benutzte Wert. Gemessen wird zusätzlich die Gesamtverzögerung (für die Bewertung).
const btKey = () => phones.on ? phones.name || 'Kopfhörer' : lastPhones?.how ? 'Lautsprecher' : null;
let btCache = null;
function btStore() { if (!btCache) try { btCache = JSON.parse(localStorage.getItem('stimmfest.bt')); } catch {} return btCache ??= { devices: {} }; }
function btSave(st) { btCache = st; try { localStorage.setItem('stimmfest.bt', JSON.stringify(st)); } catch {} }
function btRecord() { const k = btKey(); return k ? btStore().devices[k] : null; }
function showExtra(v) { $('extra').value = v; $('extraText').textContent = `${$('extra').value} ms`; }
let extraKey;
function loadExtra() {
  const k = btKey();
  if (k === extraKey) return;
  extraKey = k;
  const st = btStore();
  if (k) showExtra(st.devices[k]?.extra ?? (k === 'Lautsprecher' ? 0 : st.last ?? 0));
  else showExtra(st.last ?? 0);
}
function storeExtra(record) {
  const st = btStore(), k = btKey();
  st.last = record.extra;
  if (k) st.devices[k] = record;
  btSave(st);
}
loadExtra();
$('extra').oninput = () => { showExtra($('extra').value); storeExtra({ extra: +$('extra').value }); };
$('btMeasure').onclick = guarded(() => measure(measureBluetooth, 'btMeasure'));
$('fitOwn').onclick = () => fitOwnVoice();
$('fitRange').onclick = () => fitVoiceRange();
for (const id of ['rangeLow', 'rangeHigh']) {
  const keep = { rangeLow: 40, rangeHigh: 65 }[id];   // wie in der App: E2–F4
  $(id).replaceChildren(...Array.from({ length: 61 }, (_, i) => new Option(noteName(88 - i), 88 - i)));   // hohe Töne oben
  $(id).value = localStorage.getItem(`stimmfest.${id}`) ?? keep;
  $(id).onchange = () => { try { localStorage.setItem(`stimmfest.${id}`, $(id).value); } catch {} fitVoiceRange(); ear?.render(); };
}
fitVoiceRange();
function setVoiceRange(lo, hi) {
  for (const [id, v] of [['rangeLow', lo], ['rangeHigh', hi]]) { $(id).value = v; try { localStorage.setItem(`stimmfest.${id}`, v); } catch {} }
  fitVoiceRange();
}

// ---------- Hörübung (eigene Ansicht, teilt Audio, Mikrofon und Einstellungen) ----------
let ear = null;
ear = initEar({ $, noteName, toMidi, listeners, tone: (n, at, end, dest) => tone(n, at, end, dest), guarded,
  ctx: () => ctx, out: () => out, ensureAudio, route, startMic, stopMic, micOn: () => !!stream, pauseScore: () => { if (playing) pause(); },
  totalDelay: () => totalDelay(), voiceRange, setVoiceRange });
function showTab(earTab) {
  if (!earTab && ear.running()) ear.stop();
  if (earTab) { if (playing) pause(); closeSync(); }
  $('scoreView').hidden = earTab; $('earView').hidden = !earTab;
  $('tabScore').classList.toggle('on', !earTab); $('tabEar').classList.toggle('on', earTab);
  if (earTab) ear.render();
}
$('tabScore').onclick = () => showTab(false);
$('tabEar').onclick = () => showTab(true);
$('save').onclick = guarded(saveTake);

// ---------- Chor-Aufnahme (nur auf diesem Gerät) ----------
const minutes = t => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
/** Stück in Aufnahme-Zeit umrechnen oder zurück; die Stelle wandert mit. */
function applyRecording({ keepAudio = false } = {}) {
  const was = !!playing; pause();
  const target = rec?.sync?.enabled && syncFits(rec.sync, baseScore) ? warpScore(baseScore, rec.sync) : baseScore;
  // Beim Korrigieren bleibt die Stelle in der Aufnahme, sonst die Stelle in den Noten
  if (!(keepAudio && score.base && target.base)) {
    const original = score.base ? score.map.score(position) : position;
    position = target.base ? target.map.audio(original) : original;
  }
  score = target; score.clicks = score.bars.flatMap(b => b.clicks);
  if (!target.base) closeSync();
  position = Math.max(0, Math.min(endPos(), position));
  curve = []; ratings.clear();
  if (!keepAudio) { loop = null; $('loop').classList.remove('on'); }
  $('seek').max = endPos();
  recUI();
  if (was) return play(position, { countIn: false });
}
function recUI() {
  const has = !!baseScore?.file;
  $('recBox').hidden = !has;
  $('recRow').hidden = !recOn();
  $('tempo').disabled = recOn();
  $('tempoText').textContent = recOn() ? 'wie Aufnahme' : `${$('tempo').value} %`;
  $('recUse').disabled = !rec; $('recUse').checked = recOn();
  $('recRealign').hidden = $('recRemove').hidden = !rec;
  $('recEdit').hidden = !recOn() || !!syncView;
  syncUI();
  $('recAddText').textContent = rec ? 'Andere Aufnahme …' : 'Aufnahme hinzufügen';
  if (!rec) { $('recText').textContent = has ? 'Keine Aufnahme zu diesem Stück.' : ''; return; }
  const s = rec.sync, how = { auto: 'automatisch zugeordnet', app: 'Zuordnung aus der App', edited: 'von Hand korrigiert' }[s.source] ?? 'zugeordnet';
  $('recText').textContent = `„${rec.name}“${rec.buffer ? ` (${minutes(rec.buffer.duration)})` : ''}: ` +
    (syncFits(s, baseScore) ? `${how}, ${s.measureCount} Takte, Stimmung ${s.tuningCents >= 0 ? '+' : '−'}${Math.abs(Math.round(s.tuningCents))} Cent.`
      : `Die Zuordnung passt nicht mehr zu den Noten (${s.measureCount} statt ${baseScore.bars.length} Takte). Bitte „Neu zuordnen“.`);
}
/** Aufnahme entschlüsseln (einmal je Stück, beim ersten Gebrauch). */
function recBuffer() {
  if (!rec.ready) {
    const r = rec;
    r.ready = library.getRec(r.piece).then(e => decodeRecording(e.data)).then(b => { r.buffer = b; if (rec === r) recUI(); return b; });
    r.ready.catch(e => log(`Aufnahme nicht lesbar: ${e.message}`));
  }
  return rec.ready;
}
async function loadRecording(piece) {
  const e = await library.getRec(piece);
  if (!e || baseScore?.file !== piece) return recUI();
  rec = { piece, name: e.name, sync: e.sync, buffer: null, ready: null };
  if (rec.sync.enabled) recBuffer();
  log(`Chor-Aufnahme „${e.name}“, ${rec.sync.enabled ? 'eingeschaltet' : 'ausgeschaltet'}`);
  applyRecording();
}
const muteVoices = on => { $('ownMute').checked = $('othersMute').checked = on; levels(); };
async function realign(buffer, old = null) {
  $('recText').textContent = 'Aufnahme wird den Noten zugeordnet …';
  const sync = await alignRecording(buffer, baseScore, keptOf(old));
  if (old?.trimStart != null) sync.trimStart = old.trimStart;
  if (old?.trimEnd != null) sync.trimEnd = old.trimEnd;
  if (old?.pauses?.length) sync.pauses = old.pauses;
  log(`Aufnahme zugeordnet: ${sync.measureCount} Takte in ${sync.ms.map(x => (x / 1000).toFixed(1)).join(' + ')} s, Stimmung ${Math.round(sync.tuningCents)} Cent`);
  delete sync.ms;
  return sync;
}
$('recFile').onchange = guarded(async () => {
  const files = [...$('recFile').files]; $('recFile').value = '';
  if (!files.length || !baseScore?.file) return;
  const piece = baseScore.file, json = files.find(f => /\.json$/i.test(f.name)), audio = files.find(f => f !== json);
  let imported = null;
  if (json) {
    imported = JSON.parse(await json.text());
    if (!syncFits(imported, baseScore)) throw new Error(`Die Zuordnung „${json.name}“ passt nicht zu diesen Noten (${imported.measureCount} statt ${baseScore.bars.length} Takte).`);
    imported = { ...imported, manual: [...(imported.manual ?? [])], enabled: true, source: 'app' };
  }
  if (audio) {
    $('recText').textContent = 'Aufnahme wird gelesen …';
    const data = await audio.arrayBuffer(), buffer = await decodeRecording(data);
    const sync = imported ?? await realign(buffer);
    await library.saveRec({ piece, name: audio.name, data, sync });
    if (baseScore?.file !== piece) return;
    rec = { piece, name: audio.name, sync, buffer, ready: Promise.resolve(buffer) };
    log(`Chor-Aufnahme „${audio.name}“: ${minutes(buffer.duration)}, ${imported ? 'Zuordnung aus der App übernommen' : 'automatisch zugeordnet'}`);
  } else if (imported && rec) {
    rec.sync = imported; await library.setRecSync(piece, imported);
    log(`Zuordnung „${json.name}“ übernommen`);
  } else throw new Error('Bitte die Aufnahme auswählen (die Zuordnung aus der App nur zusammen mit ihr).');
  muteVoices(true);   // wie in der App: Notenstimmen stumm, zuschaltbar
  applyRecording();
});
$('recUse').onchange = guarded(async () => {
  rec.sync = { ...rec.sync, enabled: $('recUse').checked };
  await library.setRecSync(rec.piece, rec.sync);
  if (rec.sync.enabled) recBuffer();
  muteVoices(rec.sync.enabled);
  return applyRecording();
});
$('recRealign').onclick = guarded(async () => {
  if (rec.sync.source !== 'auto' && syncFits(rec.sync, baseScore) && !confirm(`Die ${rec.sync.source === 'app' ? 'übernommene' : 'von Hand korrigierte'} Zuordnung durch eine automatische ersetzen? Abgeschnittenes und Pausen bleiben.`)) return;
  const r = rec, buffer = await recBuffer(), old = r.sync;
  r.sync = { ...await realign(buffer, old), enabled: old.enabled || !syncFits(old, baseScore) };
  if (syncView) { syncView.undo.push(old); syncView.selected = null; }
  await library.setRecSync(r.piece, r.sync);
  if (rec === r) return applyRecording();
});
$('recRemove').onclick = guarded(async () => {
  if (!confirm(`Aufnahme „${rec.name}“ von diesem Gerät entfernen? Das Stück bleibt.`)) return;
  await library.removeRec(rec.piece);
  const was = recOn(); rec = null;
  if (was) muteVoices(false);
  return applyRecording();
});

// ---------- Aufnahme zuordnen (Korrekturansicht wie in der App) ----------
// Lautstärkekurve der Aufnahme mit einem Strich je Taktanfang, im selben Zeitmaßstab wie die Pianorolle darüber.
// Striche ziehen: sie werden orange (fest), die blauen werden neu zugeordnet. Finger ruhig auf einem blauen Strich:
// fest an Ort und Stelle. Ersten Strich ziehen: alle blauen wandern mit. Dazu Abschneiden und Pausen.
const PAUSE_COLOR = '#af52de', MANUAL_COLOR = '#ff9500', MARKER_HIT = 18, NEW_PAUSE = 2, MIN_PAUSE = 0.2;
const keptOf = s => s && (s.trimStart != null || s.trimEnd != null) ? [s.trimStart ?? 0, s.trimEnd ?? 1e9] : null;
const sortedPauses = s => [...(s.pauses ?? [])].sort((a, b) => a.start - b.start);
const keptRange = s => [Math.max(0, s.trimStart ?? 0), Math.min(rec.buffer?.duration ?? Infinity, s.trimEnd ?? Infinity)];
function closeSync() {
  if (!syncView) return;
  syncView.aligner?.close(); syncView = null;
  $('syncBox').hidden = true;
  document.body.classList.remove('syncing');
  if (score) position = Math.min(position, score.duration);
}
$('recEdit').onclick = guarded(async () => {
  if (!recOn() || syncView) return;
  const v = syncView = { aligner: null, envelope: null, undo: [], selected: null, draft: null, status: 'Aufnahme wird ausgewertet …' };
  $('syncBox').hidden = false; document.body.classList.add('syncing'); recUI();
  $('play').parentElement.scrollIntoView({ block: 'start', behavior: 'smooth' });
  try {
    const buffer = await recBuffer(), a = await createAligner(buffer);
    if (syncView !== v) { a.close(); return; }
    Object.assign(v, { aligner: a, envelope: a.envelope, status: '' });
    $('seek').max = endPos();
    log(`Aufnahme zuordnen: ausgewertet in ${(a.analyzeMs / 1000).toFixed(1)} s`);
  } catch (e) { if (syncView === v) closeSync(); recUI(); throw e; }
});
$('syncDone').onclick = () => { pause(); closeSync(); $('seek').max = endPos(); recUI(); };

/** Geänderte Zuordnung übernehmen (die bisherige auf den Rückgängig-Stapel); mit `realign` die blauen Striche neu zuordnen. */
async function commitSync(next, { realign = true } = {}) {
  const v = syncView, r = rec;
  if (!v || !r) return;
  v.undo.push(r.sync); if (v.undo.length > 100) v.undo.shift();
  v.draft = null;
  r.sync = { ...next, source: 'edited' };
  applyRecording({ keepAudio: true });
  if (realign && v.aligner) {
    const token = v.token = {};
    v.status = 'Wird zugeordnet …';
    const s = r.sync, anchors = Object.fromEntries(s.manual.map(k => [k, s.audioTimes[k]]));
    const a = await v.aligner.align(baseScore, { anchors, kept: keptOf(s) });
    if (v.token !== token || syncView !== v || rec !== r) return;   // inzwischen neuer geändert
    r.sync = { ...r.sync, audioTimes: a.audioTimes, manual: a.manual, tuningCents: a.tuningCents };
    v.status = '';
    applyRecording({ keepAudio: true });
  }
  await library.setRecSync(r.piece, r.sync);
}
$('syncUndo').onclick = guarded(async () => {
  const v = syncView;
  if (!v?.undo.length) return;
  pause(); v.token = null; v.status = '';
  rec.sync = v.undo.pop(); v.selected = null;
  applyRecording({ keepAudio: true });
  await library.setRecSync(rec.piece, rec.sync);
});
$('syncAuto').onclick = guarded(() => {
  const k = syncView?.selected, s = rec.sync;
  if (k == null || !s.manual.includes(k)) return;
  return commitSync({ ...s, manual: s.manual.filter(m => m !== k) });
});
$('syncMetro').onclick = () => { $('metronome').checked = !$('metronome').checked; $('metronome').dispatchEvent(new Event('change')); syncUI(); };
$('metronome').addEventListener('change', () => syncUI());
const pauseAt = (s, t) => sortedPauses(s).findIndex(p => p.start - 0.01 <= t && t <= p.end + 0.01);
/** An der roten Linie eine Pause einfügen – oder die Pause dort entfernen. */
$('syncPause').onclick = guarded(() => {
  pause();
  const s = rec.sync, here = position, list = sortedPauses(s), i = pauseAt(s, here);
  if (i >= 0) list.splice(i, 1);
  else {
    const [lo, hi] = keptRange(s);
    const before = list.filter(p => p.end <= here).at(-1)?.end ?? -Infinity, after = list.find(p => p.start >= here)?.start ?? Infinity;
    const p = { start: Math.max(here - NEW_PAUSE / 2, before + 0.05, lo), end: Math.min(here + NEW_PAUSE / 2, after - 0.05, hi) };
    if (p.end - p.start < MIN_PAUSE) return;
    list.push(p); list.sort((a, b) => a.start - b.start);
  }
  return commitSync({ ...s, pauses: list }, { realign: false });
});
$('syncTrim').onchange = guarded(() => {
  const what = $('syncTrim').value; $('syncTrim').value = '';
  if (!what) return;
  pause();
  const s = { ...rec.sync }, here = position, [lo, hi] = keptRange(rec.sync);
  if (what === 'start') { if (here <= 0.05 || here >= hi - 1) throw new Error('Zum Abschneiden des Anfangs die rote Linie dorthin spulen, wo die Musik beginnt.'); s.trimStart = here; }
  if (what === 'end') { if (here <= lo + 1 || here >= rec.buffer.duration - 0.05) throw new Error('Zum Abschneiden des Endes die rote Linie dorthin spulen, wo die Musik aufhört.'); s.trimEnd = here; }
  if (what === 'restoreStart') delete s.trimStart;
  if (what === 'restoreEnd') delete s.trimEnd;
  return commitSync(s);
});
function syncUI() {
  if (!syncView) return;
  const s = rec.sync, k = syncView.selected;
  $('syncUndo').disabled = !syncView.undo.length;
  $('syncAuto').disabled = k == null || !s.manual.includes(k);
  $('syncAuto').textContent = k != null && s.manual.includes(k) ? `${k < baseScore.bars.length ? `Takt ${baseScore.bars[k].number}` : 'Ende'} automatisch` : 'Strich automatisch';
  $('syncMetro').classList.toggle('on', $('metronome').checked);
  const t = $('syncTrim');
  t.options[3].disabled = s.trimStart == null; t.options[4].disabled = s.trimEnd == null;
}

const sc = $('syncCanvas'), gs = sc.getContext('2d');
function drawSync() {
  if (!syncView || !view || !rec) return;
  const w = sc.clientWidth, h = sc.clientHeight, d = devicePixelRatio || 1;
  if (sc.width !== Math.round(w * d) || sc.height !== Math.round(h * d)) { sc.width = Math.round(w * d); sc.height = Math.round(h * d); }
  gs.setTransform(d, 0, 0, d, 0, 0); gs.clearRect(0, 0, w, h);
  const style = getComputedStyle(document.body), fg = style.color, accent = style.getPropertyValue('--accent');
  const s = syncView.draft ?? rec.sync, x = t => view.x0 + (t - view.now) * scale, tAt = px => view.now + (px - view.x0) / scale;
  const label = 16, bottom = h - 2, maxH = bottom - label - 4;
  // Lautstärke (Wurzel, damit leise Stellen sichtbar bleiben)
  const env = syncView.envelope;
  if (env) {
    if (!syncView.peak) { let m = 0; for (const v of env) m = Math.max(m, v); syncView.peak = Math.sqrt(m) || 1; }
    gs.fillStyle = fg; gs.globalAlpha = 0.35;
    for (let px = 0; px < w; px += 2) {
      const i0 = Math.max(0, Math.floor(tAt(px) * 100)), i1 = Math.min(env.length, Math.max(i0 + 1, Math.floor(tAt(px + 2) * 100)));
      if (i0 >= i1) continue;
      let m = 0; for (let i = i0; i < i1; i++) m = Math.max(m, env[i]);
      const bh = Math.max(1, Math.sqrt(m) / syncView.peak * maxH); gs.fillRect(px, bottom - bh, 1.4, bh);
    }
    gs.globalAlpha = 1;
  }
  // Abgeschnittenes grau, Grenze gestrichelt
  const [lo, hi] = keptRange(s), dur = rec.buffer?.duration ?? hi;
  for (const [a, b, edge, on] of [[-1e9, lo, lo, lo > 0.001], [hi, 1e9, hi, hi < dur - 0.001]]) {
    if (!on) continue;
    gs.fillStyle = '#8e8e93'; gs.globalAlpha = 0.45; const xa = Math.max(-1, x(a)), xb = Math.min(w + 1, x(b)); if (xb > xa) gs.fillRect(xa, 0, xb - xa, h);
    gs.globalAlpha = 0.8; gs.fillStyle = fg; for (let yy = 0; yy < h; yy += 7) gs.fillRect(x(edge) - 0.75, yy, 1.5, 4);
    gs.globalAlpha = 1;
  }
  // Pausen: lila, Anfang und Ende mit Griff
  for (const p of sortedPauses(s)) {
    const xa = x(p.start), xb = x(p.end);
    if (xb < -30 || xa > w + 30) continue;
    gs.fillStyle = PAUSE_COLOR; gs.globalAlpha = 0.15; gs.fillRect(xa, label, xb - xa, h - label); gs.globalAlpha = 1;
    for (const e of [xa, xb]) { gs.fillRect(e - 1, label, 2, h - label); gs.fillRect(e - 5, h - 22, 10, 18); }
    if (xb - xa > 30) { gs.font = '18px system-ui'; gs.textAlign = 'center'; gs.fillText('𝄽', (xa + xb) / 2, label + 20); gs.textAlign = 'start'; }
  }
  // Taktanfänge: blau automatisch, orange fest
  gs.font = '11px system-ui'; gs.textBaseline = 'middle'; gs.textAlign = 'center';
  let lastLabel = -100;
  s.audioTimes.forEach((t, k) => {
    const px = x(t);
    if (px < -30 || px > w + 30) return;
    const color = s.manual.includes(k) ? MANUAL_COLOR : accent, sel = k === syncView.selected;
    gs.fillStyle = color;
    if (sel) { gs.globalAlpha = 0.15; gs.fillRect(px - 7, label, 14, h - label); gs.globalAlpha = 1; }
    const lw = sel || syncDrag?.index === k || syncDrag?.all ? 3 : 1.5; gs.fillRect(px - lw / 2, label, lw, h - label);
    if (px - lastLabel > 26) { gs.fillText(k < baseScore.bars.length ? baseScore.bars[k].number : 'Ende', px, label / 2); lastLabel = px; }
  });
  gs.textAlign = 'start';
  gs.fillStyle = '#e02020'; gs.fillRect(view.x0 - 1, 0, 2, h);
  if (syncView.status) { gs.fillStyle = fg; gs.font = '12px system-ui'; gs.textAlign = 'right'; gs.fillText(syncView.status, w - 6, label + 10); gs.textAlign = 'start'; }
  setText('syncPause', pauseAt(rec.sync, view.now) >= 0 ? '𝄽 Pause entfernen' : '𝄽 Pause einfügen');
}

// Gesten: Strich oder Pausenrand ziehen, sonst spulen; zwei Finger zoomen die Zeit
const syncPointers = new Map();
let syncDrag = null, syncPinch = null;
sc.onpointerdown = e => {
  if (!syncView || !view || !rec) return;
  syncPointers.set(e.pointerId, e); try { sc.setPointerCapture(e.pointerId); } catch {}
  if (syncPointers.size === 2) {
    const [p, q] = [...syncPointers.values()];
    clearTimeout(syncDrag?.hold); syncDrag = null; syncPinch = { dx: Math.abs(p.clientX - q.clientX), scale }; return;
  }
  const s = rec.sync, t = view.now + (e.offsetX - view.x0) / scale, hit = MARKER_HIT / scale;
  let k = 0; s.audioTimes.forEach((a, i) => { if (Math.abs(a - t) < Math.abs(s.audioTimes[k] - t)) k = i; });
  const markerDist = Math.abs(s.audioTimes[k] - t);
  let edge = null;
  sortedPauses(s).forEach((p, i) => { for (const [v, isEnd] of [[p.start, false], [p.end, true]]) if (!edge || Math.abs(v - t) < edge.d) edge = { i, isEnd, d: Math.abs(v - t) }; });
  const x = e.clientX;
  if (edge && edge.d < hit && edge.d <= markerDist && !syncView.status) {
    pause(); syncDrag = { pause: edge.i, isEnd: edge.isEnd, original: sortedPauses(s)[edge.i], x }; syncView.selected = null;
  } else if (markerDist < hit && !syncView.status) {
    pause();
    syncDrag = k === 0 ? { all: true, index: 0, original: [...s.audioTimes], x } : { index: k, original: s.audioTimes[k], x };
    syncView.selected = k;
    // Finger ruhig auf einem blauen Strich: an Ort und Stelle fest
    if (!s.manual.includes(k)) syncDrag.hold = setTimeout(() => {
      if (!syncDrag || syncDrag.index !== k || syncDrag.moved) return;
      syncView.draft = { ...rec.sync, manual: [...rec.sync.manual, k] }; syncDrag.pinned = true; navigator.vibrate?.(20);
    }, 500);
  } else syncDrag = { pan: true, original: playing ? positionAt(ctx.currentTime - outputDelay()) : position, x, resume: false };
  syncUI();
};
sc.onpointermove = e => {
  if (!syncPointers.has(e.pointerId)) return;
  syncPointers.set(e.pointerId, e);
  if (syncPinch && syncPointers.size === 2) {
    const [p, q] = [...syncPointers.values()], dx = Math.abs(p.clientX - q.clientX);
    if (syncPinch.dx >= 40) scale = Math.min(400, Math.max(20, syncPinch.scale * Math.max(dx, 1) / syncPinch.dx));
    return;
  }
  const g = syncDrag;
  if (!g) return;
  const px = e.clientX - g.x, dt = px / scale;
  if (!g.moved && Math.abs(px) <= 3) return;
  g.moved = true; clearTimeout(g.hold);
  const s = rec.sync;
  if (g.pan) {
    if (playing) { g.resume = true; pause(); }
    position = Math.min(endPos(), Math.max(0, g.original - dt));
  } else if (g.all) {
    // Von Hand gesetzte (orange) Striche bleiben, wo sie sind
    syncView.draft = { ...s, audioTimes: s.audioTimes.map((a, i) => i === 0 || !s.manual.includes(i) ? g.original[i] + dt : a), manual: [...new Set([...s.manual, 0])] };
  } else if (g.index != null) {
    const k = g.index, lower = k > 0 ? s.audioTimes[k - 1] + 0.05 : -Infinity, upper = k + 1 < s.audioTimes.length ? s.audioTimes[k + 1] - 0.05 : Infinity;
    const times = [...s.audioTimes]; times[k] = Math.min(Math.max(g.original + dt, lower), upper);
    syncView.draft = { ...s, audioTimes: times, manual: [...new Set([...s.manual, k])] };
  } else if (g.pause != null) {
    const list = sortedPauses(s), i = g.pause, o = g.original, [lo, hi] = keptRange(s);
    if (g.isEnd) list[i] = { ...list[i], end: Math.min(Math.max(o.end + dt, o.start + MIN_PAUSE), Math.min(list[i + 1] ? list[i + 1].start - 0.05 : Infinity, hi)) };
    else list[i] = { ...list[i], start: Math.max(Math.min(o.start + dt, o.end - MIN_PAUSE), Math.max(list[i - 1] ? list[i - 1].end + 0.05 : -Infinity, lo)) };
    syncView.draft = { ...s, pauses: list };
  }
};
sc.onpointerup = sc.onpointercancel = e => {
  syncPointers.delete(e.pointerId);
  if (syncPointers.size < 2) syncPinch = null;
  const g = syncDrag; syncDrag = null;
  if (!g) return;
  clearTimeout(g.hold);
  const draft = syncView?.draft;
  if (g.pan) { if (!g.moved && syncView) syncView.selected = null; if (g.resume) guarded(() => play(position, { countIn: false }))(); }
  else if (draft && (g.moved || g.pinned)) guarded(() => commitSync(draft, { realign: g.pause == null }))();
  else if (syncView) syncView.draft = null;
  syncUI();
};
// ---------- Gespeicherte Stücke mit Ordnern (IndexedDB, nur auf diesem Gerät) ----------
// Stück: { name (Dateiname, eindeutig), folder ('' = oberste Ebene, sonst „A/B“), data, used }; Ordner: { path }
const library = (() => {
  const db = new Promise((ok, fail) => {
    const r = indexedDB.open('stimmfest', 3);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains('aufnahmen')) r.result.createObjectStore('aufnahmen', { keyPath: 'piece' });
      if (!r.result.objectStoreNames.contains('stuecke')) r.result.createObjectStore('stuecke', { keyPath: 'name' });
      if (!r.result.objectStoreNames.contains('ordner')) r.result.createObjectStore('ordner', { keyPath: 'path' });
    };
    r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
  });
  // Mehrere Änderungen in einer Transaktion: alles oder nichts
  const run = async (stores, mode, f) => { const t = (await db).transaction(stores, mode);
    return new Promise((ok, fail) => { const r = f(...[].concat(stores).map(n => t.objectStore(n))); t.oncomplete = () => ok(r?.result); t.onerror = () => fail(t.error); t.onabort = () => fail(t.error); }); };
  const all = async store => run(store, 'readonly', s => s.getAll());
  const inside = (path, folder) => folder === path || folder.startsWith(path + '/');
  return {
    // Blob als ArrayBuffer ablegen: Safari verliert Blobs in IndexedDB gelegentlich
    save: async (file, folder = '') => { const data = await file.arrayBuffer(); return run('stuecke', 'readwrite', s => s.put({ name: file.name, folder, data, used: Date.now() })); },
    get: async name => { const e = await run('stuecke', 'readonly', s => s.get(name)); return new File([e.data], e.name); },
    touch: async name => { const e = await run('stuecke', 'readonly', s => s.get(name)); e.used = Date.now(); return run('stuecke', 'readwrite', s => s.put(e)); },
    remove: name => run(['stuecke', 'aufnahmen'], 'readwrite', (s, a) => { s.delete(name); a.delete(name); }),
    // Chor-Aufnahme je Stück: { piece, name, data (ArrayBuffer), sync }
    getRec: piece => run('aufnahmen', 'readonly', a => a.get(piece)),
    saveRec: entry => run('aufnahmen', 'readwrite', a => a.put(entry)),
    setRecSync: async (piece, sync) => { const e = await run('aufnahmen', 'readonly', a => a.get(piece)); if (e) await run('aufnahmen', 'readwrite', a => a.put({ ...e, sync })); },
    removeRec: piece => run('aufnahmen', 'readwrite', a => a.delete(piece)),
    list: async () => (await all('stuecke')).map(e => ({ name: e.name, folder: e.folder ?? '', used: e.used })),
    folders: async () => (await all('ordner')).map(f => f.path),
    addFolder: path => run('ordner', 'readwrite', s => s.put({ path })),
    move: async (name, folder) => { const e = await run('stuecke', 'readonly', s => s.get(name)); e.folder = folder; return run('stuecke', 'readwrite', s => s.put(e)); },
    rename: async (name, to) => {
      const [e, r] = await run(['stuecke', 'aufnahmen'], 'readonly', (s, a) => { const x = s.get(name), y = a.get(name); return { get result() { return [x.result, y.result]; } }; });
      return run(['stuecke', 'aufnahmen'], 'readwrite', (s, a) => { s.delete(name); s.put({ ...e, name: to }); if (r) { a.delete(name); a.put({ ...r, piece: to }); } });
    },
    /** Ordner umbenennen oder verschieben: Pfad samt Unterordnern und Stücken ändern. */
    moveFolder: async (path, to) => {
      const [pieces, folders] = await Promise.all([all('stuecke'), all('ordner')]);
      return run(['stuecke', 'ordner'], 'readwrite', (s, o) => {
        for (const f of folders) if (inside(path, f.path)) { o.delete(f.path); o.put({ path: to + f.path.slice(path.length) }); }
        for (const e of pieces) if (inside(path, e.folder ?? '')) s.put({ ...e, folder: to + e.folder.slice(path.length) });
      });
    },
    removeFolder: async path => {
      const [pieces, folders] = await Promise.all([all('stuecke'), all('ordner')]);
      return run(['stuecke', 'ordner', 'aufnahmen'], 'readwrite', (s, o, a) => {
        for (const f of folders) if (inside(path, f.path)) o.delete(f.path);
        for (const e of pieces) if (inside(path, e.folder ?? '')) { s.delete(e.name); a.delete(e.name); }
      });
    },
  };
})();

let libFolder = localStorage.getItem('stimmfest.ordner') ?? '';
const shortName = n => n.replace(/\.(mxl|musicxml|xml)$/i, '');
const leaf = p => p.split('/').at(-1);
async function openPiece(name) {
  $('title').textContent = `„${shortName(name)}“ wird geladen …`;
  show(await loadScore(await library.get(name)));
  await library.touch(name);
  await loadRecording(name);
}
/** Stückeliste: Ordnerweg oben, dann Unterordner und Stücke des aktuellen Ordners, je mit Aktionen. */
async function fillLibrary() {
  const [pieces, folders] = await Promise.all([library.list(), library.folders()]);
  if (libFolder && !folders.includes(libFolder)) libFolder = '';
  try { localStorage.setItem('stimmfest.ordner', libFolder); } catch {}
  // Ordnerweg
  const parts = libFolder ? libFolder.split('/') : [];
  $('libPath').replaceChildren(...['Stücke', ...parts].flatMap((name, i) => {
    const b = document.createElement('button'); b.className = 'link'; b.textContent = name;
    b.onclick = guarded(() => { libFolder = parts.slice(0, i).join('/'); return fillLibrary(); });
    return i ? [document.createTextNode(' › '), b] : [b];
  }));
  const subfolders = folders.filter(f => f.startsWith(libFolder ? libFolder + '/' : '') && !f.slice(libFolder ? libFolder.length + 1 : 0).includes('/')).sort((a, b) => a.localeCompare(b, 'de'));
  const here = pieces.filter(p => p.folder === libFolder).sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const targets = ['', ...folders].sort((a, b) => a.localeCompare(b, 'de'));
  const actions = (isFolder, id) => {
    const sel = document.createElement('select'); sel.className = 'more'; sel.setAttribute('aria-label', 'Aktionen');
    sel.append(new Option('⋯', ''), new Option('Umbenennen', 'rename'));
    const move = document.createElement('optgroup'); move.label = 'Verschieben nach';
    for (const t of targets) if (!(isFolder && (t === id || t.startsWith(id + '/'))) && t !== (isFolder ? id.split('/').slice(0, -1).join('/') : libFolder))
      move.append(new Option(t ? t.replaceAll('/', ' › ') : 'Stücke (oberste Ebene)', 'move:' + t));
    if (move.children.length) sel.append(move);
    sel.append(new Option('Löschen', 'delete'));
    sel.onchange = guarded(async () => { const a = sel.value; sel.value = ''; await libraryAction(isFolder, id, a); });
    return sel;
  };
  const rows = [
    ...subfolders.map(f => { const row = document.createElement('div'); row.className = 'librow';
      const b = document.createElement('button'); b.className = 'name'; b.textContent = `📁 ${leaf(f)}`;
      b.onclick = guarded(() => { libFolder = f; return fillLibrary(); });
      row.append(b, actions(true, f)); return row; }),
    ...here.map(p => { const row = document.createElement('div'); row.className = 'librow';
      const b = document.createElement('button'); b.className = 'name'; b.textContent = (p.name === score?.file ? '✓ ' : '') + shortName(p.name);
      b.onclick = guarded(async () => { $('libDialog').close(); await openPiece(p.name); });
      row.append(b, actions(false, p.name)); return row; }),
  ];
  $('libList').replaceChildren(...(rows.length ? rows : [Object.assign(document.createElement('p'), { textContent: libFolder ? 'Dieser Ordner ist leer.' : 'Noch keine Stücke. Mit „Stück importieren“ eine MusicXML-Datei (.mxl) hinzufügen.' })]));
}
async function libraryAction(isFolder, id, action) {
  if (!action) return;
  const parent = isFolder ? id.split('/').slice(0, -1).join('/') : null;
  if (action === 'rename') {
    const old = isFolder ? leaf(id) : shortName(id);
    const to = prompt(isFolder ? 'Neuer Name des Ordners' : 'Neuer Name des Stücks', old)?.trim().replaceAll('/', '-');
    if (!to || to === old) return;
    if (isFolder) {
      const path = parent ? `${parent}/${to}` : to;
      if ((await library.folders()).includes(path)) throw new Error(`Einen Ordner „${to}“ gibt es hier schon.`);
      await library.moveFolder(id, path);
    } else {
      const name = to + (id.match(/\.(mxl|musicxml|xml)$/i)?.[0] ?? '');
      if ((await library.list()).some(p => p.name === name)) throw new Error(`Ein Stück „${to}“ gibt es schon.`);
      await library.rename(id, name);
      // Einstellungen des Stücks mitnehmen
      const k = n => `stimmfest.stueck.${n}`, v = localStorage.getItem(k(id));
      if (v != null) { localStorage.setItem(k(name), v); localStorage.removeItem(k(id)); }
      if (baseScore?.file === id) { for (const x of new Set([score, baseScore])) { x.file = name; x.title = to; } if (rec) rec.piece = name; $('title').textContent = to; }
    }
  } else if (action.startsWith('move:')) {
    const target = action.slice(5);
    if (isFolder) {
      const path = target ? `${target}/${leaf(id)}` : leaf(id);
      if ((await library.folders()).includes(path)) throw new Error(`Dort gibt es schon einen Ordner „${leaf(id)}“.`);
      await library.moveFolder(id, path);
    } else await library.move(id, target);
  } else if (action === 'delete') {
    if (isFolder) {
      const n = (await library.list()).filter(p => p.folder === id || p.folder.startsWith(id + '/')).length;
      if (!confirm(`Ordner „${leaf(id)}“${n ? ` mit ${n} Stück${n === 1 ? '' : 'en'}` : ''} löschen?`)) return;
      await library.removeFolder(id);
    } else {
      if (!confirm(`„${shortName(id)}“ löschen?`)) return;
      await library.remove(id);
    }
  }
  await fillLibrary();
}
$('libOpen').onclick = guarded(async () => { await fillLibrary(); $('libDialog').showModal(); });
$('libClose').onclick = () => $('libDialog').close();
$('newFolder').onclick = guarded(async () => {
  const name = prompt('Name des neuen Ordners')?.trim().replaceAll('/', '-');
  if (!name) return;
  const path = libFolder ? `${libFolder}/${name}` : name;
  if ((await library.folders()).includes(path)) throw new Error(`Einen Ordner „${name}“ gibt es hier schon.`);
  await library.addFolder(path); await fillLibrary();
});
// Android: Ohne „accept“ bietet die Dateiauswahl teils nur Kamera und Fotos an (vom User gesehen). Mit Dateitypen öffnet
// sie die Dateiablage. Nicht am iPhone: Dort könnten unbekannte Endungen wie .mxl ausgegraut werden.
if (/Android/.test(navigator.userAgent)) {
  $('file').accept = '.mxl,.musicxml,.xml,application/vnd.recordare.musicxml,application/vnd.recordare.musicxml+xml,application/xml,text/xml,application/zip,application/octet-stream';
  $('recFile').accept = '.mp3,.m4a,.wav,.aac,.json,audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/aac,application/json,application/octet-stream';
}
/** Stücke prüfen (lesbar?), im Ordner speichern, das letzte öffnen. */
async function importScores(files, folder) {
  for (const f of files) {
    const s = await loadScore(f);
    await library.save(f, folder).catch(e => log(`Speichern fehlgeschlagen: ${e.message}`));
    if (f === files.at(-1)) { show(s); await library.touch(f.name); await loadRecording(f.name); }
  }
  await fillLibrary();
}
$('file').onchange = guarded(async () => {
  const files = [...$('file').files]; $('file').value = '';
  if (!files.length) return;
  await importScores(files, libFolder);
  if (files.length === 1) $('libDialog').close();
});
/** Über das „Teilen“-Menü von Android geschickte Dateien (vom Service Worker abgelegt) importieren. */
async function importShared() {
  if (!new URLSearchParams(location.search).has('geteilt')) return false;
  history.replaceState(null, '', location.pathname);
  const inbox = await caches.open('stimmfest-share'), files = [];
  for (const k of await inbox.keys()) {
    const r = await inbox.match(k);
    files.push(new File([await r.blob()], decodeURIComponent(r.headers.get('X-Name') ?? 'Stück.mxl')));
    await inbox.delete(k);
  }
  if (!files.length) { log('Teilen: keine Datei angekommen'); return false; }
  log(`Geteilt: ${files.map(f => `„${f.name}“`).join(', ')}`);
  const ok = [];
  for (const f of files) {
    try { await loadScore(f); ok.push(f); } catch (e) { fail(new Error(`„${f.name}“ ist kein lesbares Stück (MusicXML/.mxl): ${e.message}`)); }
  }
  if (!ok.length) return false;
  await importScores(ok, '');
  return true;
}
$('latency').onclick = guarded(() => measure(measureLatency, 'latency'));
$('echo').onclick = guarded(() => measure(measureEcho, 'echo'));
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
  if (document.hidden) suspect = true;
  else if (ctx && (stream || ctx.state === 'running')) guarded(() => healAudio('Rückkehr in die App'))();
});

log(navigator.userAgent);
log(`Gerät: ${navigator.hardwareConcurrency ?? '?'} Prozessorkerne${navigator.deviceMemory ? `, ${navigator.deviceMemory} GB Speicher` : ''}`);
log(`Als App gestartet: ${matchMedia('(display-mode: standalone)').matches ? 'ja' : 'nein'}, HTTPS: ${isSecureContext ? 'ja' : 'nein'}`);
show(demoScore());
// Zuletzt benutztes Stück wieder öffnen; Speicher als dauerhaft anmelden (sonst darf iOS ihn räumen)
(async () => {
  navigator.storage?.persist?.().then(p => log(`Dauerhafter Speicher: ${p ? 'ja' : 'nein'}`));
  if (await importShared().catch(e => { fail(e); return false; })) return;
  const items = (await library.list()).sort((a, b) => b.used - a.used);
  if (items.length) await openPiece(items[0].name);
})().catch(e => log(`Gespeicherte Stücke nicht lesbar: ${e.message}`));
draw();
navigator.serviceWorker?.register('sw.js').catch(e => log(`Offline-Betrieb nicht verfügbar: ${e.message}`));
export const debug = { get rec() { return rec; }, get view() { return view; }, get syncView() { return syncView; }, get scale() { return scale; }, get mixRec() { return mixRec; }, library, get baseScore() { return baseScore; }, get pitch() { return [pitchLo, pitchHi]; }, get curve() { return curve; }, get score() { return score; }, get playing() { return playing; }, get loop() { return loop; }, set loop(v) { loop = v; }, ratings, roundTrip, show, loadScore, play, pause, positionAt: t => positionAt(t), get ctx() { return ctx; }, get position() { return position; }, onFrame: f => onFrame(f), set stream(v) { stream = v; }, get stream() { return stream; }, get micStarting() { return micStarting; } };
