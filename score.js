// Vereinfachter MusicXML-Leser: Stimmen, Akkorde, Haltebögen, Tempo, Wiederholungen mit Klammern.
// Nicht enthalten: D.C./D.S./Coda, Dynamik, Liedtext, Fermaten, Aufteilen mehrstimmiger Zeilen.

async function unzipScore(buffer) {
  const v = new DataView(buffer), bytes = new Uint8Array(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Keine gültige .mxl-Datei');
  let p = v.getUint32(end + 16, true);
  const files = new Map();
  for (let i = v.getUint16(end + 10, true); i > 0; i--) {
    const nameLength = v.getUint16(p + 28, true);
    files.set(new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLength)),
      { method: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), offset: v.getUint32(p + 42, true) });
    p += 46 + nameLength + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  const read = async name => {
    const f = files.get(name);
    if (!f) throw new Error(`${name} fehlt in der .mxl-Datei`);
    const start = f.offset + 30 + v.getUint16(f.offset + 26, true) + v.getUint16(f.offset + 28, true);
    const blob = new Blob([bytes.subarray(start, start + f.size)]);
    if (f.method === 0) return blob.arrayBuffer();
    return new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
  };
  const container = parseXML(await read('META-INF/container.xml'));
  return read(container.querySelector('rootfile').getAttribute('full-path'));
}

