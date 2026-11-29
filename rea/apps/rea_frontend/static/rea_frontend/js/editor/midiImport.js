/**
 * midiImport.js
 *
 * Read a Standard MIDI File and turn it into bars of this editor's score.
 *
 * Why this exists: entering a melody note by note is the slowest thing in the
 * editor, and every teacher who writes exercises already has them somewhere —
 * in a notation program, in a DAW, in a folder of MIDI files.  Importing one
 * is not a different way to write an exercise, it is the same exercise
 * arriving already written.
 *
 * What it deliberately does *not* try to be is a general MIDI importer.  A REA
 * exercise is a single melodic line with plain durations; a MIDI file can hold
 * sixteen channels of overlapping polyphony with tuplets and tempo curves.
 * The conversion therefore reduces rather than refuses, and says in its report
 * exactly what it reduced, so a teacher can see what they are getting before
 * it replaces the score they have open:
 *
 *   - every track is merged into one timeline (a melody exported from a
 *     notation program is often alone on track 2, with track 1 holding only
 *     the tempo map)
 *   - notes sounding together become their top note, which is the melody in
 *     all but pathological cases
 *   - starts and ends snap to a thirty-second-note grid, so a lightly
 *     humanised performance still lands on written note values (dotted ones
 *     included)
 *   - bars are cut at the file's time signature and every one is filled to
 *     it, with rests where nothing sounds
 *
 * There is no dependency here, and there is deliberately not going to be one:
 * a MIDI file is a length-prefixed byte format, the whole reader is under a
 * hundred lines, and it runs on a file the user chose from their own disk.
 */

// `midiToToken` is the inverse of notation.js's own `noteTokenToMidi`, and
// lives beside it: the editor needs it too, to respell a note it has moved
// by a semitone.
import { midiToToken } from "../notation.js?v=185";
import { LETTERS, blankBar, blankEvent } from "./scoreDoc.js?v=185";

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

class Reader {
  constructor(view, pos = 0) { this.v = view; this.p = pos; }
  u8() { return this.v.getUint8(this.p++); }
  u16() { const n = this.v.getUint16(this.p); this.p += 2; return n; }
  u32() { const n = this.v.getUint32(this.p); this.p += 4; return n; }
  str(n) {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8());
    return s;
  }
  /** MIDI's variable-length quantity: seven bits per byte, high bit continues. */
  varint() {
    let n = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.u8();
      n = (n << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return n;
  }
}

/**
 * Parse a Standard MIDI File into a flat, absolute-time note list.
 *
 * @param {ArrayBuffer} buffer
 * @returns {{ticksPerQuarter, tempoBpm, timeSignature, notes, trackCount}}
 *          notes are `{ start, duration, midi, velocity }` in ticks, sorted.
 * @throws {Error} with a message meant to be shown to the user
 */
export function parseMidi(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 14) throw new Error("That file is too short to be a MIDI file.");
  const r = new Reader(view);
  if (r.str(4) !== "MThd") throw new Error("That doesn't look like a MIDI file (no MThd header).");
  const headerLength = r.u32();
  r.u16();                       // format 0/1/2 — the merge below covers all three
  const trackCount = r.u16();
  const division = r.u16();
  r.p = 8 + headerLength;        // headers may be longer than the 6 bytes we read

  if (division & 0x8000) {
    // SMPTE timecode division: frames per second and ticks per frame, with no
    // musical beat behind it at all.  Nothing in this editor's world (which is
    // written in note values) can be recovered from that honestly.
    throw new Error("This MIDI file is timed in SMPTE frames rather than beats, so it has no note values to import.");
  }
  const ticksPerQuarter = division || 480;

  let tempoBpm = null;
  let timeSignature = { numerator: 4, denominator: 4 };
  const notes = [];

  for (let t = 0; t < trackCount && r.p < view.byteLength; t++) {
    if (r.str(4) !== "MTrk") break;            // a malformed tail is not fatal
    const length = r.u32();
    const end = r.p + length;
    let time = 0;
    let status = 0;
    const sounding = new Map();                // midi -> { start, velocity }

    while (r.p < end) {
      time += r.varint();
      let b = r.u8();
      if (b & 0x80) status = b; else r.p--;    // running status: reuse the last
      const type = status & 0xf0;

      if (status === 0xff) {                   // meta
        const metaType = r.u8();
        const len = r.varint();
        const at = r.p;
        if (metaType === 0x51 && len === 3) {
          const usPerQuarter = (view.getUint8(at) << 16) | (view.getUint8(at + 1) << 8) | view.getUint8(at + 2);
          // The first tempo in the file wins.  A tempo map is a curve and the
          // exercise has one number; taking the opening tempo is the reading
          // that matches how the piece starts.
          if (tempoBpm == null && usPerQuarter > 0) tempoBpm = Math.round(60000000 / usPerQuarter);
        } else if (metaType === 0x58 && len >= 2) {
          timeSignature = {
            numerator: view.getUint8(at) || 4,
            denominator: Math.pow(2, view.getUint8(at + 1)) || 4,
          };
        }
        r.p = at + len;
      } else if (status === 0xf0 || status === 0xf7) {
        r.p += r.varint();                     // sysex — nothing here for us
      } else if (type === 0x90 || type === 0x80) {
        const midi = r.u8();
        const velocity = r.u8();
        // A note-on at velocity zero is a note-off; every sequencer that uses
        // running status writes them that way.
        if (type === 0x90 && velocity > 0) {
          sounding.set(midi, { start: time, velocity });
        } else {
          const on = sounding.get(midi);
          if (on) {
            sounding.delete(midi);
            if (time > on.start) notes.push({ start: on.start, duration: time - on.start, midi, velocity: on.velocity });
          }
        }
      } else if (type === 0xc0 || type === 0xd0) {
        r.u8();                                // one data byte
      } else if (type >= 0x80 && type <= 0xe0) {
        r.p += 2;                              // two data bytes
      } else {
        r.p = end;                             // lost the thread — abandon this track
      }
    }
    r.p = end;
  }

  if (!notes.length) throw new Error("That MIDI file has no notes in it.");
  notes.sort((a, b) => a.start - b.start || b.midi - a.midi);
  return { ticksPerQuarter, tempoBpm, timeSignature, notes, trackCount };
}

