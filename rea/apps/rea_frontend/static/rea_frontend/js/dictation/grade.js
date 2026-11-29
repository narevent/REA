/**
 * grade.js — a student's dictation, marked against the teacher's score.
 *
 * A dictation is right note by note: the right pitch, at the right moment,
 * for the right length.  So both scores are read as the notes each staff
 * sounds — where in the piece each starts (in ticks from the beginning), what
 * it sounds, how long — and the teacher's notes are looked for in the
 * student's, staff by staff.  Voices are not compared one by one: a student
 * who wrote the alto's notes in voice 1 of a single-voice line heard them
 * perfectly well.
 *
 * Pitches are compared by what they sound, so B♭ and A♯ are the same answer;
 * a dictation tests the ear, and the ear cannot tell them apart.
 *
 * Each of the teacher's notes earns
 *   1    the pitch and the rhythm both right,
 *   0.5  the right pitch at the right moment but held for the wrong length,
 *   0    nothing at that moment, or the wrong pitch there,
 * and every note the student wrote where the teacher wrote none counts
 * against them, so filling every beat with notes is not a way to score.
 * Plain data in, plain data out — tested in `tests/dictation/grade.mjs`.
 */

import * as S from "./score.js?v=185";

/** Every note of a score, staff by staff: `{id, staffKey, staff, abs, ticks, midis}`.
 *  Tied notes are one note, as long as the tie makes them. */
export function soundingNotes(score) {
  // Staves are matched by their place in the score, not by id: an answer
  // typed into a fresh score is still the same first staff.
  const order = new Map(S.staves(score).map((s, i) => [s.key, i]));
  const items = S.allEvents(score).filter((item) => !item.event.rest);
  items.sort((a, b) => a.abs - b.abs);
  const out = [];
  const open = new Map();   // staffKey:voice -> note still tied on
  items.forEach((item) => {
    const voiceKey = `${item.staffKey}:${item.voice}`;
    const midis = item.event.pitches.map(S.pitchMidi).sort((a, b) => a - b);
    const ticks = item.absEnd - item.abs;
    const held = open.get(voiceKey);
    if (held && held.end === item.abs && sameMidis(held.midis, midis)) {
      held.ticks += ticks;
      held.end += ticks;
      held.ids.push(item.event.id);
    } else {
      const note = { id: item.event.id, ids: [item.event.id], staffKey: item.staffKey, staff: order.get(item.staffKey), abs: item.abs, end: item.absEnd, ticks, midis };
      out.push(note);
      open.set(voiceKey, note);
    }
    const tied = item.event.pitches.length && item.event.pitches.every((p) => p.tie);
    if (!tied) open.delete(voiceKey);
  });
  return out;
}

function sameMidis(a, b) {
  return a.length === b.length && a.every((m, i) => m === b[i]);
}

/**
 * Mark `answer` against `key`.
 *
 * @returns {{
 *   score: number,            0-100
 *   right: number, half: number, wrong: number, missing: number, extra: number, total: number,
 *   marks: Map<string, "right"|"half"|"wrong"|"extra">,   per event id of the answer
 *   missed: Array<object>,    the teacher's notes nothing in the answer matched
 * }}
 */
export function gradeDictation(key, answer, { given: gift = null } = {}) {
  // Notes handed to the student on the sheet (see `answerSheet`) are not
  // theirs to be marked on: neither the teacher's copy nor the student's.
  const handed = new Set(gift ? soundingNotes(gift).map((n) => `${n.staff}@${n.abs}`) : []);
  const unhanded = (n) => !handed.has(`${n.staff}@${n.abs}`);
  const wanted = soundingNotes(key).filter(unhanded);
  const given = soundingNotes(answer).filter(unhanded);
  const byPlace = new Map();
  given.forEach((n) => {
    const place = `${n.staff}@${n.abs}`;
    if (!byPlace.has(place)) byPlace.set(place, []);
    byPlace.get(place).push(n);
  });

  const marks = new Map();
  const used = new Set();
  const missed = [];
  let right = 0;
  let half = 0;
  let wrong = 0;
  let missing = 0;
  const mark = (note, kind) => note.ids.forEach((id) => marks.set(id, kind));

  wanted.forEach((w) => {
    const candidates = (byPlace.get(`${w.staff}@${w.abs}`) || []).filter((n) => !used.has(n));
    if (!candidates.length) { missing += 1; missed.push(w); return; }
    // At one moment a staff may sound several notes (two voices, or a chord
    // written as two voices); the one that matches best is the answer.
    const pitched = candidates.find((n) => sameMidis(n.midis, w.midis) && n.ticks === w.ticks)
      || candidates.find((n) => sameMidis(n.midis, w.midis))
      || candidates.find((n) => n.midis.some((m) => w.midis.includes(m)))
      || candidates[0];
    used.add(pitched);
    if (sameMidis(pitched.midis, w.midis)) {
      if (pitched.ticks === w.ticks) { right += 1; mark(pitched, "right"); }
      else { half += 1; mark(pitched, "half"); }
    } else {
      wrong += 1;
      mark(pitched, "wrong");
      missed.push(w);
    }
  });
  let extra = 0;
  given.forEach((n) => { if (!used.has(n)) { extra += 1; mark(n, "extra"); } });

  const total = wanted.length;
  const points = right + half * 0.5;
  const out = Math.max(1, total + extra);
  return {
    score: total ? Math.round((points / out) * 100) : 0,
    right, half, wrong, missing, extra, total,
    marks, missed,
  };
}

/**
 * The sheet a student writes on: the teacher's score with its music taken
 * out — the same parts, measures, keys, time signatures, clefs, pickup and
 * repeats, every measure a rest.  The first note of each staff is given, as a
 * teacher gives it before a dictation starts.
 */
export function answerSheet(score, { giveFirstNote = true } = {}) {
  const sheet = S.clone(score);
  sheet.measures.forEach((measure) => {
    Object.values(measure.staves || {}).forEach((staff) => {
      staff.voices = [[], [], [], []];
    });
  });
  S.normalise(sheet);
  if (giveFirstNote) {
    const firsts = new Map();
    S.allEvents(score).forEach((item) => {
      if (item.event.rest) return;
      const known = firsts.get(item.staffKey);
      if (!known || item.abs < known.abs) firsts.set(item.staffKey, item);
    });
    firsts.forEach((item) => {
      const pitches = item.event.pitches.map((p) => Object.assign({}, p, { tie: false }));
      S.writeNote(sheet, { mi: item.mi, staffKey: item.staffKey, voice: 0, tick: item.start },
        { pitches, dur: item.event.dur, dots: item.event.dots || 0 });
    });
    S.normalise(sheet);
  }
  return sheet;
}