function parseXML(buffer) {
  const b = new Uint8Array(buffer);
  const encoding = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8';
  const doc = new DOMParser().parseFromString(new TextDecoder(encoding).decode(buffer), 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Die Datei ist kein lesbares MusicXML');
  return doc;
}

const child = (e, name) => [...e.children].find(c => c.tagName === name);
const text = (e, name) => child(e, name)?.textContent.trim();
const num = (e, name, fallback = 0) => { const n = parseFloat(text(e, name)); return Number.isFinite(n) ? n : fallback; };

/** Reihenfolge der Takte mit ausgeschriebenen Wiederholungen. */
function playOrder(measures) {
  const info = measures.map(m => {
    const r = { forward: false, backward: false, times: 2, start: null, stop: false };
    for (const bar of [...m.children].filter(c => c.tagName === 'barline')) {
      const repeat = child(bar, 'repeat'), ending = child(bar, 'ending');
      if (repeat?.getAttribute('direction') === 'forward') r.forward = true;
      if (repeat?.getAttribute('direction') === 'backward') { r.backward = true; r.times = +repeat.getAttribute('times') || 2; }
      if (ending?.getAttribute('type') === 'start') r.start = ending.getAttribute('number').split(/[ ,]+/).map(Number);
      else if (ending) r.stop = true;
    }
    return r;
  });
  let current = null;
  for (const r of info) { if (r.start) current = r.start; r.ending = current; if (r.stop) current = null; }
  const order = [];
  let start = 0, pass = 1, i = 0;
  while (i < info.length && order.length < 5000) {
    const r = info[i];
    if (r.forward && i !== start) { start = i; pass = 1; }
    if (r.ending && !r.ending.includes(pass)) { i++; continue; }
    order.push(i);
    const times = r.ending ? Math.max(r.times, ...r.ending.map(n => n + 1)) : r.times;
    if (r.backward && pass < times) { pass++; i = start; continue; }
    if (r.backward && !r.ending) { start = i + 1; pass = 1; }
    i++;
  }
  return order;
}

export async function loadScore(file) {
  let buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (head[0] === 0x50 && head[1] === 0x4b) buffer = await unzipScore(buffer);
  return { ...parseScore(parseXML(buffer), file.name.replace(/\.(mxl|musicxml|xml)$/i, '')), file: file.name };
}

function parseScore(doc, title) {
  if (doc.documentElement.tagName !== 'score-partwise') throw new Error('Nur MusicXML (score-partwise) wird gelesen. MuseScore-Dateien bitte als .mxl exportieren.');
  const names = new Map([...doc.querySelectorAll('score-part')].map(e => [e.id || e.getAttribute('id'), text(e, 'part-name') || 'Stimme']));
  const parts = [...doc.documentElement.children].filter(e => e.tagName === 'part');
  // Je Takt: Länge, Noten und Tempi, alles in Vierteln
  const lengths = [], contents = [], tempi = [];
  for (const part of parts) {
    let divisions = 1, transpose = 0;
    const id = part.getAttribute('id');
    [...part.children].filter(e => e.tagName === 'measure').forEach((measure, m) => {
      contents[m] ??= []; tempi[m] ??= []; lengths[m] ??= 0;
      let cursor = 0, last = 0;
      for (const e of measure.children) {
        const duration = num(e, 'duration') / divisions;
        if (e.tagName === 'attributes') {
          divisions = num(e, 'divisions', divisions);
          const t = child(e, 'transpose');
          if (t) transpose = num(t, 'chromatic') + 12 * num(t, 'octave-change');
        } else if (e.tagName === 'backup') cursor -= duration;
        else if (e.tagName === 'forward') cursor += duration;
        else if (e.tagName === 'direction' || e.tagName === 'sound') {
          const sound = e.tagName === 'sound' ? e : child(e, 'sound');
          const bpm = parseFloat(sound?.getAttribute('tempo'));
          if (bpm > 0) tempi[m].push({ at: cursor, bpm });
        } else if (e.tagName === 'note' && !child(e, 'grace')) {
          const at = child(e, 'chord') ? last : cursor;
          if (!child(e, 'chord')) { last = cursor; cursor += duration; }
          const pitch = child(e, 'pitch');
          if (pitch && !child(e, 'cue')) {
            const midi = 12 * (num(pitch, 'octave') + 1) + { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[text(pitch, 'step')]
              + num(pitch, 'alter') + transpose;
            const ties = [...e.children].filter(c => c.tagName === 'tie').map(c => c.getAttribute('type'));
            contents[m].push({ key: `${id}/${text(e, 'staff') || 1}/${text(e, 'voice') || 1}`, at, duration, midi: Math.round(midi),
              tieStop: ties.includes('stop'), tieStart: ties.includes('start') });
          }
        }
        lengths[m] = Math.max(lengths[m], cursor);
      }
    });
  }
  // Ausschreiben
  const order = playOrder([...parts[0].children].filter(e => e.tagName === 'measure'));
  const voices = new Map(), bars = [], tempoEvents = [];
  let quarter = 0;
  const open = new Map();
  for (const m of order) {
    bars.push({ quarter, number: m + 1 });
    for (const t of tempi[m]) tempoEvents.push({ quarter: quarter + t.at, bpm: t.bpm });
    for (const n of [...contents[m]].sort((a, b) => a.at - b.at)) {
      if (!voices.has(n.key)) voices.set(n.key, []);
      const tieKey = `${n.key}/${n.midi}`, start = quarter + n.at, previous = open.get(tieKey);
      let note = previous;
      if (n.tieStop && previous && Math.abs(previous.end - start) < 0.01) previous.end = start + n.duration;
      else { note = { start, end: start + n.duration, midi: n.midi }; voices.get(n.key).push(note); }
      if (n.tieStart) open.set(tieKey, note); else open.delete(tieKey);
    }
    quarter += lengths[m];
  }
  // Viertel → Sekunden
  tempoEvents.sort((a, b) => a.quarter - b.quarter);
  const segments = [{ quarter: 0, seconds: 0, bpm: tempoEvents[0]?.bpm ?? 100 }];
  for (const t of tempoEvents) {
    const s = segments.at(-1);
    segments.push({ quarter: t.quarter, seconds: s.seconds + (t.quarter - s.quarter) * 60 / s.bpm, bpm: t.bpm });
  }
  const seconds = q => { const s = segments.findLast(s => s.quarter <= q + 1e-6) ?? segments[0]; return s.seconds + (q - s.quarter) * 60 / s.bpm; };
  const list = [...voices].map(([key, notes]) => ({
    name: names.get(key.split('/')[0]), notes: notes.map(n => ({ start: seconds(n.start), end: seconds(n.end), midi: n.midi })),
    mean: notes.reduce((sum, n) => sum + n.midi, 0) / notes.length }));
  if (!list.length) throw new Error('Keine Noten gefunden');
  return finish(title, list, bars.map(b => ({ time: seconds(b.quarter), number: b.number })), seconds(quarter));
}

function finish(title, voices, bars, duration) {
  voices.sort((a, b) => b.mean - a.mean);
  // Kurze Nebenstimmen nicht als Singstimme vorschlagen
  const most = Math.max(...voices.map(v => v.notes.length)), main = voices.filter(v => v.notes.length >= most / 5);
  voices.forEach((v, i) => { v.label = voices.length === 4 && main.length === 4 ? ['Sopran', 'Alt', 'Tenor', 'Bass'][i] : `${v.name} ${i + 1}`; });
  return { title, voices, bars, duration, suggested: voices.indexOf(main.at(-1)) };
}

/** Eingebaute, selbst geschriebene Kadenz (C F G C | a d G C), zweimal, Viertel = 80. */
export function demoScore() {
  const lines = [[64, 65, 62, 64, 64, 65, 62, 60], [60, 60, 59, 60, 60, 62, 59, 55], [55, 57, 55, 55, 57, 57, 55, 52], [48, 41, 43, 48, 45, 50, 43, 48]];
  const voices = lines.map(line => ({ name: 'Übung', mean: line.reduce((a, b) => a + b) / 8,
    notes: [...line, ...line].map((midi, i) => ({ start: i * 1.5, end: i * 1.5 + 1.5, midi })) }));
  return finish('Übung: Kadenz in C-Dur', voices, Array.from({ length: 8 }, (_, i) => ({ time: i * 3, number: i + 1 })), 24);
}
