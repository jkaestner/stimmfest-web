// MusicXML-Leser, übertragen aus Ton/Score/MusicXMLParser.swift (ohne Aufteilen mehrstimmiger Zeilen,
// Dynamik und Akkordsymbole): Stimmen, Akkorde, Haltebögen, Tempo und Tempowechsel, Fermaten, Wiederholungen
// mit Klammern, D.C./D.S./Coda/Fine, Liedtext mit Strophen, Klatschen (Kreuz-Notenkopf), Taktart und Schläge.
// Alle Zeiten im Ergebnis in Sekunden bei Originaltempo.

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
const children = (e, name) => [...e.children].filter(c => c.tagName === name);
const text = (e, name) => child(e, name)?.textContent.trim();
const num = (e, name, fallback = 0) => { const n = parseFloat(e && text(e, name)); return Number.isFinite(n) ? n : fallback; };
const has = (e, name) => !!child(e, name);
const STEPS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const PERCUSSION_HEADS = new Set(['x', 'cross', 'circle-x']);
const FERMATA_STRETCH = 1.5;

export async function loadScore(file) {
  let buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (head[0] === 0x50 && head[1] === 0x4b) buffer = await unzipScore(buffer);
  return { ...parseScore(parseXML(buffer), file.name.replace(/\.(mxl|musicxml|xml)$/i, '')), file: file.name };
}

/** Instrumentalstimme? Wie in der App: Instrumenttyp, sonst Name, sonst MIDI-Programm. */
function isAccompaniment(scorePart) {
  const sounds = [...scorePart.querySelectorAll('score-instrument instrument-sound')].map(e => e.textContent.trim());
  if (sounds.length) return !sounds.some(s => s.startsWith('voice.'));
  const name = (text(scorePart, 'part-name') ?? '').toLowerCase();
  const words = ['piano', 'klavier', 'begleitung', 'orgel', 'organ', 'gitarre', 'guitar', 'keyboard', 'flöte',
    'flute', 'violin', 'geige', 'cello', 'drum', 'schlagzeug', 'e-bass', 'kontrabass'];
  if (words.some(w => name.includes(w))) return true;
  const programs = [...scorePart.querySelectorAll('midi-instrument midi-program')].map(e => +e.textContent);
  if (programs.length) return !programs.some(p => p >= 53 && p <= 56);
  return false;
}

/** Silben einer Note je Strophe, mit Trennstrich bei Wortanfang/-mitte. */
function lyricsOf(note) {
  const result = {};
  children(note, 'lyric').forEach((lyric, i) => {
    const t = children(lyric, 'text').map(e => e.textContent).join('‿').trim();
    if (!t) return;
    const number = parseInt(lyric.getAttribute('number')) || i + 1, syllabic = text(lyric, 'syllabic') ?? 'single';
    result[number] = syllabic === 'begin' || syllabic === 'middle' ? t + '-' : t;
  });
  return result;
}

function readSound(sound, nav) {
  const a = n => sound.getAttribute(n);
  let found = false;
  if (a('segno') != null) { nav.segno = a('segno'); found = true; }
  if (a('coda') != null) { nav.coda = a('coda'); found = true; }
  if (a('tocoda') != null) { nav.toCoda = a('tocoda'); found = true; }
  if (a('dalsegno') != null) { nav.dalSegno = a('dalsegno'); found = true; }
  if (a('dacapo') === 'yes') { nav.daCapo = true; found = true; }
  if (a('fine') != null) { nav.fine = true; found = true; }
  return found;
}
function readNavigation(direction, nav) {
  const sound = child(direction, 'sound');
  if (sound && readSound(sound, nav)) return;
  const types = children(direction, 'direction-type');
  const words = types.flatMap(t => children(t, 'words')).map(e => e.textContent).join(' ').toLowerCase().replace(/ /g, '');
  if (words.includes('d.c.') || words.includes('dacapo')) nav.daCapo = true;
  else if (words.includes('d.s.') || words.includes('dalsegno')) nav.dalSegno = 'segno';
  else if (words.includes('tocoda') || words.includes('zurcoda') || words.includes('alcoda')) nav.toCoda = 'coda';
  else if (words.startsWith('coda')) nav.coda = 'coda';
  else if (words.startsWith('fine')) nav.fine = true;
  else if (types.some(t => has(t, 'segno'))) nav.segno ??= 'segno';
  else if (types.some(t => has(t, 'coda'))) nav.codaSymbol = true;
}