// ---------------------------------------------------------------------------
// Timing -> written note values
// ---------------------------------------------------------------------------

/** The finest step a note is placed on: a thirty-second note. */
const GRID_PER_WHOLE = 32;

/**
 * The note values a length can be written as, in grid steps, longest first —
 * the plain values and their dotted forms.  Greedy from the top writes any
 * whole number of steps, and writes the common lengths (a dotted quarter, a
 * dotted half) as the one note a musician would.
 */
const WRITABLE = [32, 24, 16, 12, 8, 6, 4, 3, 2, 1];

/** A length in grid steps as the note values that add up to it. */
function spell(steps) {
  const out = [];
  let left = steps;
  for (const v of WRITABLE) {
    while (left >= v) { out.push(v / GRID_PER_WHOLE); left -= v; }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The conversion
// ---------------------------------------------------------------------------

/**
 * Turn a parsed MIDI file into bars for a score document.
 *
 * Every bar comes out exactly as long as the file's time signature says,
 * because that is what makes it read as the piece it is: starts and ends are
 * placed on a thirty-second-note grid, the silence between notes is written
 * as rests (from the barline, so a melody starting on an upbeat starts on
 * it), and a note held across a barline is written as two notes, one either
 * side of it — the score has no ties, and cutting the note off instead left
 * a gap the next bar never accounted for.
 *
 * @param {object} parsed        from `parseMidi`
 * @param {object} opts
 * @param {string} opts.system   "relative" | "absolute" — what a blank bar needs
 * @param {Array}  opts.keySignature  the score's key signature, for spelling
 * @param {object} [opts.template]    a bar to inherit clef/rhythm/key from
 * @returns {{bars, report}}  `report` is what to tell the teacher
 */
export function midiToBars(parsed, { system, keySignature, template = null }) {
  const { ticksPerQuarter, timeSignature, notes } = parsed;
  const ticksPerWhole = ticksPerQuarter * 4;
  const ticksPerStep = ticksPerWhole / GRID_PER_WHOLE;
  const stepsPerBar = Math.max(1, Math.round(GRID_PER_WHOLE * timeSignature.numerator / timeSignature.denominator));
  const toStep = (ticks) => Math.round(ticks / ticksPerStep);

  // --- reduce to one line: the top note of anything sounding together ------
  // "Together" allows a little slop: a chord played on a keyboard is three
  // notes within a few milliseconds of each other, not three at one tick.
  const together = Math.max(1, Math.round(ticksPerQuarter / 16));
  const line = [];
  let chords = 0;
  notes.forEach((n) => {
    const last = line[line.length - 1];
    if (last && n.start - last.start <= together) {
      chords += 1;
      if (n.midi > last.midi) { last.midi = n.midi; last.velocity = n.velocity; }
      last.end = Math.max(last.end, n.start + n.duration);
      return;
    }
    line.push({ start: n.start, end: n.start + n.duration, midi: n.midi, velocity: n.velocity });
  });

  // --- onto the grid -------------------------------------------------------
  // A note ends where the next begins if it overlaps it (legato playing), and
  // a silence shorter than a sixteenth before the next note is articulation —
  // the space around a detached note — so the note is held through it rather
  // than every staccato phrase becoming rest-note-rest-note.
  const placed = [];
  line.forEach((n, i) => {
    const start = toStep(n.start);
    let end = Math.max(start + 1, toStep(n.end));
    const next = line[i + 1];
    if (next) {
      const nextStart = toStep(next.start);
      if (end > nextStart || nextStart - end < 2) end = Math.max(start + 1, nextStart);
    }
    if (placed.length && start < placed[placed.length - 1].end) return;   // collapsed onto the last
    placed.push({ start, end, midi: n.midi, velocity: n.velocity });
  });

  // --- into bars -------------------------------------------------------------
  const bars = [];
  let previousBar = template;
  const barFor = (index) => {
    while (bars.length <= index) {
      const bar = blankBar(system, previousBar);
      bars.push(bar);
      previousBar = bar;
    }
    return bars[index];
  };

  // The music starts at the barline before its first note, so an upbeat is a
  // rest and then the note, in the bar it belongs to.
  const origin = placed.length ? Math.floor(placed[0].start / stepsPerBar) * stepsPerBar : 0;
  let previousEvent = null;
  let rests = 0;
  let skipped = 0;
  let split = 0;

  /** Write `from`..`to` (grid steps from the origin) as one note or a rest,
   *  cut at every barline it crosses and spelled as written values. */
  const write = (from, to, make) => {
    let at = from;
    let pieces = 0;
    while (at < to) {
      const barIndex = Math.floor(at / stepsPerBar);
      const barEnd = (barIndex + 1) * stepsPerBar;
      const upto = Math.min(to, barEnd);
      const bar = barFor(barIndex);
      spell(upto - at).forEach((duration) => {
        const event = make(duration);
        bar.events.push(event);
        previousEvent = event;
        pieces += 1;
      });
      at = upto;
    }
    return pieces;
  };
  const rest = (duration) => {
    rests += 1;
    return blankEvent(previousEvent, { is_rest: true, note_name: "", duration });
  };

  let cursor = 0;
  placed.forEach((n) => {
    const start = n.start - origin;
    const end = n.end - origin;
    if (start > cursor) write(cursor, start, rest);
    const token = midiToToken(n.midi, keySignature);
    if (!token) {
      skipped += 1;
      write(start, end, rest);
    } else {
      const pieces = write(start, end, (duration) => blankEvent(previousEvent, {
        note_name: token.name,
        is_rest: false,
        duration,
        // The score's volume is on MIDI's own 0-127 scale, so velocity carries
        // across unchanged.
        volume: Math.max(0, Math.min(127, n.velocity)),
      }));
      if (pieces > 1) split += 1;
    }
    cursor = end;
  });
  // The last bar is filled to its barline, so it is a whole bar too.
  if (cursor % stepsPerBar) write(cursor, Math.ceil(cursor / stepsPerBar) * stepsPerBar, rest);

  if (!bars.length) bars.push(blankBar(system, template));

  const report = {
    bars: bars.length,
    notes: bars.reduce((n, b) => n + b.events.filter((e) => !e.is_rest).length, 0),
    rests,
    chords,
    skipped,
    split,
    tempoBpm: parsed.tempoBpm,
    timeSignature,
    tracks: parsed.trackCount,
  };
  return { bars, report };
}

/** The report as one sentence a teacher can act on. */
export function describeImport(report) {
  const bits = [
    `${report.notes} note${report.notes === 1 ? "" : "s"} in ${report.bars} bar${report.bars === 1 ? "" : "s"}`,
    `${report.timeSignature.numerator}/${report.timeSignature.denominator}`,
  ];
  if (report.tempoBpm) bits.push(`${report.tempoBpm} bpm`);
  if (report.rests) bits.push(`${report.rests} rest${report.rests === 1 ? "" : "s"}`);
  if (report.chords) bits.push(`${report.chords} chord note${report.chords === 1 ? "" : "s"} reduced to the top line`);
  if (report.split) bits.push(`${report.split} note${report.split === 1 ? "" : "s"} held across a barline, written as two`);
  if (report.skipped) bits.push(`${report.skipped} note${report.skipped === 1 ? "" : "s"} out of range and dropped`);
  return bits.join(" · ");
}

export { LETTERS, midiToToken };
