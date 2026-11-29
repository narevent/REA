/**
 * staveLayout.js
 *
 * How a REA score is drawn — the one copy of it.
 *
 * Two places put these exercises on a stave: the practice view a student
 * reads, and the editor a teacher writes in.  They want different things
 * *around* the notes (playback highlighting and a sung-pitch marker on one
 * side, selection and property annotations on the other) but the notes
 * themselves have to look the same in both, down to the pixel — a teacher who
 * cannot trust the editor's picture is editing blind.  So the measuring, the
 * wrapping, the accidental rules and the drawing live here, and each caller
 * adds only its own interaction layer on top.
 *
 * What is drawn is deliberately spare: five lines, barlines, noteheads, and
 * the two things a musician needs before they can read a single one of them —
 * the clef, and the key signature the bar is in.  No time signature (these
 * bars are phrases, not metrical measures) and — through the CSS that styles
 * `svg.rea-score` — no stems, flags or beams.  These are intonation
 * exercises: the eye should be on where the note sits and nothing else.
 * Rhythm still exists, in the playback and in the editor's inspector; it is
 * simply not drawn.
 *
 * The key signature comes from the bar's own `music_mode_chord`, which is why
 * it needs no separate switch per system: a relative exercise is in a real key
 * and gets its sharps or flats, while every absolute one is in C and gets
 * none.  Accidentals are then read against it the way a musician reads them —
 * an `f` in G major is the F♯ the signature already promised and is drawn
 * plain, an `fr` cancels it and is drawn with a natural.  Before the signature
 * was there, that natural had nothing to contradict and so was never drawn at
 * all: the note sounded natural and looked sharp.
 */

import {
  keyAccidentalCount, keyAccidentals, modeChordToVexKey, noteNameToVexflow,
  noteTokenToMidi, parseNoteToken,
} from "../notation.js?v=185";

/** Fixed metrics.  Changing one changes both views, which is the point. */
export const METRICS = {
  PX_PER_WHOLE: 260,
  STAVE_PADDING: 26,
  MIN_BAR_WIDTH: 120,
  BAR_GAP: 6,        // whitespace between adjacent bars
  STAVE_Y: 26,       // y of the stave's first line within its row
  ROW_HEIGHT: 100,   // vertical pitch of each wrapped row
  MARGIN: 10,        // left margin inside the SVG
  NOTE_SLOT: 26,     // horizontal room reserved per notehead
  CLEF_WIDTH: 32,    // room a drawn clef takes before the first note
  KEY_ACC_WIDTH: 10, // room each key-signature accidental takes
};

/** The accidental glyph for a sounded alteration, in semitones. */
const ALTERATION_TO_ACC = { "-2": "bb", "-1": "b", 0: "n", 1: "#", 2: "##" };

/**
 * Source clef names, as the library spells them, to VexFlow's own.
 *
 * The imported library is written entirely in `Violin`, so for years the clef
 * was a constant and the stave drew none.  It is a field on every bar all the
 * same, and an exercise that sits two octaves under the staff is a bass-clef
 * exercise whatever the import happened to say — so the name is honoured,
 * and an unknown one reads as a treble rather than as nothing.
 */
export const CLEF_MAP = {
  Violin: "treble", Treble: "treble", G: "treble",
  Bass: "bass", F: "bass",
  Alto: "alto", Viola: "alto",
  Tenor: "tenor",
  Soprano: "soprano",
  MezzoSoprano: "mezzo-soprano",
  Baritone: "baritone-f",
};

/**
 * A score's *style*: how it is laid out, as opposed to what is in it.
 *
 * The fields arrive from the server under their stored names (see
 * `intonation/style.py`) and are translated once, here, into the shorter ones
 * the drawing reads — so every caller can hand this an exercise's `meta`, a
 * lesson, or nothing at all, and get a complete style either way.
 */
export const STYLE_DEFAULTS = {
  barGap: 6,            // mid_bar_space: whitespace between bars, in pixels
  barsPerRow: 0,        // 0 = as many as the width allows
  centre: false,        // align_to_center
  stretch: false,       // auto_align: fill the line, or leave natural widths
  headsOnly: true,      // draw_only_note_heads
  sameDuration: false,  // are_all_notes_same_duration
  separatorSpace: 14,   // whitespace a separator opens up
  noteLabel: "",        // "", degree, letter, letter_octave, roman
  barNumber: "none",    // none, all, row
};

export function scoreStyle(source) {
  const s = source || {};
  const pick = (key, fallback) => (s[key] == null ? fallback : s[key]);
  return {
    barGap: Number(pick("mid_bar_space", STYLE_DEFAULTS.barGap)),
    barsPerRow: Number(pick("bars_per_row", STYLE_DEFAULTS.barsPerRow)) || 0,
    centre: !!pick("align_to_center", STYLE_DEFAULTS.centre),
    stretch: !!pick("auto_align", STYLE_DEFAULTS.stretch),
    headsOnly: !!pick("draw_only_note_heads", STYLE_DEFAULTS.headsOnly),
    sameDuration: !!pick("are_all_notes_same_duration", STYLE_DEFAULTS.sameDuration),
    separatorSpace: Number(pick("separator_space", STYLE_DEFAULTS.separatorSpace)),
    noteLabel: String(pick("note_label_type", STYLE_DEFAULTS.noteLabel) || ""),
    barNumber: String(pick("bar_number_type", STYLE_DEFAULTS.barNumber) || "none"),
  };
}

/** VexFlow's notehead codes, by the name the score stores. */
const NOTEHEAD_CODES = {
  cross: "x2", diamond: "d", triangle: "tu", square: "sq", slash: "s",
};

/**
 * The pitch on each clef's top line, as a diatonic index in the document's
 * own units: `octave * 7 + letter`, where octave index 1 is middle C's.
 *
 * It is what turns a click at a height into a note, so it has to be stated
 * per clef rather than assumed: the same y that means F5 in a treble bar
 * means A3 in a bass one, and an editor that writes the treble answer into a
 * bass bar is off by two octaves and a third.
 */
export const CLEF_TOP_LINE = {
  treble: 2 * 7 + 3,   // F5
  bass: 0 * 7 + 5,     // A3
  alto: 1 * 7 + 4,     // G4
  tenor: 1 * 7 + 2,    // E4
  soprano: 2 * 7 + 1,  // D5
  "mezzo-soprano": 1 * 7 + 6,  // B4
  "baritone-f": 1 * 7 + 0,     // C4
};

/** The clef a bar is drawn in, as VexFlow names it. */
export function vexClef(name) {
  if (!name) return "treble";
  return CLEF_MAP[name] || (Object.values(CLEF_MAP).includes(name) ? name : "treble");
}

/**
 * How far a notehead reaches above and below its own baseline, in SVG units.
 *
 * Generous enough to cover the glyph and a ledger line through it, which is
 * what anything drawing a box around a note actually wants.
 */