/** Takte eines Parts mit Noten, Tempi, Fermaten, Wiederholungen und Sprungzeichen. */
function parsePart(part, index) {
  let divisions = 1, nominal = 4, beatLength = 1, groups = [], beats = 4, transpose = 0, ending = null;
  const result = [];
  for (const measure of children(part, 'measure')) {
    const info = { number: measure.getAttribute('number') ?? String(result.length + 1), notes: [], tempos: [], fermatas: [],
      nav: {}, repeatForward: false, repeatBackward: null, endings: null };
    let cursor = 0, maxCursor = 0, lastStart = 0, endingStops = false;
    for (const el of measure.children) {
      switch (el.tagName) {
        case 'attributes': {
          const d = num(el, 'divisions'); if (d > 0) divisions = d;
          const time = child(el, 'time');
          if (time && text(time, 'beats') && num(time, 'beat-type') > 0) {
            const raw = text(time, 'beats'), beatType = num(time, 'beat-type');
            const total = raw.split('+').map(Number).filter(Number.isFinite).reduce((a, b) => a + b, 0);
            if (total > 0) { nominal = total * 4 / beatType; beats = Math.round(total); }
            beatLength = 4 / beatType;
            const split = raw.split('+').map(v => parseInt(v)).filter(Number.isFinite);
            groups = split.length > 1 ? split : [];
          }
          const t = child(el, 'transpose');
          if (t) transpose = num(t, 'chromatic') + 12 * num(t, 'octave-change');
          break;
        }
        case 'backup': cursor = Math.max(0, cursor - num(el, 'duration') / divisions); break;
        case 'forward': cursor += num(el, 'duration') / divisions; maxCursor = Math.max(maxCursor, cursor); break;
        case 'note': {
          if (has(el, 'grace') || has(el, 'cue')) break;
          const duration = num(el, 'duration') / divisions, chord = has(el, 'chord'), start = chord ? lastStart : cursor;
          const pitch = child(el, 'pitch'), unpitched = child(el, 'unpitched');
          const step = pitch ? text(pitch, 'step') : unpitched && text(unpitched, 'display-step');
          const octave = pitch ? num(pitch, 'octave', NaN) : unpitched ? num(unpitched, 'display-octave', NaN) : NaN;
          if (step in STEPS && Number.isFinite(octave)) {
            const midi = (octave + 1) * 12 + STEPS[step] + Math.round(pitch ? num(pitch, 'alter') : 0) + (unpitched ? 0 : transpose);
            const ties = children(el, 'tie').map(t => t.getAttribute('type'));
            info.notes.push({ key: `${index}/${text(el, 'staff') ?? '1'}/${text(el, 'voice') ?? '1'}`, part: index,
              staff: text(el, 'staff') ?? '1', midi, start, duration, tieStart: ties.includes('start'), tieStop: ties.includes('stop'),
              lyrics: lyricsOf(el), clap: !!unpitched || PERCUSSION_HEADS.has(text(el, 'notehead') ?? '') });
          }
          if (duration > 0 && children(el, 'notations').some(n => has(n, 'fermata'))) info.fermatas.push([start, start + duration]);
          if (!chord) { lastStart = cursor; cursor += duration; }
          maxCursor = Math.max(maxCursor, cursor);
          break;
        }
        case 'direction': {
          const bpm = parseFloat(child(el, 'sound')?.getAttribute('tempo'));
          if (bpm > 0) info.tempos.push([cursor, bpm]);
          readNavigation(el, info.nav);
          break;
        }
        case 'sound': {
          const bpm = parseFloat(el.getAttribute('tempo'));
          if (bpm > 0) info.tempos.push([cursor, bpm]);
          readSound(el, info.nav);
          break;
        }
        case 'barline': {
          if (has(el, 'segno')) info.nav.segno ??= 'segno';
          if (has(el, 'coda')) info.nav.codaSymbol = true;
          const rep = child(el, 'repeat');
          if (rep?.getAttribute('direction') === 'forward') info.repeatForward = true;
          if (rep?.getAttribute('direction') === 'backward') info.repeatBackward = parseInt(rep.getAttribute('times')) || 2;
          const end = child(el, 'ending');
          if (end) {
            const type = end.getAttribute('type');
            if (type === 'start') { const n = (end.getAttribute('number') ?? '1').split(/\D+/).filter(Boolean).map(Number); ending = new Set(n.length ? n : [1]); }
            else if (type === 'stop' || type === 'discontinue') endingStops = true;
          }
          break;
        }
      }
    }
    Object.assign(info, { beatLength, beats, groups, endings: ending, length: maxCursor > 0 ? maxCursor : nominal });
    if (endingStops) ending = null;
    result.push(info);
  }
  return result;
}

