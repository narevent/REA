/**
 * instrumentRenderer.js
 *
 * A piano keyboard, or a guitar neck, to answer on.
 *
 * A guessing round asks "which note did you hear", and pointing at a stave is
 * a second exercise for a student who does not read music — a guitarist who
 * hears the interval perfectly well may still be translating it into a
 * notehead before they can say so.  So the instrument is the answer sheet
 * itself: **one** keyboard or neck covering the exercise's range, every key
 * and fret a button that says its pitch (`onPitchClick(midi)`).
 *
 * Nothing on it is marked in advance.  A diagram per bar with the bar's notes
 * lit on it printed the answers beside the question; here the only marks are
 * the ones the music makes as it happens — the note sounding while a bar is
 * played, the pitch being sung — and the result of an answer once it is given
 * (`markPitch`).  Outside a question a click simply sounds the key.
 *
 * It answers to the interface `NotationRenderer` does, so the practice
 * controller can drive it through `pairRenderers` without knowing it is there;
 * the bar-level calls have nothing to draw on one instrument and do nothing.
 */

/** Which pitch classes are the black keys of a piano octave. */
const BLACK = new Set([1, 3, 6, 8, 10]);

/** The strings of a guitar in standard tuning, low to high, as MIDI. */
const GUITAR_STRINGS = [40, 45, 50, 55, 59, 64];

/** How many frets the neck reaches. */
const FRETS = 15;