export const NOTEHEAD_REACH = 11;

/**
 * The baselines of the noteheads inside a drawn note group.
 *
 * Anything that needs to know where a note sits vertically has to ask this
 * rather than the element's bounding box, and the reason is worth stating
 * once because it has now caused the same bug three times over.
 *
 * A VexFlow notehead is a glyph in the music font, and the browser reports a
 * `<text>` element's box as the font's *em* box — every note on the stave
 * measures the same ~161 units tall, starting far above the staff and ending
 * far below it.  It is a true statement about the font and says nothing
 * whatever about the note.  Code that believed it drew selection boxes
 * taller than the canvas, frames that clipped ledger lines, and annotation
 * lanes that never adapted at all.
 *
 * The `y` attribute, by contrast, is the glyph's baseline, which for a
 * notehead is its own vertical centre — the number these callers meant all
 * along.  Horizontal measurements are fine from the bounding box (a notehead
 * really is about 12 units wide); it is only the height that lies.
 *
 * @returns {number[]} one baseline per notehead, empty for a rest
 */
export function noteHeadYs(noteEl) {
  if (!noteEl || !noteEl.querySelectorAll) return [];
  const out = [];
  noteEl.querySelectorAll(".vf-notehead text").forEach((t) => {
    const y = parseFloat(t.getAttribute("y"));
    if (isFinite(y)) out.push(y);
  });
  return out;
}

/**
 * Move one note sideways: the note's *visual* offset.
 *
 * This is a different thing from `horizontal_offset_ms`, which moves when a
 * note sounds and changes nothing on the page.  This moves the picture and
 * changes nothing about the sound.  A teacher reaches for it when the
 * automatic spacing puts a note somewhere that reads badly — two noteheads
 * crowding each other, an accidental colliding with the note before it, a
 * phrase wanting a little air in the middle — and it is stored per note on the
 * exercise, so a student sees the picture the teacher approved.
 *
 * It moves the note's *tick context* between formatting and drawing, and
 * getting here took three tries, so the two that do not work are worth
 * recording:
 *
 *   - `setXShift` before formatting is an input to the formatter, which then
 *     renegotiates the whole bar around it — the nudged note lands somewhere
 *     else entirely and its neighbours move too.  That is spacing advice, not
 *     an offset.
 *   - `setXShift` after formatting does nothing at all in the vendored
 *     VexFlow 5 build: the drawn x is settled by then.
 *   - A transform on the drawn `<g class="vf-stavenote">` moves the notehead
 *     and, for an unbeamed note, its stem.  But a *beamed* note's stem is not
 *     in that group: VexFlow draws the stems of a beamed group inside the
 *     `<g class="vf-beam">` alongside the beam itself.  So a nudged eighth in
 *     a beamed pair had its notehead slide out from under a stem and beam
 *     that stayed put.
 *
 * The tick context is what the formatter assigns positions to and what every
 * later drawing step — stems, beams, accidentals — reads back, so moving it
 * moves all of them together, and only for this note.
 *
 * One consequence to know about: a tick context is shared by everything
 * sounding at the same moment.  These scores are a single voice with one note
 * per tick, so it is one note per context; if that ever stops being true,
 * nudging one note of a chord would nudge the chord.
 */
/**
 * Move notes sideways by `amountOf(note)`, once per moment of the bar.
 *
 * VexFlow places everything that happens at the same moment — one note in
 * each voice — on one shared tick context, so moving a note moves the notes
 * beside it in the other voices too.  Moving each note in turn would move a
 * shared moment twice; this moves each moment once, by the largest amount
 * asked of it.
 */
function moveContexts(notes, amountOf) {
  const moves = new Map();
  notes.forEach((note) => {
    const amount = Number(amountOf(note)) || 0;
    const context = note.getTickContext ? note.getTickContext() : null;
    if (!amount || !context) return;
    const previous = moves.get(context);
    if (previous == null || Math.abs(amount) > Math.abs(previous.amount)) moves.set(context, { note, amount });
  });
  moves.forEach(({ note, amount }) => applyVisualOffset(note, amount));
}

/** The voice a note is written in, 1-4; anything else is the first. */
function voiceNumber(n) {
  const voice = Number(n && n.voice);
  return voice >= 1 && voice <= 4 ? voice : 1;
}

function applyVisualOffset(note, px) {
  const shift = Number(px) || 0;
  if (!shift || !note.getTickContext) return;
  const context = note.getTickContext();
  if (!context || !context.setX) return;
  context.setX(context.getX() + shift);
}

/** A bar's own width, as a multiple of what its notes ask for. */
function barWidthScale(bar) {
  const scale = Number(bar && bar.widthScale);
  return Number.isFinite(scale) && scale > 0 ? Math.min(4, Math.max(0.25, scale)) : 1;
}

/** Where a bar's notes sit in it (0..1), or null to spread them across it. */
function barNoteAlign(bar) {
  const align = bar && bar.noteAlign;
  if (align == null || align === "") return null;
  const value = Number(align);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
}

/**
 * VexFlow reserves four line-spaces above every stave for text and ornaments
 * it might add, and draws its first line that far below the y it is given.
 * This library draws none of that — no clef, no key or time signature, no
 * dynamics — so it was 40px of guaranteed blank per row, and a wrapped score
 * spent more height on nothing than on notes.
 *
 * The `space_above_staff_ln` option is not honoured by the vendored build, so
 * the reservation is cancelled by construction instead: a stave is created
 * 40px above where its lines should land.  `STAVE_Y` therefore means the y of
 * the stave's *first line* within its row, which is what the callers actually
 * reason about, and what a row needs below the staff — ledger lines and their
 * noteheads — is held by ROW_HEIGHT.
 */
const VF_SPACE_ABOVE_PX = 40;

/** Least extra room above the top row for a tuplet bracket and its number. */
const TUPLET_HEADROOM = 22;

/** How far above the highest notehead of a tuplet its number ends up: the
 *  stem, the beam or bracket on top of it, and the digits above that. */
const TUPLET_STACK = 48;

/** The least y a tuplet number's baseline may be drawn at: its digits reach
 *  a little over a dozen pixels above it, and anything less than this is
 *  clipped by the top of the SVG. */
const MIN_TUPLET_BASELINE = 18;

/** Pixels per diatonic step — half the distance between two staff lines. */
const STEP_PX = 5;

/** The letters in staff order, for turning a note into a diatonic index the
 *  way `CLEF_TOP_LINE` states one. */
const STEP_LETTERS = "cdefgab";

/**
 * The grand staff: two staves, one voice.
 *
 * An extended exercise covers two or three octaves, and on one stave the
 * bottom of it is four ledger lines under the staff — countable, in
 * principle, and not readable at the speed an intonation exercise is read
 * at.  A pianist's answer is two staves braced together with the music
 * crossing between them, and that is what this draws: the *same* single
 * voice, its notes sent to whichever stave they sit better on.
 *
 * It is decided by the music rather than by a setting, because it is not a
 * preference — an exercise that needs it cannot be read without it, and one
 * that does not would only be made emptier by it.  A score reaches for it
 * when it spans more than an octave and a fourth *and* goes below A3, which
 * is where the ledger lines start to pile up underneath a treble stave.
 */