/** Zu kurz exportierte 1. Klammer bis zum Wiederholungszeichen verlängern. */
function extendFirstEndings(measures) {
  measures.forEach((m, j) => {
    if (m.repeatBackward == null || m.endings || !measures[j + 1]?.endings) return;
    const next = measures[j + 1].endings;
    let k = j - 1;
    while (k >= 0 && !measures[k].endings && !measures[k].repeatForward && measures[k].repeatBackward == null) k--;
    if (k < 0 || !measures[k].endings || [...measures[k].endings].some(n => next.has(n))) return;
    for (let i = k + 1; i <= j; i++) measures[i].endings = measures[k].endings;
  });
}
/** Reine Coda-Symbole: das letzte ist das Ziel, frühere (ohne „To Coda“) der Absprung. */
function resolveCodaSymbols(measures) {
  const symbols = measures.flatMap((m, i) => m.nav.codaSymbol ? [i] : []);
  if (!symbols.length) return;
  const hasTarget = measures.some(m => m.nav.coda != null), hasJump = measures.some(m => m.nav.toCoda != null);
  symbols.forEach((i, n) => {
    const nav = measures[i].nav;
    if (n === symbols.length - 1 && !hasTarget) nav.coda ??= 'coda';
    else if (!hasJump && nav.coda == null) nav.toCoda ??= 'coda';
  });
}

