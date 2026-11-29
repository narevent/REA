/**
 * glyphs.js
 *
 * The little pictures the editor's controls are labelled with.
 *
 * A note value is a shape before it is a number, so the duration, notehead
 * and accidental palettes are labelled with the symbols themselves — and they
 * are the *same* symbols the stave draws: each glyph is a character of the
 * music font VexFlow engraves the score with (Bravura, by its SMuFL code
 * point), not a drawing of our own.  Hand-drawn approximations were clear but
 * looked like nothing on the page beside them; a teacher choosing an eighth
 * note should see the eighth note that will appear.
 *
 * VexFlow registers the font with the document as it loads, so these need no
 * font of their own; a glyph drawn before it has finished loading fills in
 * when it does.  Each is an `<svg>` in the current text colour, so a button
 * that lights up lights its symbol up with it.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const MUSIC_FONT = "Bravura, Academico, serif";

/** SMuFL code points for each note value: the precomposed stem-up notes. */
const NOTE_CHARS = {
  1: "\uE1D2",        // noteWhole
  0.5: "\uE1D3",      // noteHalfUp
  0.25: "\uE1D5",     // noteQuarterUp
  0.125: "\uE1D7",    // note8thUp
  0.0625: "\uE1D9",   // note16thUp
  0.03125: "\uE1DB",  // note32ndUp
};

/** …each notehead shape the stave can draw (see `NOTEHEAD_CODES`)… */
const HEAD_CHARS = {
  cross: "\uE0A9",     // noteheadXBlack
  diamond: "\uE0DB",   // noteheadDiamondBlack
  triangle: "\uE0BE",  // noteheadTriangleUpBlack
  square: "\uE0B9",    // noteheadSquareBlack
  slash: "\uE101",     // noteheadSlashHorizontalEnds
  normal: "\uE0A4",    // noteheadBlack
};

/** …and each accidental, by the modifier the editor stores. */
const ACCIDENTAL_CHARS = {
  "#": "\uE262",       // accidentalSharp
  b: "\uE260",         // accidentalFlat
  r: "\uE261",         // accidentalNatural
  n: "\uE261",
  x: "\uE263",         // accidentalDoubleSharp
  bb: "\uE264",        // accidentalDoubleFlat
};

/**
 * One music-font character as an `<svg>`.  `size` is the font size in the
 * box's own units: in SMuFL one em is four stave spaces, so a notehead is a
 * quarter of it tall and sits on the baseline.
 */
function musicGlyph(char, className, box, size, x, y) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", `0 0 ${box[0]} ${box[1]}`);
  svg.setAttribute("width", box[0]);
  svg.setAttribute("height", box[1]);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const text = document.createElementNS(SVG_NS, "text");
  text.setAttribute("x", x);
  text.setAttribute("y", y);
  text.setAttribute("text-anchor", "middle");
  text.setAttribute("fill", "currentColor");
  text.setAttribute("font-family", MUSIC_FONT);
  text.setAttribute("font-size", size);
  text.textContent = char;
  svg.appendChild(text);
  return svg;
}

/** The note of this duration, or null for one the editor cannot draw. */
export function durationGlyph(duration) {
  const char = NOTE_CHARS[duration];
  if (!char) return null;
  // A whole note has no stem to stand on, so it is centred in the box
  // rather than sitting on the line the stemmed values share.
  return musicGlyph(char, "ed-glyph ed-glyph-note", [18, 30], 24, duration === 1 ? 9 : 8, duration === 1 ? 18 : 25);
}

/** One notehead shape. */
export function noteheadGlyph(shape) {
  const char = HEAD_CHARS[shape] || HEAD_CHARS.normal;
  return musicGlyph(char, "ed-glyph ed-glyph-head", [18, 18], 34, 9, 9);
}

/**
 * One accidental.  The empty modifier — "as the key signature has it" — has
 * no sign, so it is a dash.
 */
export function accidentalGlyph(modifier) {
  const char = ACCIDENTAL_CHARS[modifier];
  if (!char) {
    const svg = musicGlyph("", "ed-glyph ed-glyph-acc", [16, 22], 26, 8, 12);
    const line = document.createElementNS(SVG_NS, "line");
    [["x1", 3.6], ["y1", 11], ["x2", 12.4], ["y2", 11], ["stroke", "currentColor"],
      ["stroke-width", 2], ["stroke-linecap", "round"]].forEach(([k, v]) => line.setAttribute(k, v));
    svg.appendChild(line);
    return svg;
  }
  return musicGlyph(char, "ed-glyph ed-glyph-acc", [16, 22], 26, 8, 12);
}

/** Put *glyph* into *button*, keeping *text* as the accessible name.
 *
 * The word is not thrown away: it stays as the button's text for a screen
 * reader and as part of its tooltip, because "1/8" and "Diamond" are still
 * the exact answer to "which one is this" and the picture is only faster. */
function labelWith(button, glyph, text) {
  if (!glyph) return button;
  button.textContent = "";
  button.appendChild(glyph);
  const label = document.createElement("span");
  label.className = "ed-glyph-text";
  label.textContent = text;
  button.appendChild(label);
  return button;
}

export function labelWithDuration(button, duration, text) {
  return labelWith(button, durationGlyph(duration), text);
}

export function labelWithNotehead(button, shape, text) {
  return labelWith(button, noteheadGlyph(shape), text);
}

export function labelWithAccidental(button, modifier, text) {
  return labelWith(button, accidentalGlyph(modifier), text);
}