const GRAND_SPAN = 16;          // semitones
const GRAND_FLOOR = 57;         // A3
const GRAND_DROP = 78;          // pixels between the two staves' first lines
const GRAND_SPLIT = 60;         // middle C: at or above it, the upper stave

/** Whether a score is written across two staves. */
export function needsGrandStaff(bars) {
  let lowest = null;
  let highest = null;
  (bars || []).forEach((bar) => (bar.notes || []).forEach((n) => {
    if (n.is_rest || !n.name) return;
    const midi = noteTokenToMidi(parseNoteToken(n.name));
    if (midi == null) return;
    if (lowest == null || midi < lowest) lowest = midi;
    if (highest == null || midi > highest) highest = midi;
  }));
  if (lowest == null) return false;
  return (highest - lowest) > GRAND_SPAN && lowest < GRAND_FLOOR;
}

/** VexFlow, however the vendored build exposed itself. */
export function resolveVexFlow() {
  const candidates = [window.VexFlow, window.Vex && window.Vex.Flow, window.Vex];
  for (const c of candidates) {
    if (c && c.Renderer && c.Stave && c.StaveNote) return c;
  }
  return null;
}

/** How much of its written length a note in a tuplet occupies.
 *  1 for every ordinary note, which is nearly all of them.  The same rule
 *  `practiceData.tupletRatio` applies to the sound, so what a bar is given
 *  room for and what it takes to sing agree. */
function tupletRatio(note) {
  const num = note && note.tuplet_num;
  const den = note && note.tuplet_den;
  return (num > 0 && den > 0) ? den / num : 1;
}

/** VexFlow duration type for a duration in whole notes. */
export function durationToType(duration) {
  if (duration >= 1) return "w";
  if (duration >= 0.5) return "h";
  if (duration >= 0.25) return "q";
  if (duration >= 0.125) return "8";
  if (duration >= 0.0625) return "16";
  if (duration >= 0.03125) return "32";
  return "8";
}

/** Whether a duration is a dotted value: half as long again as a plain one.
 *  The editor writes them for an imported dotted rhythm (0.375 is a dotted
 *  quarter); the stave draws the dot. */
export function isDottedDuration(duration) {
  if (!(duration > 0)) return false;
  const plain = duration / 1.5;
  return Math.abs(Math.log2(plain) - Math.round(Math.log2(plain))) < 1e-9;
}

/** Semitone offset implied by a token's own accidental. */
export function accidentalValue(token) {
  if (!token.modifier || token.modifier === "r") return 0;
  if (token.modifier === "#") return 1;
  if (token.modifier === "b") return -1;
  if (token.modifier === "bb") return -2;
  if (token.modifier === "x") return 2;
  return 0;
}

/**
 * The alteration a note actually sounds, in semitones from its bare letter.
 *
 * A token with a modifier says so itself.  A token without one inherits the
 * key signature — that is what "enharmonic" means in this library — so in E
 * major a written `f` sounds F♯ and must be read against a stave that already
 * says F♯, not against a bare F.
 */
export function soundedAlteration(token, keyMap) {
  if (token.modifier) return accidentalValue(token);
  return (keyMap && keyMap[token.letter]) || 0;
}

/**
 * The note value most of the score is written in.
 *
 * What "all notes the same duration" draws them *as*.  Taking the commonest
 * rather than the first means an exercise with a long final note still reads
 * as the run of eighths it mostly is, and an exercise with a pickup does not
 * take its look from the pickup.
 */
function commonDuration(bars) {
  const counts = new Map();
  (bars || []).forEach((bar) => (bar.notes || []).forEach((n) => {
    const d = n.duration || 0.125;
    counts.set(d, (counts.get(d) || 0) + 1);
  }));
  let best = 0.125;
  let most = 0;
  counts.forEach((count, duration) => {
    if (count > most) { most = count; best = duration; }
  });
  return best;
}

/**
 * The marks between notes: a breath, a phrase end, a tick.
 *
 * Drawn after the notes and in the same pass as them, because a separator
 * belongs to the gap the spacing above has just opened — it is placed halfway
 * across that gap rather than at a fixed distance from either neighbour, so
 * it stays put when the row is rescaled.
 *
 * The apostrophe and the marker sit above the staff where they do not collide
 * with a notehead; the barlines go through it, because that is what they
 * mean.
 */
function drawSeparators(context, stave, notes, look, bass) {
  const top = stave.getYForLine(0);
  // Through both staves when there are two: a barline that stopped halfway
  // down a grand staff would read as a different mark entirely.
  const bottom = (bass || stave).getYForLine(4);
  notes.forEach((note, index) => {
    const kind = note.reaSeparator;
    if (!kind) return;
    let x;
    try {
      const here = note.getAbsoluteX() + (note.getWidth ? note.getWidth() : 12);
      const next = notes[index + 1];
      x = next ? (here + next.getAbsoluteX()) / 2 : here + look.separatorSpace / 2;
    } catch (e) {
      return; // no geometry, no mark — never at the cost of the score
    }
    context.save();
    context.setStrokeStyle("#16171a");
    context.setFillStyle("#16171a");
    const line = (dx, dashed = false) => {
      context.beginPath();
      if (dashed && context.setLineDash) context.setLineDash([4, 3]);
      context.moveTo(x + dx, top);
      context.lineTo(x + dx, bottom);
      context.stroke();
      if (dashed && context.setLineDash) context.setLineDash([]);
    };
    if (kind === "apostrophe") {
      // A comma above the top line — the breath mark a singer reads.
      context.setFont("Arial", 17);
      context.fillText("\u2019", x - 3, top - 4);
    } else if (kind === "marker") {
      context.beginPath();
      context.moveTo(x - 4, top - 10);
      context.lineTo(x + 4, top - 10);
      context.lineTo(x, top - 3);
      context.closePath();
      context.fill();
    } else if (kind === "dashed") {
      context.setLineWidth(1.2);
      line(0, true);
    } else if (kind === "thick") {
      context.setLineWidth(3.2);
      line(0);
    } else if (kind === "double") {
      context.setLineWidth(1.2);
      line(-2);
      line(2);
    } else {
      context.setLineWidth(1.2);
      line(0);
    }
    context.restore();
  });
}

/** Roman numerals, for the degree labels that ask for them. */
const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII"];

/**
 * What is written under one notehead, for a given label style.
 *
 * The degree is the exercise's own `alias`; the letters are read off the
 * written token, so what is printed is what is written rather than a
 * re-spelling of the pitch it sounds.
 */