/** Reihenfolge der Takte: Wiederholungen, Klammern, D.C./D.S., Coda, Fine (wie in der App). */
function playOrder(measures) {
  const lastEnding = measures.map(() => 0);
  for (let g = 0; g < measures.length;) {
    if (!measures[g].endings) { g++; continue; }
    let h = g, most = 0;
    while (h < measures.length && measures[h].endings) { most = Math.max(most, ...measures[h].endings); h++; }
    for (let m = g; m < h; m++) lastEnding[m] = most;
    g = h;
  }
  const segnoIndex = (label, before) => {
    const s = measures.flatMap((m, i) => m.nav.segno != null ? [i] : []);
    return s.findLast(i => i <= before && measures[i].nav.segno === label) ?? s.find(i => measures[i].nav.segno === label) ?? s.findLast(i => i <= before) ?? s[0];
  };
  const codaIndex = (label, after) => {
    const c = measures.flatMap((m, i) => i > after && m.nav.coda != null ? [i] : []);
    return c.find(i => measures[i].nav.coda === label) ?? c[0];
  };
  const order = [], jumpsTaken = new Set();
  let i = 0, pass = 1, repeatStart = 0, jumped = false, afterRepeat = false, afterJump = false, codaTaken = false;
  while (i < measures.length && order.length < 20000) {
    const m = measures[i];
    if (afterJump) {
      if (m.endings && !m.endings.has(lastEnding[i])) { i++; continue; }
    } else {
      if (m.repeatForward && !jumped) { repeatStart = i; pass = 1; }
      jumped = false;
      if (afterRepeat && !m.endings) { pass = 1; afterRepeat = false; }
      if (m.endings && !m.endings.has(pass)) { i++; continue; }
    }
    order.push(i);
    if (!afterJump && m.repeatBackward != null) {
      if (pass < m.repeatBackward) { pass++; i = repeatStart; jumped = true; continue; }
      afterRepeat = true; repeatStart = i + 1;
    }
    if (afterJump && m.nav.fine) break;
    if (afterJump && !codaTaken && m.nav.toCoda != null) {
      const target = codaIndex(m.nav.toCoda, i);
      if (target != null) { codaTaken = true; i = target; continue; }
    }
    if (!jumpsTaken.has(i)) {
      const target = m.nav.daCapo ? 0 : m.nav.dalSegno != null ? segnoIndex(m.nav.dalSegno, i) : null;
      if (target != null) { jumpsTaken.add(i); afterJump = true; codaTaken = false; i = target; continue; }
    }
    i++;
  }
  return order;
}

/** Metronom-Schläge eines Takts (Viertel ab Taktanfang): höchstens 4 bei üblicher Taktart, 6/8 → 2, 5/8 → 3+2. */
function clickOffsets(m) {
  const defaults = n => {
    if (n <= 4) return Array(Math.max(1, n)).fill(1);
    if (n % 3 === 0) return Array(n / 3).fill(3);
    let twos = 0, rest = n;
    while (rest % 3) { rest -= 2; twos++; }
    return [...Array(rest / 3).fill(3), ...Array(twos).fill(2)];
  };
  const offsets = []; let p = 0;
  for (const g of m.groups.length ? m.groups : defaults(m.beats)) { offsets.push(p * m.beatLength); p += g; }
  return offsets;
}

/** Fermaten: alle Stimmen werden während der Fermatennote langsamer (Ton 1,5-mal so lang). */
function applyFermatas(fermatas, tempos) {
  if (!fermatas.length) return tempos;
  const spans = [];
  for (const f of [...fermatas].sort((a, b) => a[0] - b[0])) {
    const last = spans.at(-1);
    if (last && f[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], f[1]); else spans.push([...f]);
  }
  const marked = b => (tempos.findLast(t => t.beat <= b + 1e-9) ?? tempos[0]).bpm;
  const points = [...new Set([...tempos.map(t => t.beat), ...spans.flat()])].sort((a, b) => a - b);
  const result = [];
  for (const b of points) {
    const bpm = marked(b) / (spans.some(s => b >= s[0] - 1e-9 && b < s[1] - 1e-9) ? FERMATA_STRETCH : 1);
    if (result.length && Math.abs(result.at(-1).bpm - bpm) < 1e-9) continue;
    result.push({ beat: b, bpm });
  }
  return result;
}

