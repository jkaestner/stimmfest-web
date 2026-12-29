// Hörübung wie in der App (EarTrainer.swift / EarTrainingView.swift): Ein zufälliger Ton (C-Dur, aus den
// Übungstönen) erklingt kurz–lang; man singt ihn nach und hält ihn. Getroffen ist er nach 0,3 s auf ±40 Cent.
// Liegt er außerhalb des Singbereichs, tippt man „Zu hoch“ / „Zu tief“. Bewertet werden Suchzeit (ab dem
// ersten gesungenen Ton) und Haltedauer; unsichere Töne kommen öfter, bis alle sicher sind.
// Singbereich = „Mein Stimmumfang“ der Einstellungen.

const HIT_SECONDS = 0.3, TOLERANCE = 0.4, FULL_HOLD = 2.0, SECURE = 0.8;
const KEY_LOW = 36, KEY_HIGH = 72;   // Tastatur C2–C5 wie in der App
const NATURAL = [0, 2, 4, 5, 7, 9, 11];
const isNatural = m => NATURAL.includes(((m % 12) + 12) % 12);
const CLEFS = { bass: 'Bassschlüssel', treble8: 'Violinschlüssel 8 (Tenor)', treble: 'Violinschlüssel' };

export function initEar(api) {
  const { $, noteName, toMidi } = api;
  const store = (k, v) => { try { localStorage.setItem(`stimmfest.ear.${k}`, v); } catch {} };
  const stored = k => localStorage.getItem(`stimmfest.ear.${k}`);

  // ---------- Einstellungen ----------
  let mode = stored('mode') === 'reading' ? 'reading' : 'hearing';
  let clef = CLEFS[stored('clef')] ? stored('clef') : 'bass';
  let playLow = +(stored('playLow') ?? NaN), playHigh = +(stored('playHigh') ?? NaN);
  const singRange = () => api.voiceRange();
  const playRange = () => {
    const [lo, hi] = singRange();
    const a = Number.isFinite(playLow) ? playLow : lo, b = Number.isFinite(playHigh) ? playHigh : hi;
    return [Math.min(a, b, lo), Math.max(a, b, hi)];
  };
  const candidates = () => { const [lo, hi] = playRange(); const r = []; for (let m = lo; m <= hi; m++) if (isNatural(m)) r.push(m); return r; };
  const outside = m => { const [lo, hi] = singRange(); return m > hi ? 'high' : m < lo ? 'low' : null; };

  // ---------- Zustand ----------
  let phase = 'idle', target = null, sung = null, hitProgress = 0, holdSeconds = 0, lastResult = null;
  let tries = 0, hits = 0, weights = new Map(), showName = false, showDirection = false, playTone = false;
  let timer = null, ignoreUntil = Infinity, searchStart = null, decisionStart = null, runStart = null, lastCorrect = 0;
  let sound = null, startedMic = false, editingPlay = false;
  const now = () => api.ctx().currentTime;
  const weight = m => weights.get(m) ?? 1;
  const chance = m => { const w = weight(m); return w < SECURE ? 0.25 * w : w * w; };
  const running = () => phase !== 'idle';
  const later = (seconds, f) => { clearTimeout(timer); timer = setTimeout(f, seconds * 1000); };

  function silence() {
    if (!sound) return;
    const g = sound; sound = null;
    try { g.gain.cancelScheduledValues(now()); g.gain.setTargetAtTime(0, now(), 0.02); } catch {}
    setTimeout(() => g.disconnect(), 300);
  }

  async function start() {
    if (!candidates().length) return;
    api.pauseScore();
    await api.ensureAudio();
    if (!api.micOn()) { await api.startMic(); startedMic = true; }
    await api.route();
    weights = new Map(); tries = 0; hits = 0; lastResult = null;
    api.listeners.add(receive);
    next();
  }
  function stop() {
    clearTimeout(timer); timer = null; silence();
    api.listeners.delete(receive);
    phase = 'idle'; target = null; sung = null; ignoreUntil = Infinity;
    // Wie beim Mikrofon-Knopf: danach die Ausgabe neu einstellen. Sonst bleibt am iPhone der Telefonkanal der
    // Echounterdrückung ohne Mikrofon hängen und knattert, bis die App geschlossen wird (vom User gehört).
    if (startedMic) { startedMic = false; api.stopMic(); api.guarded(api.route)(); }
    render();
  }
  function skip() {
    if (!running()) return;
    if (phase === 'holding') finish();
    else if (target != null && phase !== 'result') { record({ midi: target, hit: false, reaction: 0, hold: 0, score: 0 }); next(); }
    else next();
  }
  function judge(j) {
    if (!running() || target == null || (phase !== 'singing' && phase !== 'listening')) return;
    clearTimeout(timer); silence();
    const correct = outside(target) === j;
    if (correct) hits++;
    // Wie beim Singen: lange überlegen kostet Punkte (Zeit für den Finger ist frei)
    const decision = decisionStart != null ? Math.max(0, now() - decisionStart) : 0;
    const speed = Math.min(1, Math.max(0, 1 - (decision - 1) / 3));
    record({ midi: target, hit: correct, judged: j, reaction: decision, hold: 0, score: correct ? 0.5 + 0.5 * speed : 0 });
    phase = 'result'; render();
    later(correct ? 1.2 : 2.2, () => { if (phase === 'result') next(); });
  }
  function replay() {
    if (!running() || (phase !== 'singing' && phase !== 'listening')) return;
    if (mode === 'reading' && !playTone) { playTone = true; }
    play();
  }

  function next() {
    clearTimeout(timer);
    const options = candidates();
    if (!options.length) return stop();
    // Gewichtet zufällig, möglichst nicht zweimal derselbe
    const pool = options.length > 1 ? options.filter(m => m !== target) : options;
    let r = Math.random() * Math.max(pool.reduce((a, m) => a + chance(m), 0), 1e-9), pick = pool.at(-1);
    for (const m of pool) { r -= chance(m); if (r < 0) { pick = m; break; } }
    target = pick; searchStart = null; decisionStart = null; showDirection = false; playTone = false;   // Tonname bleibt an, bis man ihn ausschaltet
    play();
  }
  /** Kurz (Achtel) – lang (Viertel), danach auf den gesungenen Ton warten. Vom Blatt ohne Klavierton: nur zeigen. */
  function play() {
    if (target == null) return;
    clearTimeout(timer); silence();
    runStart = null; hitProgress = 0; holdSeconds = 0;
    if (mode === 'reading' && !playTone) {
      ignoreUntil = now();
      if (decisionStart == null) decisionStart = now();
      phase = 'singing'; render(); return;
    }
    phase = 'listening'; ignoreUntil = Infinity; render();
    const c = api.ctx(), at = c.currentTime + 0.05, short = 0.28, gap = 0.06, long = 0.6, toneEnd = at + short + gap + long;
    const g = c.createGain(); g.gain.value = 0.7; g.connect(api.out()); sound = g;
    api.tone({ midi: target }, at, at + short, g);
    api.tone({ midi: target }, at + short + gap, toneEnd, g);
    later(toneEnd - c.currentTime, () => {
      if (phase !== 'listening') return;
      // Nachklang (Raum, Echo, Bluetooth-Verzögerung) nicht als Gesang werten
      ignoreUntil = toneEnd + api.totalDelay() + 0.2;
      if (decisionStart == null) decisionStart = toneEnd;
      phase = 'singing'; render();
    });
  }

  function receive(f) {
    if ((phase !== 'singing' && phase !== 'holding') || f.time < ignoreUntil || target == null) return;
    const midi = f.frequency ? toMidi(f.frequency) : null, time = f.time;
    sung = midi;
    if (midi != null && searchStart == null) searchStart = time;
    const correct = midi != null && Math.abs(midi - target) <= TOLERANCE;
    if (correct) { if (runStart == null) runStart = time; lastCorrect = time; }
    else if (runStart != null && time - lastCorrect > (phase === 'holding' ? 0.25 : 0.1)) {
      // Kurze Aussetzer der Erkennung überbrücken; sonst ist der Lauf zu Ende
      if (phase === 'holding') { holdSeconds = lastCorrect - runStart; finish(); return; }
      runStart = null; hitProgress = 0; holdSeconds = 0;
    }
    if (runStart != null) {
      const held = lastCorrect - runStart;
      if (phase === 'singing') {
        hitProgress = Math.min(1, held / HIT_SECONDS);
        if (held >= HIT_SECONDS) { phase = 'holding'; clearTimeout(timer); hits++; }
      } else {
        holdSeconds = held;
        if (held >= FULL_HOLD + 1) { finish(); return; }
      }
    }
    render();
  }
  function finish() {
    if (target == null || runStart == null) return;
    const reaction = Math.max(0, runStart - (searchStart ?? runStart)), hold = Math.max(holdSeconds, HIT_SECONDS);
    const holdScore = Math.min(1, (hold - HIT_SECONDS) / (FULL_HOLD - HIT_SECONDS));
    const speed = Math.min(1, Math.max(0, 1 - (reaction - 0.3) / 3));   // sofort = voll, nach 3 s Suchen nichts mehr
    record({ midi: target, hit: true, reaction, hold, score: 0.5 * holdScore + 0.5 * speed });
    phase = 'result'; render();
    later(1.2, () => { if (phase === 'result') next(); });
  }
  function record(result) {
    tries++; lastResult = result;
    // Gut getroffen → seltener (bis ×0,6), verfehlt → häufiger (×1,8)
    weights.set(result.midi, Math.min(6, Math.max(0.2, weight(result.midi) * (1.8 - 1.2 * result.score))));
  }

  // ---------- Anzeige ----------
  const css = name => getComputedStyle(document.body).getPropertyValue(name).trim();
  const GREEN = '#34c759', RED = '#ff3b30', ORANGE = '#ff9500';
  function canvas2d(c) {
    const d = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = Math.round(w * d); c.height = Math.round(h * d); }
    const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h);
    return { g, w, h };
  }
  function drawRing() {
    const { g, w, h } = canvas2d($('earRing')), r = Math.min(w, h) / 2 - 7, cx = w / 2, cy = h / 2;
    const wrong = phase === 'result' && lastResult && !lastResult.hit, done = phase === 'holding' || phase === 'result';
    const color = wrong ? RED : GREEN;
    g.lineWidth = 10; g.lineCap = 'round';
    g.strokeStyle = css('--line'); g.beginPath(); g.arc(cx, cy, r, 0, 2 * Math.PI); g.stroke();
    const part = done ? 1 : hitProgress;
    if (part > 0) { g.strokeStyle = color; g.beginPath(); g.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + part * 2 * Math.PI); g.stroke(); }
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const midi = phase === 'result' ? lastResult?.midi : target;
    if (done && midi != null) { g.fillStyle = color; g.font = 'bold 34px system-ui'; g.fillText(noteName(midi), cx, cy + 1); }
    else { g.font = '30px system-ui'; g.fillText('🎤', cx, cy + 1); }
  }
  /** Notenzeile mit Schlüssel und einer Note (Stammton) samt Hilfslinien. */
  function drawStaff(items) {
    const { g, w, h } = canvas2d($('earStaff')), fg = css('--fg') || '#000', gap = Math.min(12, h / 12);
    const step = m => { const o = Math.floor(m / 12), pc = ((m % 12) + 12) % 12; return o * 7 + NATURAL.indexOf(pc); };
    // Unterste Linie: Bass G2, Violin E4, Violin 8 (klingt eine Oktave tiefer) E3
    const base = step({ bass: 43, treble: 64, treble8: 52 }[clef]);
    // Notenzeile mittig; liegt eine Note weit darüber oder darunter, rückt die Zeile, damit sie sichtbar bleibt
    let bottom = h / 2 + 2 * gap;
    for (const it of items) {
      const s = step(it.midi) - base, margin = gap * 0.9;
      bottom = Math.max(bottom, margin + s * gap / 2);          // Notenkopf nicht über den oberen Rand
      bottom = Math.min(bottom, h - margin + s * gap / 2);      // … und nicht unter den unteren
    }
    bottom = Math.min(h - 3, Math.max(4 * gap + 3, bottom));
    const left = 6, right = w - 6;
    g.strokeStyle = fg; g.fillStyle = fg; g.lineWidth = 1;
    for (let i = 0; i < 5; i++) { const y = bottom - i * gap; g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke(); }
    g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    if (clef === 'bass') { g.font = `${gap * 3.6}px serif`; g.fillText('𝄢', left + gap * 1.5, bottom - gap * 0.9); }
    else {
      g.font = `${gap * 6.2}px serif`; g.fillText('𝄞', left + gap * 1.5, bottom + gap * 1.05);
      if (clef === 'treble8') { g.font = `bold ${gap * 1.1}px system-ui`; g.fillText('8', left + gap * 1.5, bottom + gap * 2.6); }
    }
    for (const it of items) {
      const s = step(it.midi) - base, y = bottom - s * gap / 2, x = w * 0.62;
      g.strokeStyle = fg; g.lineWidth = 1.2;
      for (let l = -2; l >= s; l -= 2) { const ly = bottom - l * gap / 2; g.beginPath(); g.moveTo(x - gap * 1.1, ly); g.lineTo(x + gap * 1.1, ly); g.stroke(); }
      for (let l = 10; l <= s; l += 2) { const ly = bottom - l * gap / 2; g.beginPath(); g.moveTo(x - gap * 1.1, ly); g.lineTo(x + gap * 1.1, ly); g.stroke(); }
      g.fillStyle = it.color; g.beginPath(); g.ellipse(x, y, gap * 0.66, gap * 0.48, -0.35, 0, 2 * Math.PI); g.fill();
      // Hals: bis zur Mittellinie nach oben (rechts am Kopf), darüber nach unten (links); mindestens bis zur Mittellinie
      const up = s < 4, sx = up ? x + gap * 0.6 : x - gap * 0.6, mid = bottom - 2 * gap;
      const end = up ? Math.min(y - gap * 3.5, mid) : Math.max(y + gap * 3.5, mid);
      g.strokeStyle = it.color; g.lineWidth = Math.max(1.2, gap * 0.11);
      g.beginPath(); g.moveTo(sx, y + (up ? -gap * 0.15 : gap * 0.15)); g.lineTo(sx, end); g.stroke();
    }
  }
  function staffItems() {
    if (phase === 'result') return lastResult ? [{ midi: lastResult.midi, color: lastResult.hit ? GREEN : RED }] : [];
    if (phase === 'holding') return target != null ? [{ midi: target, color: GREEN }] : [];
    if ((phase === 'singing' || phase === 'listening') && target != null && (mode === 'reading' || showName)) return [{ midi: target, color: css('--accent') }];
    return [];
  }
  function headline() {
    if (phase === 'holding') return `Getroffen – halten … ${holdSeconds.toFixed(1)} s`;
    if (phase === 'result' && lastResult) {
      const r = lastResult;
      if (r.judged) {
        const time = r.reaction >= 1 ? ` (nach ${r.reaction.toFixed(1)} s)` : '', side = outside(r.midi);
        if (r.hit) return `Richtig – liegt ${side === 'high' ? 'über' : 'unter'} deinem Singbereich${time}`;
        return side ? `Nein – liegt ${side === 'high' ? 'über' : 'unter'} deinem Singbereich` : 'Liegt in deinem Singbereich – den kannst du singen';
      }
      return r.hit ? `Nach ${r.reaction.toFixed(1)} s Suchen getroffen, ${r.hold.toFixed(1)} s gehalten` : 'Übersprungen';
    }
    return 'Sing den Ton';
  }
  function setText(id, t) { if ($(id).textContent !== t) $(id).textContent = t; }
  let frame = 0;
  function render() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; renderNow(); });
  }
  function renderNow() {
    const run = running(), active = phase === 'singing' || phase === 'listening';
    $('earIdle').hidden = run; $('earRun').hidden = !run;
    $('earStart').textContent = run ? 'Stopp' : 'Start';
    $('earStart').classList.toggle('stop', run);
    $('earStart').disabled = !run && !candidates().length;
    for (const id of ['earLow', 'earHigh', 'earReplay', 'earSkip', 'earName', 'earTone', 'earDir']) $(id).disabled = !run;
    $('earName').hidden = mode === 'reading'; $('earTone').hidden = mode !== 'reading';
    $('earName').classList.toggle('on', showName); $('earTone').classList.toggle('on', playTone); $('earDir').classList.toggle('on', showDirection);
    $('earReplay').textContent = mode === 'reading' && !playTone ? '🔊 Vorspielen' : '🔊 Nochmal';
    for (const b of document.querySelectorAll('#earMode button')) b.classList.toggle('on', b.dataset.mode === mode);
    $('earTitle').textContent = mode === 'reading' ? 'Vom Blatt singen' : 'Hörübung';
    setText('earIntro', mode === 'reading'
      ? 'Ein Ton steht in der Notenzeile – sing ihn vom Blatt und halte ihn. Hilfe „Klavierton“ (oder „Vorspielen“) spielt ihn vor.'
      : 'Ein Ton erklingt kurz – lang. Sing ihn nach und halte ihn. „Nochmal“ oder Tippen aufs Feld spielt ihn noch einmal.');
    if (run) {
      drawRing(); drawStaff(staffItems());
      setText('earHead', headline());
      // Hilfen: Tonname, Richtung
      let help = '', helpColor = '';
      if (active && target != null) {
        const parts = [];
        if (showName && mode === 'hearing') parts.push(noteName(target));
        if (showDirection) {
          if (sung == null) parts.push('sing …');
          else { const d = sung - target; parts.push(Math.abs(d) <= TOLERANCE ? '✓ passt' : d > 0 ? '↓ zu hoch – tiefer' : '↑ zu tief – höher'); helpColor = Math.abs(d) <= TOLERANCE ? GREEN : ORANGE; }
        }
        help = parts.join('   ');
      }
      setText('earHelp', help); $('earHelp').style.color = helpColor;
      setText('earSung', sung != null && phase !== 'result' ? `Du singst ${noteName(Math.round(sung))}` : '');
      setText('earScore', `Getroffen: ${hits} von ${tries + (phase === 'holding' ? 1 : 0)}`);
      setText('earMiss', lastResult && !lastResult.hit && phase !== 'result' ? `Vorher: ${noteName(lastResult.midi)} – nicht getroffen` : '');
    }
    renderKeys();
  }

  // ---------- Tastatur für Sing- und Übungsbereich ----------
  function renderKeys() {
    const [lo, hi] = singRange(), [plo, phi] = playRange();
    $('earEditSing').textContent = `Singbereich ${noteName(lo)}–${noteName(hi)}`;
    $('earEditPlay').textContent = `Übungstöne ${noteName(plo)}–${noteName(phi)}`;
    $('earEditSing').classList.toggle('on', !editingPlay); $('earEditPlay').classList.toggle('on', editingPlay);
    for (const k of $('earKeys').querySelectorAll('[data-midi]')) {
      const m = +k.dataset.midi, inSing = m >= lo && m <= hi, inPlay = m >= plo && m <= phi;
      k.classList.toggle('sing', inSing); k.classList.toggle('play', !inSing && inPlay);
      const bound = m === lo || m === hi || m === plo || m === phi;
      const label = k.querySelector('.lab');
      if (label) { label.textContent = (m % 12 === 0 || bound) ? noteName(m) : ''; label.classList.toggle('bound', bound); }
      const dot = k.querySelector('.kdot');
      if (dot) {
        const w = weights.get(m);
        dot.style.background = tries > 0 && w != null && inPlay ? (w < SECURE ? GREEN : w < 1.3 ? css('--dim') : w < 2.5 ? ORANGE : RED) : 'transparent';
      }
    }
    setText('earKeysHint', tries > 0 ? 'Punkte unter den Tasten: grün = sicher (kommt seltener), orange/rot = übt mehr.'
      : editingPlay ? 'Blass: daraus kommen die Töne. Taste tippen = Grenze setzen.' : 'Kräftig: was du singen kannst. Taste tippen = Grenze setzen.');
  }
  function buildKeys() {
    const whites = [], blacks = [];
    for (let m = KEY_LOW; m <= KEY_HIGH; m++) (isNatural(m) ? whites : blacks).push(m);
    const box = $('earKeys'); box.replaceChildren();
    const ww = 100 / whites.length;
    whites.forEach((m, i) => {
      const k = document.createElement('div'); k.className = 'wkey'; k.dataset.midi = m;
      k.style.left = `${i * ww}%`; k.style.width = `${ww}%`;
      const lab = document.createElement('span'); lab.className = 'lab'; const dot = document.createElement('span'); dot.className = 'kdot';
      k.append(lab, dot); box.append(k);
    });
    for (const m of blacks) {
      const below = whites.filter(x => x < m).length, k = document.createElement('div');
      k.className = 'bkey'; k.dataset.midi = m; k.style.left = `${below * ww - ww * 0.31}%`; k.style.width = `${ww * 0.62}%`;
      box.append(k);
    }
    box.onclick = e => {
      const k = e.target.closest('[data-midi]'); if (!k) return;
      setBound(+k.dataset.midi);
      if (!running()) api.guarded(async () => { await api.ensureAudio(); await api.route(); const c = api.ctx(), g = c.createGain(); g.gain.value = 0.7; g.connect(api.out()); api.tone({ midi: +k.dataset.midi }, c.currentTime + 0.01, c.currentTime + 0.8, g); setTimeout(() => g.disconnect(), 1200); })();
    };
  }
  /** Nächstgelegene Grenze des gewählten Bereichs auf die angetippte (weiße) Taste setzen; die Übungstöne umfassen den Singbereich. */
  function setBound(tapped) {
    const m = isNatural(tapped) ? tapped : tapped - 1;
    const nearest = ([lo, hi]) => m <= lo ? [m, hi] : m >= hi ? [lo, m] : (m - lo < hi - m ? [m, hi] : [lo, m]);
    if (editingPlay) {
      const [lo, hi] = nearest(playRange()), [slo, shi] = singRange();
      playLow = Math.min(lo, slo); playHigh = Math.max(hi, shi);
    } else {
      const [plo, phi] = playRange(), [lo, hi] = nearest(singRange());
      api.setVoiceRange(lo, hi);
      playLow = Math.min(plo, lo); playHigh = Math.max(phi, hi);
    }
    store('playLow', playLow); store('playHigh', playHigh);
    render();
  }

  // ---------- Bedienung ----------
  buildKeys();
  $('earStart').onclick = api.guarded(() => running() ? stop() : start());
  $('earLow').onclick = () => judge('low');
  $('earHigh').onclick = () => judge('high');
  $('earReplay').onclick = () => replay();
  $('earSkip').onclick = () => skip();
  $('earBox').onclick = e => { if (running() && !e.target.closest('button')) replay(); };
  $('earName').onclick = () => { showName = !showName; render(); };
  $('earDir').onclick = () => { showDirection = !showDirection; render(); };
  $('earTone').onclick = () => { if (!playTone) { playTone = true; play(); } else { playTone = false; render(); } };
  for (const b of document.querySelectorAll('#earMode button')) b.onclick = () => { mode = b.dataset.mode; store('mode', mode); render(); };
  $('earClef').replaceChildren(...Object.entries(CLEFS).map(([k, v]) => new Option(v, k, false, k === clef)));
  $('earClef').onchange = () => { clef = $('earClef').value; store('clef', clef); render(); };
  $('earEditSing').onclick = () => { editingPlay = false; render(); };
  $('earEditPlay').onclick = () => { editingPlay = true; render(); };
  render();
  return { stop, running, render };
}