export function noteLabelText(note, kind, keyMap) {
  if (!note || note.is_rest) return "";
  const degree = note.alias != null && note.alias !== "" ? String(note.alias) : "";
  if (kind === "degree") return degree;
  if (kind === "roman") {
    const number = parseInt(degree, 10);
    if (!Number.isFinite(number)) return degree;
    // A degree can be written an octave up or down — 5' and 5, — and the
    // numeral is the same function either way, so the marks are kept.
    return (ROMAN[number] || degree) + degree.replace(/^\d+/, "");
  }
  if (kind !== "letter" && kind !== "letter_octave") return "";
  const tok = parseNoteToken(note.name || "");
  if (!tok.letter) return "";
  // Named for what it sounds, not for the letter it is spelled with: in A
  // major a written `f` is the F♯ the key signature already said, and a label
  // reading "F" under it would teach the wrong name — which is the one thing
  // a naming label must not do.
  const sign = { "-2": "\u266d\u266d", "-1": "\u266d", 0: "", 1: "\u266f", 2: "\u00d7" };
  const letter = (tok.letter === "h" ? "B" : tok.letter.toUpperCase())
    + (sign[String(soundedAlteration(tok, keyMap))] || "");
  if (kind === "letter") return letter;
  // The octave as a musician names it: index 1 is the middle-C octave.
  return letter + String((tok.octave ?? 0) + 3);
}

/** The lowest point of a bar: its bottom line, or a notehead under it. */
function barFloor(stave, notes, bass) {
  let floor = (bass || stave).getYForLine(4);
  notes.forEach((note) => {
    try {
      (note.getYs() || []).forEach((y) => { floor = Math.max(floor, y); });
    } catch (e) { /* a note with no geometry cannot push the lane down */ }
  });
  return floor;
}

/** Write the style's label under each note in a bar, on the lane at `y`. */
function drawNoteLabels(context, notes, look, keyMap, y) {
  if (!look.noteLabel) return;
  context.save();
  context.setFont("Instrument Sans, sans-serif", 10);
  context.setFillStyle("#6b6f76");
  notes.forEach((note) => {
    const text = noteLabelText(note.reaLabel, look.noteLabel, keyMap);
    if (!text) return;
    try {
      context.fillText(text, note.getAbsoluteX() - text.length * 2.6, y);
    } catch (e) { /* decoration only */ }
  });
  context.restore();
}

/**
 * Draw a score into *container* and hand back everything needed to interact
 * with it.
 *
 * @param {HTMLElement} container
 * @param {Array} bars   [{ label, notes: [{ name, duration, is_rest }] }]
 * @param {object} options
 * @param {number} options.rowExtra      extra vertical room per row, for a
 *   caller that draws its own lanes under the stave.  0 keeps the rows
 *   exactly as the practice view spaces them.
 * @param {boolean} options.keySignature  false draws no key signature.
 * @param {boolean} options.accidentals   false draws no accidental beside a
 *   note: it sits on its line or space and says nothing more.  The
 *   note-guessing chapters draw the exercise this way, so the stave is a map
 *   of where the notes are and not a crib of what they are called.
 * @returns {{VF, context, svg, width, height, bars, notes}}
 *   `bars`  [{barIndex, stave, staveEl, x, y, width, row, noteStart, noteEnd}]
 *   `notes` [{barIndex, noteIndex, globalIndex, note, el}]
 */