function parseScore(doc, title) {
  const root = doc.documentElement;
  if (root.tagName !== 'score-partwise') throw new Error('Nur MusicXML (score-partwise) wird gelesen. MuseScore-Dateien bitte als .mxl exportieren.');
  const partNames = new Map(), accompaniment = new Set();
  for (const sp of root.querySelectorAll('part-list > score-part')) {
    const id = sp.getAttribute('id');
    partNames.set(id, text(sp, 'part-name') || id);
    if (isAccompaniment(sp)) accompaniment.add(id);
  }
  const parts = children(root, 'part');
  const measures = [];
  parts.forEach((part, p) => parsePart(part, p).forEach((m, i) => {
    const t = measures[i];
    if (!t) { measures.push(m); return; }
    t.length = Math.max(t.length, m.length); t.notes.push(...m.notes);
    if (!t.tempos.length) t.tempos = m.tempos;
    t.fermatas.push(...m.fermatas);
    for (const [k, v] of Object.entries(m.nav)) if (v && !t.nav[k]) t.nav[k] = v;
  }));
  if (!measures.length) throw new Error('Keine Noten gefunden');
  extendFirstEndings(measures);
  resolveCodaSymbols(measures);

  // Ausschreiben
  const expanded = [], bars = [], fermatas = [], seen = new Map();
  let tempos = [], offset = 0;
  for (const i of playOrder(measures)) {
    const m = measures[i], verse = (seen.get(i) ?? 0) + 1;
    seen.set(i, verse);
    const verses = new Map();
    for (const n of m.notes) { const v = Math.max(0, ...Object.keys(n.lyrics).map(Number)); verses.set(n.key, Math.max(verses.get(n.key) ?? 0, v)); }
    bars.push({ start: offset, length: m.length, number: m.number, clicks: clickOffsets(m), beatLength: m.beatLength });
    for (const [pos, bpm] of m.tempos) if (tempos.at(-1)?.bpm !== bpm) tempos.push({ beat: offset + pos, bpm });
    fermatas.push(...m.fermatas.map(([a, b]) => [offset + a, offset + b]));
    for (const n of m.notes) {
      // Weniger Strophen als Durchläufe: erste Strophe wiederholen
      const keys = Object.keys(n.lyrics).map(Number);
      const lyric = verse <= (verses.get(n.key) ?? 0) ? n.lyrics[verse] : keys.length ? n.lyrics[Math.min(...keys)] : undefined;
      expanded.push({ ...n, start: offset + n.start, lyric });
    }
    offset += m.length;
  }
  if (!tempos.length || tempos[0].beat > 0) tempos.unshift({ beat: 0, bpm: tempos[0]?.bpm ?? 120 });
  const timing = applyFermatas(fermatas, tempos);

  // Haltebögen zusammenfassen
  expanded.sort((a, b) => a.start - b.start);
  const merged = [], open = new Map();
  for (const n of expanded) {
    const id = `${n.key}/${n.midi}`, previous = open.get(id);
    if (n.tieStop && previous && Math.abs(previous.start + previous.duration - n.start) < 1e-3) {
      previous.duration += n.duration;
      if (!n.tieStart) open.delete(id);
      continue;
    }
    merged.push(n);
    if (n.tieStart) open.set(id, n); else open.delete(id);
  }
  if (!merged.length) throw new Error('Keine Noten gefunden');

  // Nebenstimmen mit wenigen Noten der ähnlichsten Hauptstimme desselben Parts zuschlagen
  const byKey = new Map();
  for (const n of merged) { if (!byKey.has(n.key)) byKey.set(n.key, []); byKey.get(n.key).push(n); }
  const medianOf = list => { const s = list.map(n => n.midi).sort((a, b) => a - b); return s[s.length >> 1]; };
  const minNotes = Math.max(8, merged.length / 50);
  const mains = [...byKey].filter(([, l]) => l.length >= minNotes);
  for (const [key, list] of [...byKey]) {
    if (list.length >= minNotes) continue;
    const n0 = list[0], m = medianOf(list);
    const candidates = mains.filter(([, l]) => l[0].part === n0.part), same = candidates.filter(([, l]) => l[0].staff === n0.staff);
    const pool = same.length ? same : candidates;
    if (!pool.length) continue;
    const [target] = pool.reduce((a, b) => Math.abs(medianOf(a[1]) - m) <= Math.abs(medianOf(b[1]) - m) ? a : b);
    byKey.get(target).push(...list); byKey.delete(key);
  }

  // Schläge → Sekunden
  const segments = [];
  for (const t of timing) {
    const s = segments.at(-1);
    segments.push({ beat: t.beat, seconds: s ? s.seconds + (t.beat - s.beat) * 60 / s.bpm : 0, bpm: t.bpm });
  }
  const seconds = b => { const s = segments.findLast(s => s.beat <= b + 1e-9) ?? segments[0]; return s.seconds + (b - s.beat) * 60 / s.bpm; };

  // Spuren von hoch nach tief, Namen wie in der App
  const stats = [...byKey].map(([key, list]) => {
    const pitched = list.filter(n => !n.clap), s = (pitched.length ? pitched : list).map(n => n.midi).sort((a, b) => a - b);
    return { key, list, part: list[0].part, median: s[s.length >> 1], lowest: s[0], highest: s.at(-1) };
  }).sort((a, b) => b.median - a.median);
  const multiPart = new Set(stats.map(s => s.part)).size > 1, satb = stats.length === 4 ? ['Sopran', 'Alt', 'Tenor', 'Bass'] : null;
  const voices = stats.map((s, i) => {
    const id = parts[s.part].getAttribute('id'), partName = partNames.get(id) ?? 'Stimme';
    const inPart = stats.filter(t => t.part === s.part);
    const name = satb && (!multiPart || inPart.length > 1) ? satb[i]
      : multiPart ? (inPart.length > 1 ? `${partName} ${inPart.indexOf(s) + 1}` : partName) : `Stimme ${i + 1}`;
    const notes = s.list.sort((a, b) => a.start - b.start).map(n => ({ start: seconds(n.start), end: seconds(n.start + n.duration), midi: n.midi,
      ...(n.lyric && { lyric: n.lyric }), ...(n.clap && { clap: true }) }));
    return { name, label: name, notes, median: s.median, lowest: s.lowest, highest: s.highest, accompaniment: accompaniment.has(id),
      lyrics: notes.some(n => n.lyric) };
  });
  const singers = voices.filter(v => !v.accompaniment);
  const suggested = voices.indexOf((singers.length ? singers : voices).at(-1));
  return {
    title, voices, suggested, duration: seconds(offset), bpm: tempos[0].bpm,
    bars: bars.map(b => ({ time: seconds(b.start), end: seconds(b.start + b.length), number: b.number,
      clicks: b.clicks.filter(c => c < b.length - 1e-6).map((c, k) => ({ time: seconds(b.start + c), strong: k === 0 })),
      beats: Array.from({ length: Math.max(0, Math.ceil(b.length / b.beatLength - 1e-6)) }, (_, k) => seconds(b.start + k * b.beatLength)) })),
  };
}