const PITCH_MARKS = ["res-picked", "res-correct", "res-wrong"];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export class InstrumentRenderer {
  /**
   * @param {HTMLElement} container
   * @param {string} instrument  "keyboard" or "guitar"
   */
  constructor(container, instrument = "keyboard") {
    this.container = container;
    this.instrument = instrument;
    this.notes = [];
    this.bars = [];
    this.onBarClick = null;
    this.onBarContext = null;
    // A key or fret pressed: called with its MIDI pitch.  Returns true when
    // the press answered something; otherwise the key is just sounded.
    this.onPitchClick = null;
    this.onRelayout = null;

    // One delegated listener for the life of the renderer: the diagram is
    // rebuilt on every render and per-key handlers would pile up with it.
    this.container.addEventListener("click", (e) => {
      const target = e.target && e.target.closest ? e.target.closest("[data-midi]") : null;
      if (!target || !this.container.contains(target)) return;
      const midi = Number(target.dataset.midi);
      if (Number.isNaN(midi)) return;
      target.classList.remove("is-pressed");
      void target.offsetWidth;          // restart the press animation
      target.classList.add("is-pressed");
      if (this.onPitchClick) this.onPitchClick(midi);
    });
  }

  clear() {
    this.container.innerHTML = "";
    this.notes = [];
    this.bars = [];
    this.root = null;
    this._keys = new Map();
  }

  /**
   * Render an exercise.
   *   [{ label, notes: [{ name, alias, duration, is_rest, midi }] }]
   *
   * The bars only decide the range drawn and which key each note of the score
   * is, for the marks made while it plays; none of them is drawn.
   */
  render(bars, opts = {}) {
    const { onBarClick = null, onBarContext = null } = opts;
    this.clear();
    this.onBarClick = onBarClick;
    if (onBarContext) this.onBarContext = onBarContext;

    const pitches = [];
    (bars || []).forEach((bar) => (bar.notes || []).forEach((n) => {
      if (!n.is_rest && n.name && n.midi != null) pitches.push(n.midi);
    }));
    if (!pitches.length) {
      this.container.innerHTML = '<div class="empty">No notes to display.</div>';
      return [];
    }
    let globalIndex = 0;
    (bars || []).forEach((bar, barIndex) => {
      const noteStart = globalIndex;
      (bar.notes || []).forEach((n) => {
        const isRest = !!n.is_rest || !n.name;
        this.notes.push({ globalIndex, barIndex, el: null, isRest, midi: isRest ? null : n.midi });
        globalIndex += 1;
      });
      this.bars.push({ barIndex, noteStart, noteEnd: globalIndex - 1 });
    });

    const range = { low: Math.min(...pitches), high: Math.max(...pitches) };
    const root = element("div", `inst inst-${this.instrument}`);
    root.appendChild(this.instrument === "guitar" ? this._neck(range) : this._keyboard(range));
    this.container.appendChild(root);
    this.root = root;
    this.notes.forEach((note) => { if (note.midi != null) note.el = this._keyEl(note.midi); });
    return this.notes;
  }

  /** The element that plays a pitch: its key, or the fret it is first found on. */
  _keyEl(midi) {
    const all = this._keys.get(midi);
    return all && all.length ? all[0] : null;
  }

  _register(midi, el) {
    el.dataset.midi = String(midi);
    if (!this._keys.has(midi)) this._keys.set(midi, []);
    this._keys.get(midi).push(el);
  }

  // -- the keyboard ------------------------------------------------------

  /**
   * One keyboard over the exercise's range, in whole octaves from the C at or
   * below its lowest note, so it begins where a keyboard begins.  The white
   * keys are a row and the black ones float over the seams between them.
   */
  _keyboard(range) {
    const from = Math.floor(range.low / 12) * 12;
    const to = Math.max(Math.ceil((range.high + 1) / 12) * 12, from + 24) - 1;
    const board = element("div", "kb-board");
    const whites = element("div", "kb-whites");
    const blacks = element("div", "kb-blacks");
    let whiteCount = 0;
    for (let midi = from; midi <= to; midi += 1) {
      const pc = ((midi % 12) + 12) % 12;
      const black = BLACK.has(pc);
      const key = element("button", black ? "kb-key kb-black" : "kb-key kb-white");
      key.type = "button";
      key.setAttribute("aria-label", pitchName(midi));
      if (pc === 0) key.appendChild(element("span", "kb-c", "C" + (Math.floor(midi / 12) - 1)));
      this._register(midi, key);
      if (black) {
        key.style.setProperty("--kb-at", String(whiteCount));
        blacks.appendChild(key);
      } else {
        whiteCount += 1;
        whites.appendChild(key);
      }
    }
    board.style.setProperty("--kb-whites", String(whiteCount));
    board.appendChild(whites);
    board.appendChild(blacks);
    return board;
  }

  // -- the neck ----------------------------------------------------------

  /** One neck, all six strings, over the frets the exercise's range needs. */
  _neck(range) {
    const { minFret, maxFret } = fretWindow(range);
    const neck = element("div", "gt-neck");
    neck.style.setProperty("--gt-frets", String(maxFret - minFret + 1));
    // High string first, the way the neck looks to the player holding it.
    GUITAR_STRINGS.slice().reverse().forEach((open) => {
      const row = element("div", "gt-string");
      for (let fret = minFret; fret <= maxFret; fret += 1) {
        const cell = element("button", `gt-fret${fret === 0 ? " gt-open" : ""}`);
        cell.type = "button";
        cell.setAttribute("aria-label", pitchName(open + fret));
        cell.appendChild(element("span", "gt-dot"));
        this._register(open + fret, cell);
        row.appendChild(cell);
      }
      neck.appendChild(row);
    });
    const numbers = element("div", "gt-numbers");
    for (let fret = minFret; fret <= maxFret; fret += 1) {
      numbers.appendChild(element("span", "gt-number", [3, 5, 7, 9, 12, 15].includes(fret) ? String(fret) : ""));
    }
    neck.appendChild(numbers);
    return neck;
  }

  // -- answers -----------------------------------------------------------

  /** Mark a pitch as picked, right or wrong — every place it is played. */
  markPitch(midi, kind) {
    (this._keys.get(midi) || []).forEach((el) => {
      PITCH_MARKS.forEach((cls) => el.classList.remove(cls));
      if (kind) el.classList.add(`res-${kind}`);
    });
  }

  clearPitchMarks() {
    if (!this.root) return;
    this.root.querySelectorAll(".res-picked, .res-correct, .res-wrong")
      .forEach((el) => PITCH_MARKS.forEach((cls) => el.classList.remove(cls)));
  }

  // -- the interface the controller drives -------------------------------

  highlightBar() {}
  highlightBarBox() {}
  markBarResult() {}
  clearBarResults() { this.clearPitchMarks(); }
  markFocus() {}
  revealBar() {}
  clearBarHighlight() {}
  clearBarBox() {}

  /** The note sounding now, lit on its key while it lasts. */
  highlightNote(globalIndex) {
    this.clearHighlight();
    const note = this.notes.find((n) => n.globalIndex === globalIndex);
    if (note && note.midi != null) (this._keys.get(note.midi) || []).forEach((el) => el.classList.add("is-active"));
  }

  clearHighlight() {
    if (this.root) this.root.querySelectorAll(".is-active").forEach((el) => el.classList.remove("is-active"));
  }

  setNoteAccuracy() {}
  clearNoteAccuracy() {}

  getBarNoteRange(barIndex) {
    const bar = this.bars.find((b) => b.barIndex === barIndex);
    return bar ? { start: bar.noteStart, end: bar.noteEnd } : null;
  }

  getBarCount() { return this.bars.length; }

  getPitchedNotesInBar(barIndex) {
    return this.notes.filter((n) => n.barIndex === barIndex && !n.isRest);
  }

  /** The pitch being sung, on the nearest key. */
  showSungNote(globalIndex, midi) {
    this.clearSungNote();
    if (midi == null) return;
    (this._keys.get(Math.round(midi)) || []).forEach((el) => el.classList.add("is-sung"));
  }

  setSungTarget() {}
  advanceSungNote() {}

  clearSungNote() {
    this.container.querySelectorAll(".is-sung").forEach((el) => el.classList.remove("is-sung"));
  }
}

function pitchName(midi) {
  const names = ["C", "C\u266f", "D", "E\u266d", "E", "F", "F\u266f", "G", "A\u266d", "A", "B\u266d", "B"];
  return names[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}

/**
 * The frets a neck needs to reach every pitch of the exercise on some string,
 * with a fret of air either side, never off the end of the neck.  Each pitch
 * is counted at the lowest fret any string plays it, which keeps the window
 * to a hand's position rather than the length of the neck.
 */
function fretWindow(range) {
  let minFret = Infinity;
  let maxFret = -Infinity;
  for (let midi = range.low; midi <= range.high; midi += 1) {
    const open = GUITAR_STRINGS.filter((o) => midi - o >= 0 && midi - o <= FRETS).pop();
    if (open == null) continue;
    minFret = Math.min(minFret, midi - open);
    maxFret = Math.max(maxFret, midi - open);
  }
  if (minFret === Infinity) return { minFret: 0, maxFret: 5 };
  minFret = Math.max(0, minFret - 1);
  maxFret = Math.min(FRETS, Math.max(maxFret + 1, minFret + 4));
  return { minFret, maxFret };
}