function layoutScore(container, bars, { rowExtra = 0, style = null, keySignature = true, accidentals = true } = {}, padOverride = null) {
  const VF = resolveVexFlow();
  if (!VF) return null;

  const look = scoreStyle(style);
  // Two staves take two staves' worth of room, and every row on the page
  // takes it — a score that changes height between its lines reads as two
  // scores.
  const grand = needsGrandStaff(bars);
  const rowHeight = METRICS.ROW_HEIGHT + rowExtra + (grand ? GRAND_DROP : 0);

  // Every note drawn as the same value, when the exercise asks for it: these
  // are intonation exercises, and one written in sixteenths for the sake of
  // the playback reads better as a row of equal noteheads.  What is *played*
  // is untouched — the durations are still there, this is only the picture.
  const drawnDuration = (note) => (
    look.sameDuration ? uniformDuration : (note.duration || 0.125)
  );
  const uniformDuration = look.sameDuration ? commonDuration(bars) : 0.125;

  // Room above the first staff line for a tuplet's bracket and its number.
  //
  // VexFlow draws a tuplet on the far side of the stems, which for a phrase
  // lying high on the staff — most of this library — is above the beam and
  // therefore above the staff.  `STAVE_Y` leaves 26px of room up there, which
  // a beam over high notes uses most of, so the number was drawn at a
  // negative y and the SVG simply cut it off.
  //
  // So the room is measured from the highest note that is actually *in* a
  // tuplet, which is what the number sits above.  `drawScore` checks the
  // result afterwards and draws again if this guessed short.  Only paid for
  // when the score holds a tuplet, so nothing else gains a band of white
  // space.
  let hasTuplets = false;
  let tupletReach = 0;
  bars.forEach((bar) => {
    const topLine = CLEF_TOP_LINE[vexClef(bar.clef)];
    (bar.notes || []).forEach((n) => {
      if (!(n.tuplet_num > 0 && n.tuplet_den > 0)) return;
      hasTuplets = true;
      if (n.is_rest || !n.name || topLine == null) return;
      const tok = parseNoteToken(n.name);
      if (!tok || tok.octave == null) return;
      const steps = (tok.octave * 7 + STEP_LETTERS.indexOf(tok.letter)) - topLine;
      if (steps > 0) tupletReach = Math.max(tupletReach, steps * STEP_PX);
    });
  });
  const topPad = padOverride != null ? padOverride : (hasTuplets
    ? Math.max(TUPLET_HEADROOM, tupletReach + TUPLET_STACK - METRICS.STAVE_Y)
    : 0);

  // --- Measure the available width inside the panel --------------------
  // Bars wrap into rows so a whole score is visible without scrolling
  // sideways, however many bars it has.  `clientWidth` includes the
  // element's padding, so subtract it: measuring without would draw an SVG
  // wider than its box.
  const box = window.getComputedStyle(container);
  const padding = parseFloat(box.paddingLeft || 0) + parseFloat(box.paddingRight || 0);
  const availWidth = Math.max(320, Math.floor(container.clientWidth - padding - 4));

  // --- Natural (preferred) bar widths from note content ----------------
  // A bar's preferred width is driven by its notes so they never collide.
  // Harmonic bars pack many short notes whose total duration is small but
  // which still need room, so reserve a minimum slot per notehead and take
  // whichever estimate is larger.  These are upper bounds; rows scale down.
  // What each bar is written in.  Resolved once, up front, because the
  // wrapping needs to know which bars will carry a clef and a key signature
  // before it can decide how wide they are.
  const heads = bars.map((bar) => ({
    clef: vexClef(bar.clef),
    key: !keySignature ? "" : modeChordToVexKey(bar.modeChord || ""),
  }));

  const naturalNotes = new Array(bars.length);
  const prefWidths = bars.map((bar, i) => {
    // Measured per voice, on the notes that take time of their own: a chord's
    // stacked notes sit on top of their note and need no room beside it, and
    // two voices share the bar's width rather than adding to it.
    const byVoice = new Map();
    (bar.notes || []).forEach((n) => {
      if (n.stacked && !n.is_rest) return;
      const voice = voiceNumber(n);
      if (!byVoice.has(voice)) byVoice.set(voice, []);
      byVoice.get(voice).push(n);
    });
    const lines = byVoice.size ? Array.from(byVoice.values()) : [[]];
    // A tuplet's notes keep their written value and occupy less time than it,
    // so the room the bar needs is measured from what they actually take —
    // three eighths in the time of two ask for two eighths of width, which is
    // what the formatter will then give them.
    const totalWhole = Math.max(...lines.map((notes) => notes.reduce(
      (sum, n) => sum + (n.duration || 0.125) * tupletRatio(n), 0,
    )));
    const durArea = Math.ceil(totalWhole * METRICS.PX_PER_WHOLE);
    const countArea = Math.max(...lines.map((notes) => notes.length)) * METRICS.NOTE_SLOT;
    const separators = Math.max(...lines.map((notes) => notes.filter((n) => n.separator).length));
    const noteArea = Math.max(durArea, countArea)
      + separators * look.separatorSpace + METRICS.STAVE_PADDING * 2;
    // The width the notes themselves ask for, kept for a bar whose notes are
    // aligned rather than spread: they are formatted into this, not the bar.
    naturalNotes[i] = Math.max(durArea, countArea);
    // The clef and key signature are added below, to the bars that actually
    // draw them — which is not known until the bars have been wrapped.  The
    // teacher's own width for the bar (a dragged barline) scales the rest.
    return Math.max(METRICS.MIN_BAR_WIDTH, noteArea) * barWidthScale(bar);
  });

  /** The room a bar's clef and key signature need before its first note. */
  const headWidth = (i) => (
    METRICS.CLEF_WIDTH + keyAccidentalCount(heads[i].key) * METRICS.KEY_ACC_WIDTH
  );

  // Which bars restate what they are written in.  A musician needs the clef
  // and the key at the start of every line and whenever either changes, and
  // nowhere else: restating them on every bar of a phrase is noise, and a
  // wrapped row that begins without them cannot be read at all.  The changes
  // are known now; the line beginnings are known once the bars are wrapped.
  const showHead = bars.map((_, i) => (
    i === 0 || heads[i].clef !== heads[i - 1].clef || heads[i].key !== heads[i - 1].key
  ));
  bars.forEach((_, i) => { if (showHead[i]) prefWidths[i] += headWidth(i); });

  // --- Flow-wrap bars into rows ----------------------------------------
  // The width a row may fill: the SVG less a margin on each side.  Rows used
  // to be measured against the whole SVG and then drawn from the left
  // margin, so a full row ran past the right edge and was cut off.
  const lineWidth = availWidth - METRICS.MARGIN * 2;
  const rows = [];
  let cur = [];
  let curW = 0;
  bars.forEach((bar, i) => {
    const w = prefWidths[i] + (cur.length ? look.barGap : 0);
    // A fixed number of bars per line when the exercise asks for one — four
    // bars to a line is a shape a student learns to read, and letting the
    // window width decide it means the same exercise looks different on
    // every screen.  Otherwise, as many as fit.
    const full = look.barsPerRow
      ? cur.length >= look.barsPerRow
      : cur.length && curW + w > lineWidth;
    if (full) {
      rows.push(cur);
      cur = [];
      curW = 0;
    }
    cur.push(i);
    curW += (cur.length > 1 ? look.barGap : 0) + prefWidths[i];
  });
  if (cur.length) rows.push(cur);

  // Scale each row to fill the available width (never beyond preferred), and
  // lay its bars out left to right.
  const barWidths = new Array(bars.length);
  const placement = new Array(bars.length);
  // The first bar of every row says what it is written in, whether or not
  // anything changed — a row is a line of music, and a line of music starts
  // with a clef.  Its room is taken out of the row it is on, so the row stays
  // the width it was and its bars give up a few pixels each.
  rows.forEach((row) => {
    const first = row[0];
    if (showHead[first]) return;
    showHead[first] = true;
    prefWidths[first] += headWidth(first);
  });

  rows.forEach((row, r) => {
    // Stretched to the line, or left at its natural width.  Stretching is the
    // right default for a score that is read at a distance; a teacher setting
    // out a worksheet wants the bars the size they wrote them, and then
    // wants the short last line centred rather than adrift on the left.
    // Only the bars are scaled — the gaps between them are the style's and
    // stay the size it asked for, so the room for them comes off first.
    const gaps = look.barGap * (row.length - 1);
    const barsWidth = row.reduce((sum, i) => sum + prefWidths[i], 0);
    const room = Math.max(1, lineWidth - gaps);
    const scale = (look.stretch || barsWidth > room) ? room / barsWidth : 1;
    const width = row.reduce((sum, i) => sum + Math.floor(prefWidths[i] * scale), 0) + gaps;
    let x = METRICS.MARGIN;
    if (look.centre && width < lineWidth) x += Math.floor((lineWidth - width) / 2);
    row.forEach((i, k) => {
      barWidths[i] = Math.floor(prefWidths[i] * scale);
      placement[i] = { x, y: r * rowHeight + METRICS.STAVE_Y + topPad, row: r };
      x += barWidths[i] + look.barGap;
    });
  });

  // --- Create the SVG sized for all rows -------------------------------
  const height = rows.length * rowHeight + 16 + topPad;
  const renderer = new VF.Renderer(container, VF.Renderer.Backends.SVG);
  renderer.resize(availWidth, height);
  const context = renderer.getContext();
  context.setFont("Arial", 10);
  context.setBackgroundFillStyle("#ffffff");
  context.setFillStyle("#16171a");
  context.setStrokeStyle("#16171a");

  let globalIndex = 0;
  const formatted = [];
  const allBeams = [];
  const allTuplets = [];

  bars.forEach((bar, i) => {
    const stave = new VF.Stave(placement[i].x, placement[i].y - VF_SPACE_ABOVE_PX, barWidths[i]);
    if (showHead[i]) {
      try {
        stave.addClef(heads[i].clef);
        if (heads[i].key) stave.addKeySignature(heads[i].key);
      } catch (e) { /* an unknown clef or key is not worth losing the score over */ }
    }
    stave.setContext(context).draw();

    // The lower stave of a grand staff, in the bass clef, braced to the upper
    // one.  Its notes start at exactly the same x — a bass clef is a
    // different width from a treble one, and without this the two staves
    // would disagree by a few pixels about where the bar's first note is,
    // which on a chord reads as a mistake.
    let bass = null;
    if (grand) {
      bass = new VF.Stave(
        placement[i].x, placement[i].y + GRAND_DROP - VF_SPACE_ABOVE_PX, barWidths[i],
      );
      if (showHead[i]) {
        try {
          bass.addClef("bass");
          if (heads[i].key) bass.addKeySignature(heads[i].key);
        } catch (e) { /* as above */ }
      }
      bass.setContext(context).draw();
      bass.setNoteStartX(Math.max(stave.getNoteStartX(), bass.getNoteStartX()));
      stave.setNoteStartX(bass.getNoteStartX());
      try {
        const brace = new VF.StaveConnector(stave, bass);
        brace.setType(showHead[i] ? VF.StaveConnector.type.BRACE : VF.StaveConnector.type.SINGLE_LEFT);
        brace.setContext(context).draw();
        const line = new VF.StaveConnector(stave, bass);
        line.setType(VF.StaveConnector.type.SINGLE_RIGHT);
        line.setContext(context).draw();
      } catch (e) { /* the brace is chrome; the staves are the score */ }
    }
    const noteStart = globalIndex;

    // Per-bar text label (a Roman-numeral harmonic function, a chord name)
    // drawn above the stave.  NB: deliberately not stave.setText() — in
    // VexFlow 5.0.0 adding a text modifier collapses stave.getWidth() to the
    // text's measured width, shrinking the staff to a sliver.  Drawing the
    // label through the context afterwards avoids that bug entirely.  The
    // label width is estimated (~8px per char) to centre it on the bar.
    if (bar.label) {
      try {
        const lx = stave.getX() + (stave.getWidth() / 2) - (bar.label.length * 4);
        const ly = placement[i].y - 6;
        context.setFont("Arial", 11);
        context.setFillStyle("#16171a");
        context.fillText(bar.label, lx, ly);
      } catch (e) { /* the label is decoration; never block the draw */ }
    }

    // Accidentals carry within a bar: an alteration is drawn where it first
    // appears and not restated on the same letter afterwards.  The state
    // starts at whatever the key signature has already said, so a note that
    // agrees with the key is drawn plain and one that departs from it — a
    // natural cancelling a sharp, most often — is drawn with the accidental
    // that says so.
    const keyMap = keyAccidentals(heads[i].key);
    const barStart = Object.assign({}, keyMap);

    // The bar's notes as the stave draws them: one unit per moment in each
    // voice — a single note, a rest, or a chord made of a note and the notes
    // stacked on it.  Every input note keeps its own global index (its place
    // in the bar, counted across the score) so the views can still point at
    // the one note a student sang or a teacher clicked, chord or not.
    const units = [];
    const lastUnit = new Map();
    (bar.notes || []).forEach((n, k) => {
      const voice = voiceNumber(n);
      const member = { n, k, globalIndex: globalIndex + k };
      const previous = lastUnit.get(voice);
      if (n.stacked && !n.is_rest && n.name && previous && !previous.rest) {
        previous.members.push(member);
        return;
      }
      const unit = { voice, members: [member], rest: !!(n.is_rest || !n.name) };
      units.push(unit);
      lastUnit.set(voice, unit);
    });
    const voiceIds = Array.from(new Set(units.map((u) => u.voice))).sort((a, b) => a - b);
    // With more than one voice, stems say which voice a note is in: up for
    // the odd ones, down for the even, the way two parts share a staff.
    const polyphonic = voiceIds.length > 1;

    /** Build the stave note for one unit. */
    const buildUnit = (unit) => {
      const head = unit.members[0].n;
      const drawn = drawnDuration(head);
      // A dotted value is the plain type with a "d": VexFlow then gives the
      // note its dotted length in the bar, and the dot is attached below.
      const dotted = isDottedDuration(drawn);
      const durType = durationToType(drawn) + (dotted ? "d" : "");
      // On a grand staff a note belongs to the stave it reads better on:
      // middle C and up on the treble, below it on the bass.  One voice, two
      // staves — the notes are not divided into parts, they simply cross.
      const midi = !unit.rest ? noteTokenToMidi(parseNoteToken(head.name)) : null;
      const onBass = !!(grand && midi != null && midi < GRAND_SPLIT);
      const clef = onBass ? "bass" : heads[i].clef;
      const stem = polyphonic ? (unit.voice % 2 ? 1 : -1) : null;
      let note;
      if (unit.rest) {
        note = new VF.StaveNote({ keys: ["b/4"], duration: durType + "r", clef: heads[i].clef });
      } else {
        // A notehead shape is part of the key in VexFlow: `c/4/x2` is a
        // cross.  Asked for in a try, because a build that does not know a
        // shape should cost the note its decoration and not the score.
        const keyOf = (n, withHead) => {
          const key = noteNameToVexflow(parseNoteToken(n.name));
          const shape = withHead ? NOTEHEAD_CODES[n.notehead] : null;
          return shape ? `${key}/${shape}` : key;
        };
        const options = (withHead) => Object.assign(
          { keys: unit.members.map((m) => keyOf(m.n, withHead)), duration: durType, clef },
          stem == null ? { auto_stem: true } : { stem_direction: stem },
        );
        try {
          note = new VF.StaveNote(options(true));
        } catch (e) {
          note = new VF.StaveNote(options(false));
        }
        if (stem != null && note.setStemDirection) note.setStemDirection(stem);
        // Drawn from what the note *sounds* against what the stave has said
        // so far, rather than from the token's own modifier.  The two differ
        // in exactly the case that was silently wrong: `fr` in G major sounds
        // F natural, carries the modifier `r`, and needs a ♮ that the old
        // rule — which read `r` as "no alteration", the same as a plain `f` —
        // never drew.
        // Against the *key*, never against the running state: a plain `f`
        // after an `f#` earlier in the bar still means "as the key has it",
        // which is how this library spells an enharmonic note and why such a
        // note needs a natural drawn to cancel the sharp before it.
        // Each key of a chord gets its own, at its own index.
        note.reaAccidentalNudges = [];
        unit.members.forEach((m, keyIndex) => {
          const tok = parseNoteToken(m.n.name);
          const accVal = soundedAlteration(tok, keyMap);
          if (!accidentals || accVal === (barStart[tok.letter] || 0)) return;
          const accStr = ALTERATION_TO_ACC[String(accVal)];
          if (accStr) {
            const acc = new VF.Accidental(accStr);
            // The accidental's own nudge, applied once the formatter has
            // placed it — the formatter sets every accidental's shift itself
            // while it stacks them, so anything set now would be overwritten.
            const nudge = Number(m.n.accidental_offset_px) || 0;
            if (nudge) note.reaAccidentalNudges.push({ acc, nudge });
            note.addModifier(acc, keyIndex);
          }
          barStart[tok.letter] = accVal;
        });
      }
      if (dotted && VF.Dot && VF.Dot.buildAndAttach) {
        try { VF.Dot.buildAndAttach([note], { all: true }); } catch (e) { /* the note stands undotted */ }
      }
      note.globalIndex = unit.members[0].globalIndex;
      note.reaMembers = unit.members;
      note.reaVoice = unit.voice;
      // Carried here and applied once the formatter has run — see
      // `applyVisualOffset` for why it has to happen exactly there.
      note.reaVisualOffset = Number(head.visual_offset_px) || 0;
      note.reaTuplet = (head.tuplet_num > 0 && head.tuplet_den > 0)
        ? { num: Number(head.tuplet_num), den: Number(head.tuplet_den) } : null;
      note.reaSeparator = unit.members[unit.members.length - 1].n.separator || "";
      note.reaLabel = head;
      // Which of the two staves it is drawn on.  Set on the note rather than
      // handed to `voice.draw`, because the voice would set one stave on all
      // of them — see the draw call below.
      if (grand) note.setStave(onBass ? bass : stave);
      return note;
    };

    // Built in written order, so the accidentals carry through the bar the
    // way they are read; grouped by voice afterwards.
    const built = units.map((unit) => ({ unit, note: buildUnit(unit) }));
    const voiceNotes = voiceIds.map((v) => built.filter((b) => b.unit.voice === v).map((b) => b.note));
    globalIndex += (bar.notes || []).length;

    /** Whether a note is short enough to carry a beam rather than a flag. */
    const isBeamable = (n) => {
      const d = n.getDuration ? n.getDuration() : "";
      return d === "8" || d === "16" || d === "32";
    };

    // Tuplets and beams belong to a voice: a beam never joins two parts, and
    // a triplet in one says nothing about the other.
    voiceNotes.forEach((staveNotes) => {
      // Tuplets: runs of adjacent notes carrying the same ratio, cut into
      // groups of `num`.  Two triplets in a row are six marked notes and read
      // as 3 + 3 — see `MusicEvent.tuplet_num` for why the grouping is
      // positional rather than held by an id.
      //
      // The groups are kept rather than only their brackets, because the
      // beaming below has to know where each one begins and ends.
      const tupletGroups = [];
      let run = [];
      const closeRun = () => {
        if (!run.length) return;
        const { num, den } = run[0].reaTuplet;
        for (let start = 0; start + num <= run.length; start += num) {
          const group = run.slice(start, start + num);
          // A beamed group is read from its beam and takes only the number;
          // one that is not beamed needs the bracket to say how far it
          // reaches.  Decided here because VexFlow decides it at construction,
          // which is before the beams exist — so left to itself it brackets
          // every tuplet, beam and all.
          const beamed = group.length >= 2 && group.every(isBeamable);
          try {
            // VexFlow 5 spells these `numNotes` and `notesOccupied`.  Under the
            // 3.x names it silently ignored both and fell back to its own
            // defaults — which is why every tuplet drew and spaced as "in the
            // time of 2", and a quintuplet announced itself as 5:2.
            allTuplets.push(new VF.Tuplet(group, {
              numNotes: num, notesOccupied: den, bracketed: !beamed,
            }));
            tupletGroups.push(group);
          } catch (e) { /* a malformed group is not worth losing the score over */ }
        }
        run = [];
      };
      staveNotes.forEach((note) => {
        const t = note.reaTuplet;
        if (!t) { closeRun(); return; }
        if (run.length && (run[0].reaTuplet.num !== t.num || run[0].reaTuplet.den !== t.den)) closeRun();
        run.push(note);
      });
      closeRun();

      // Beaming: eighths and shorter group into beats — except a tuplet, which
      // is beamed as the one unit it is read as.  Left to the beat grouping a
      // 5-in-the-time-of-4 would be cut wherever four eighths' worth of ticks
      // happened to land, which is in the middle of the group.
      const inTuplet = new Set();
      tupletGroups.forEach((group) => {
        group.forEach((n) => inTuplet.add(n));
        if (group.length < 2 || !group.every(isBeamable)) return;
        try { allBeams.push(new VF.Beam(group)); } catch (e) { /* decoration */ }
      });

      // Everything outside a tuplet, in runs: a beam must not reach across a
      // group and join the notes on either side of it.  In two voices the
      // beam keeps the stem direction its voice gave it.
      let plain = [];
      const closePlain = () => {
        if (plain.length >= 2) {
          try {
            VF.Beam.generateBeams(plain, {
              groups: [new VF.Fraction(2, 8)], maintainStemDirections: polyphonic,
            }).forEach((b) => allBeams.push(b));
          } catch (e) { /* beaming is decoration; best effort */ }
        }
        plain = [];
      };
      staveNotes.forEach((note) => {
        if (inTuplet.has(note)) closePlain();
        else if (isBeamable(note)) plain.push(note);
      });
      closePlain();
    });

    // An empty bar has nothing to format — VexFlow throws on a voice with no
    // tickables, and the editor's brand-new bars are exactly that.
    const voices = voiceNotes.map((staveNotes) => {
      const voice = new VF.Voice({ num_beats: 4, beat_value: 4 }).setStrict(false);
      voice.addTickables(staveNotes);
      return voice;
    });
    formatted.push({
      voices, voiceNotes, stave, bass, barIndex: i, noteStart,
      // Every stave note, in the order the voices are drawn — which is the
      // order VexFlow emits their SVG groups in.
      notes: voiceNotes.flat(),
    });
  });

  formatted.forEach(({ voices, voiceNotes, stave, notes, barIndex }) => {
    if (!notes.length) return;
    // The separators' room is held back from the formatter: it is opened up
    // below, by moving the notes after each separator along.  Formatting into
    // the whole bar and then moving them pushed the last notes over the
    // barline by exactly the separator space.
    // Measured on the voice with the most of them: the voices share the bar's
    // width, so the room one voice opens is room the others get too.
    const separatorRoom = Math.max(0, ...voiceNotes.map((list) => (
      list.filter((n, k) => n.reaSeparator && k < list.length - 1).length
    ))) * look.separatorSpace;
    const noteAreaWidth = stave.getWidth()
      - (stave.getNoteStartX() - stave.getX()) - METRICS.STAVE_PADDING - separatorRoom;
    // Spread across the bar, or — when the bar says where its notes sit — set
    // at the width they ask for and placed in what is left: 0 against the
    // left barline, 1 against the right, anything between.
    const align = barNoteAlign(bars[barIndex]);
    const formatWidth = align == null
      ? noteAreaWidth
      : Math.min(noteAreaWidth, naturalNotes[barIndex]);
    new VF.Formatter().joinVoices(voices).format(voices, Math.max(40, formatWidth));
    if (align != null && noteAreaWidth > formatWidth) {
      const shift = (noteAreaWidth - formatWidth) * align;
      moveContexts(notes, () => shift);
    }
  });

  // A separator opens a hole in the bar: every note after it moves along by
  // the style's separator space.  Done the same way a visual offset is done —
  // by moving the tick context, so the stems, beams and accidentals move with
  // the notehead — and before the offsets, because the two are additive and a
  // teacher's own nudge should land on top of the spacing rather than under
  // it.  See `applyVisualOffset` for why this cannot be a transform.
  formatted.forEach(({ notes, voiceNotes }) => {
    const shifts = new Map();
    voiceNotes.forEach((list) => {
      let shift = 0;
      list.forEach((note) => {
        if (shift) shifts.set(note, shift);
        if (note.reaSeparator) shift += look.separatorSpace;
      });
    });
    moveContexts(notes, (note) => shifts.get(note) || 0);
  });
  formatted.forEach(({ notes }) => {
    moveContexts(notes, (note) => note.reaVisualOffset);
    // Positive is to the right, as with every other offset here.
    notes.forEach((note) => (note.reaAccidentalNudges || []).forEach(({ acc, nudge }) => {
      acc.xShift = (Number(acc.xShift) || 0) + nudge;
    }));
  });

  // Drawn without naming a stave when the score is on two of them: the voice
  // would otherwise set that one stave on every note, and the notes have
  // already said which of the two they are on.
  formatted.forEach(({ voices, stave }) => voices.forEach((voice) => (
    grand ? voice.draw(context) : voice.draw(context, stave)
  )));
  formatted.forEach(({ voiceNotes, stave, bass }) => voiceNotes.forEach((list) => (
    drawSeparators(context, stave, list, look, bass)
  )));
  // One label lane per row, under the lowest note anywhere on it.  Measured
  // per bar, the labels climbed and fell from bar to bar with the notes
  // above them, and a row of degrees read as a melody of its own.
  const rowFloor = new Map();
  formatted.forEach(({ notes, stave, bass, barIndex }) => {
    const row = placement[barIndex].row;
    rowFloor.set(row, Math.max(rowFloor.get(row) ?? -Infinity, barFloor(stave, notes, bass)));
  });
  formatted.forEach(({ notes, barIndex }) => drawNoteLabels(
    context, notes, look, keyAccidentals(heads[barIndex].key),
    rowFloor.get(placement[barIndex].row) + 20,
  ));

  // Bar numbers, where the style asks for them: on every bar, or once at the
  // start of each line — which is how a score is numbered when the numbers
  // are there to find a place in a rehearsal rather than to count bars.
  if (look.barNumber !== "none") {
    context.save();
    context.setFont("Instrument Sans, sans-serif", 10);
    context.setFillStyle("#6b6f76");
    formatted.forEach(({ stave, barIndex }) => {
      const first = rows[placement[barIndex].row][0] === barIndex;
      if (look.barNumber === "row" && !first) return;
      context.fillText(String(barIndex + 1), stave.getX() + 2, placement[barIndex].y - 10);
    });
    context.restore();
  }
  allBeams.forEach((b) => b.setContext(context).draw());
  // After the beams: a tuplet's bracket is placed against the stems, which
  // the beam may have moved.
  allTuplets.forEach((t) => {
    try { t.setContext(context).draw(); } catch (e) { /* decoration only */ }
  });

  // --- Tie the drawn SVG groups back to positions in the score ---------
  // VexFlow emits note groups in draw order, which is the order fed in.
  const svg = container.querySelector("svg");
  // The class every REA stave carries: what makes the stems, flags and beams
  // disappear, in both views, from one rule in main.css.
  if (svg) {
    svg.classList.add("rea-score");
    // Whether the stems are drawn is the exercise's own decision now, rather
    // than a rule that applied to every REA stave — see `main.css`.
    svg.classList.toggle("heads-only", look.headsOnly);
  }
  const noteGroups = container.querySelectorAll("svg g.vf-stavenote");
  const staveGroups = container.querySelectorAll("svg g.vf-stave");

  // One entry per *written* note, chord notes included, all pointing at the
  // stave note that draws them; `keyIndex` says which of its heads is theirs.
  // In written order, so the n-th pitched entry of a bar is the n-th note the
  // bar sounds.
  const noteEntries = [];
  let gi = 0;
  formatted.forEach(({ notes, barIndex }) => {
    notes.forEach((note) => {
      const el = noteGroups[gi] || null;
      gi += 1;
      (note.reaMembers || []).forEach((member, keyIndex) => {
        noteEntries.push({
          barIndex, noteIndex: member.k, globalIndex: member.globalIndex, note, el,
          keyIndex, voice: note.reaVoice || 1,
        });
      });
    });
  });
  noteEntries.sort((a, b) => a.globalIndex - b.globalIndex);

  const barEntries = formatted.map((f, i) => ({
    barIndex: i,
    stave: f.stave,
    // The lower stave, when there is one.  Everything that measures a bar's
    // height — the editor's hit area, its selection frame — has to reach down
    // to this one rather than stopping at the upper stave's bottom line.
    bass: f.bass || null,
    staveEl: staveGroups[i] || null,
    x: placement[i].x,
    y: placement[i].y,
    row: placement[i].row,
    width: barWidths[i],
    noteStart: f.noteStart,
    noteEnd: f.noteStart + f.notes.length - 1,
  }));

  return {
    VF, context, svg, width: availWidth, height, topPad,
    bars: barEntries, notes: noteEntries, rows: rows.length, grand,
  };
}