/** Eingebaute, selbst geschriebene Kadenz (C F G C | a d G C), zweimal, Viertel = 80. */
export function demoScore() {
  const lines = [[64, 65, 62, 64, 64, 65, 62, 60], [60, 60, 59, 60, 60, 62, 59, 55], [55, 57, 55, 55, 57, 57, 55, 52], [48, 41, 43, 48, 45, 50, 43, 48]];
  const names = ['Sopran', 'Alt', 'Tenor', 'Bass'];
  const voices = lines.map((line, v) => {
    const notes = [...line, ...line].map((midi, i) => ({ start: i * 1.5, end: i * 1.5 + 1.5, midi }));
    const s = [...line].sort((a, b) => a - b);
    return { name: names[v], label: names[v], notes, median: s[4], lowest: s[0], highest: s.at(-1), accompaniment: false, lyrics: false };
  });
  const bars = Array.from({ length: 8 }, (_, i) => ({ time: i * 3, end: i * 3 + 3, number: String(i + 1),
    clicks: [0, 1, 2, 3].map(k => ({ time: i * 3 + k * 0.75, strong: k === 0 })), beats: [0, 1, 2, 3].map(k => i * 3 + k * 0.75) }));
  return { title: 'Übung: Kadenz in C-Dur', voices, suggested: 3, duration: 24, bpm: 80, bars };
}