/** The lowest baseline any tuplet number was drawn at, or null when the score
 *  has none.  Read from the drawn SVG because how high a tuplet ends up is
 *  VexFlow's decision, taken against the beam it has just drawn. */
function highestTupletBaseline(container) {
  let top = null;
  container.querySelectorAll("svg g.vf-tuplet text").forEach((text) => {
    const y = parseFloat(text.getAttribute("y"));
    if (!isFinite(y)) return;
    if (top == null || y < top) top = y;
  });
  return top;
}

/**
 * Draw a score, and make sure its tuplets fit on the page.
 *
 * The room reserved above the top row is an estimate — it has to be, because
 * it decides the height of an SVG that does not exist yet, while where a
 * tuplet number lands is settled much later, by VexFlow, against the beam it
 * has just drawn.  When the estimate falls short the number is drawn at a
 * negative y and the SVG simply cuts it off, so the score is measured once
 * and, if anything is hanging over the top, drawn again with exactly the room
 * it turned out to need.  The second pass costs nothing on a score without
 * tuplets, which is nearly all of them.
 */
export function drawScore(container, bars, options = {}) {
  const drawn = layoutScore(container, bars, options);
  if (!drawn) return drawn;
  const baseline = highestTupletBaseline(container);
  if (baseline == null || baseline >= MIN_TUPLET_BASELINE) return drawn;
  if (drawn.svg && drawn.svg.parentNode) drawn.svg.parentNode.removeChild(drawn.svg);
  return layoutScore(
    container, bars, options,
    drawn.topPad + Math.ceil(MIN_TUPLET_BASELINE - baseline),
  );
}
