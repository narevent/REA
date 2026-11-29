/**
 * inspector.js
 *
 * The property panels: exercise, bar, note.
 *
 * Every field an exercise, a bar or a note can carry is here, including the
 * ones with no notation — the timing nudge, the attack time, the loudness,
 * the scale-degree alias, the pickup-bar repeat count.  Those are exactly the
 * properties that distinguish the imported lessons from a plain melody, so an
 * editor that could only place noteheads would not be able to author them.
 *
 * Fields are declared, not hand-written, because they nearly all behave the
 * same way: read a value out of the document, write it back on change, and
 * apply to every selected item at once.  Where several notes are selected and
 * disagree, the control shows "—" and only overwrites the ones the teacher
 * actually edits.
 */

import {
  DURATIONS, MODIFIERS, MODIFIER_LABELS, MAX_OFFSET_MS, MAX_VISUAL_OFFSET_PX,
  OFFSET_GAIN, describeNote, splitToken, buildToken,
} from "./scoreDoc.js?v=185";
import { labelWithAccidental, labelWithDuration, labelWithNotehead } from "./glyphs.js?v=185";
import { keyDisplayName } from "../notation.js?v=185";

const MIXED = "—"; // em dash: several selected items, several values

/** Source octave index 0 is the octave a musician calls 3 (see
 *  `noteTokenToMidi` in notation.js, where index 1 is middle C's octave).
 *  Everything the teacher sees is in written octaves; the index stays in the
 *  document. */
const OCTAVE_BASE = 3;

/** Tuplet ratios, shared with the toolbar's buttons so a "5" means the same
 *  thing in both places. */
export const TUPLET_CHOICES = [[3, 2], [5, 4], [6, 4], [7, 4]];

/** The note letters, in staff order, with what each sounds like said out
 *  loud — `h` is the one that catches everybody. */
const LETTER_CHOICES = [
  ["c", "C"], ["d", "D"], ["e", "E"], ["f", "F"],
  ["g", "G"], ["a", "A"], ["h", "B"],
];

/** What the server offers when the options request has not landed yet — the
 *  panel is drawn before the first fetch returns, and a select with no options
 *  in it is a control that cannot be used rather than one that is loading. */
const SEPARATOR_FALLBACK = [
  { value: "", label: "None" },
  { value: "apostrophe", label: "Apostrophe (breath)" },
  { value: "thin", label: "Thin barline" },
  { value: "thick", label: "Thick barline" },
  { value: "double", label: "Double barline" },
  { value: "dashed", label: "Dashed barline" },
  { value: "marker", label: "Marker" },
];
const NOTE_LABEL_FALLBACK = [
  { value: "", label: "Nothing" },
  { value: "degree", label: "Scale degrees" },
  { value: "letter", label: "Note names" },
  { value: "letter_octave", label: "Note names with octave" },
  { value: "roman", label: "Roman numerals" },
];
const BAR_NUMBER_FALLBACK = [
  { value: "none", label: "None" },
  { value: "all", label: "Every bar" },
  { value: "row", label: "First bar of each line" },
];
const NOTEHEAD_FALLBACK = [
  { value: "", label: "Normal" },
  { value: "cross", label: "Cross" },
  { value: "diamond", label: "Diamond" },
  { value: "triangle", label: "Triangle" },
  { value: "square", label: "Square" },
  { value: "slash", label: "Slash" },
];

/** The clefs a bar can be written in, named as the library names them and
 *  labelled as a musician reads them. */
const CLEF_CHOICES = [
  { value: "Violin", label: "Treble (Violin)" },
  { value: "Bass", label: "Bass" },
  { value: "Alto", label: "Alto" },
  { value: "Tenor", label: "Tenor" },
  { value: "Soprano", label: "Soprano" },
];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** One labelled control, plus its hint. */
function fieldRow(spec, control) {
  const row = element("label", "ed-field");
  row.appendChild(element("span", "ed-field-lbl", spec.label));
  row.appendChild(control);
  if (spec.hint) row.appendChild(element("span", "ed-field-hint", spec.hint));
  return row;
}

function datalistFor(id, values) {
  const list = element("datalist");
  list.id = id;
  (values || []).forEach((value) => {
    const option = element("option");
    option.value = value;
    list.appendChild(option);
  });
  return list;
}

/**
 * Build the control for one field spec.
 *
 * @param {object} spec   {key, label, type, options, min, max, step, hint}
 * @param {*} value       the shared value, or the MIXED marker
 * @param {function} commit  called with the new value
 */
function buildControl(spec, value, commit) {
  const mixed = value === MIXED;

  if (spec.type === "checkbox") {
    const input = element("input");
    input.type = "checkbox";
    input.className = "ed-check";
    input.indeterminate = mixed;
    input.checked = !mixed && !!value;
    input.addEventListener("change", () => commit(input.checked));
    const row = element("label", "ed-field ed-field-check");
    row.appendChild(input);
    row.appendChild(element("span", "ed-field-lbl", spec.label));
    if (spec.hint) row.appendChild(element("span", "ed-field-hint", spec.hint));
    return { row, input };
  }

  if (spec.type === "select") {
    const select = element("select", "ed-input");
    if (mixed) {
      const option = element("option", null, MIXED);
      option.value = MIXED;
      select.appendChild(option);
    }
    (spec.options || []).forEach((option) => {
      const node = element("option", null, option.label);
      node.value = String(option.value);
      select.appendChild(node);
    });
    select.value = mixed ? MIXED : String(value ?? "");
    select.addEventListener("change", () => {
      if (select.value === MIXED) return;
      const chosen = (spec.options || []).find((o) => String(o.value) === select.value);
      commit(chosen ? chosen.value : select.value);
    });
    return { row: fieldRow(spec, select), input: select };
  }

  /**
   * A row of buttons instead of a dropdown.
   *
   * For a short, fixed set of choices this is simply the better control, and
   * the editor's own toolbar had already proved it: the accidental buttons
   * there were easier to use than the identical dropdown in this panel,
   * because every option is visible, the current one is visible, and choosing
   * costs one click instead of a click-read-click.  Everything with a handful
   * of options — the letter, the accidental, the note value, the tuplet —
   * uses it now.  The wordier fields keep their selects.
   */
  if (spec.type === "buttons") {
    const wrap = element("div", "ed-btnset");
    (spec.options || []).forEach((option) => {
      const button = element("button", "ed-choice", option.label);
      button.type = "button";
      if (option.title) button.title = option.title;
      // A note value is labelled with the note, not with its fraction, and a
      // notehead with the shape rather than its name.
      if (option.duration != null) labelWithDuration(button, option.duration, option.label);
      else if (option.notehead != null) labelWithNotehead(button, option.notehead, option.label);
      else if (option.accidental !== undefined) {
        labelWithAccidental(button, option.accidental, option.label);
      }
      // A null option ("none of these") is on when the field is empty.
      const on = option.value === null
        ? value == null
        : String(option.value) === String(value ?? "");
      button.classList.toggle("is-on", !mixed && on);
      button.addEventListener("click", () => commit(option.value));
      wrap.appendChild(button);
    });
    if (mixed) wrap.classList.add("is-mixed");
    return { row: fieldRow(spec, wrap), input: wrap };
  }

  if (spec.type === "range") {
    const wrap = element("div", "ed-range");
    const slider = element("input");
    slider.type = "range";
    slider.min = spec.min;
    slider.max = spec.max;
    slider.step = spec.step || 1;
    slider.value = mixed ? (spec.min + spec.max) / 2 : value;
    const number = element("input");
    number.type = "number";
    number.className = "ed-input ed-input-num";
    number.min = spec.min;
    number.max = spec.max;
    number.step = spec.step || 1;
    number.value = mixed ? "" : value;
    number.placeholder = mixed ? MIXED : "";
    const push = (raw) => {
      const parsed = Number(raw);
      if (Number.isNaN(parsed)) return;
      const clamped = Math.max(spec.min, Math.min(spec.max, parsed));
      slider.value = clamped;
      number.value = clamped;
      commit(clamped);
    };
    slider.addEventListener("input", () => push(slider.value));
    number.addEventListener("change", () => push(number.value));
    wrap.appendChild(slider);
    wrap.appendChild(number);
    return { row: fieldRow(spec, wrap), input: number };
  }

  const input = element("input");
  input.className = "ed-input";
  input.type = spec.type === "number" ? "number" : "text";
  if (spec.min != null) input.min = spec.min;
  if (spec.max != null) input.max = spec.max;
  if (spec.step != null) input.step = spec.step;
  input.value = mixed || value == null ? "" : String(value);
  input.placeholder = mixed ? MIXED : (spec.placeholder || "");
  if (spec.suggestions && spec.suggestions.length) {
    const id = `ed-list-${spec.key}`;
    input.setAttribute("list", id);
    input.dataset.datalist = id;
  }
  input.addEventListener("change", () => {
    if (spec.type === "number") {
      if (input.value === "" && spec.nullable) return commit(null);
      const parsed = Number(input.value);
      if (Number.isNaN(parsed)) return;
      return commit(parsed);
    }
    return commit(input.value);
  });
  const row = fieldRow(spec, input);
  if (spec.suggestions && spec.suggestions.length) {
    row.appendChild(datalistFor(input.dataset.datalist, spec.suggestions));
  }
  return { row, input };
}

/** The value shared by every item, or MIXED when they disagree. */
function sharedValue(items, key) {
  if (!items.length) return null;
  const first = items[0][key];
  return items.every((item) => item[key] === first) ? first : MIXED;
}

/**
 * Render a group of fields into *parent*.
 *
 * @param {HTMLElement} parent
 * @param {string} title
 * @param {Array} specs
 * @param {Array} items      the objects being edited (1..n)
 * @param {function} onChange  (key, value) => void
 */
function renderGroup(parent, title, specs, items, onChange) {
  const group = element("div", "ed-group");
  if (title) group.appendChild(element("h3", "ed-group-title", title));
  specs.forEach((spec) => {
    let value = spec.get ? spec.get(items) : sharedValue(items, spec.key);
    // `scale` lets a field be *shown* in the unit it means while being stored
    // in the unit the source library uses.  The playback offset is the case
    // this exists for: stored in the library's own steps, edited and read in
    // milliseconds, because milliseconds are what it does.
    const scale = spec.scale || 1;
    if (scale !== 1 && value !== MIXED && value != null) value *= scale;
    const { row } = buildControl(spec, value, (next) => {
      // A scaled field goes back in its stored unit.  `round` says how many
      // decimals that unit keeps: milliseconds shown, seconds stored, and
      // rounding those to whole numbers would turn every pause into none.
      let back = next;
      if (scale !== 1 && next != null) {
        const factor = 10 ** (spec.round != null ? spec.round : 0);
        back = Math.round((next / scale) * factor) / factor;
      }
      onChange(spec.key, back, spec);
    });
    group.appendChild(row);
  });
  parent.appendChild(group);
}

export class Inspector {
  /**
   * @param {HTMLElement} root
   * @param {object} hooks  {onMeta, onKey, onBar, onNote}
   */
  constructor(root, hooks) {
    this.root = root;
    this.hooks = hooks;
    this.options = null;
    this.tab = "note";
  }

  setOptions(options) { this.options = options; }

  /** Redraw for the current document + selection. */
  /**
   * Render just the note panel, into somewhere that is not the sidebar.
   *
   * The right-click menu shows the same properties as the Note tab, and shows
   * them by *being* the Note tab: same field declarations, same commit path,
   * same validation.  A second compact copy of the panel would be a second
   * place for a field to be forgotten, and the two would drift the first time
   * one gained a property.  Only the styling differs, through the class on
   * the host — see `.ed-menu` in editor.css, which drops the hints and
   * tightens the spacing.
   */
  renderNoteMenu(host, doc, selection) {
    this.doc = doc;
    this.selection = selection;
    host.innerHTML = "";
    if (!doc || !selection.notes.length) return;
    this._renderNotes(host);
  }

  /** The Bar tab, rendered into a popup at the cursor — the note menu's
   *  counterpart, and the same panel for the same reason. */
  renderBarMenu(host, doc, selection) {
    this.doc = doc;
    this.selection = selection;
    host.innerHTML = "";
    if (!doc || !selection.bars.length) return;
    this._renderBars(host);
  }

  render(doc, selection) {
    this.doc = doc;
    this.selection = selection;
    this.root.innerHTML = "";
    if (!doc) return;

    const tabs = element("div", "ed-tabs");
    [
      ["note", `Note${selection.notes.length > 1 ? ` (${selection.notes.length})` : ""}`],
      ["bar", `Bar${selection.bars.length > 1 ? ` (${selection.bars.length})` : ""}`],
      ["exercise", "Exercise"],
    ].forEach(([key, label]) => {
      const button = element("button", `ed-tab${this.tab === key ? " is-active" : ""}`, label);
      button.type = "button";
      button.addEventListener("click", () => { this.tab = key; this.render(doc, selection); });
      tabs.appendChild(button);
    });
    this.root.appendChild(tabs);

    const body = element("div", "ed-tab-body");
    this.root.appendChild(body);

    if (this.tab === "note") this._renderNotes(body);
    else if (this.tab === "bar") this._renderBars(body);
    else this._renderExercise(body);
  }

  // -- notes -------------------------------------------------------------

  _renderNotes(body) {
    const positions = this.selection.notes || [];
    const events = positions
      .map(({ barIndex, noteIndex }) => {
        const bar = this.doc.bars[barIndex];
        return bar ? bar.events[noteIndex] : null;
      })
      .filter(Boolean);

    if (!events.length) {
      body.appendChild(element(
        "p", "ed-hint",
        "Select a note to edit it — click a notehead, or double-click empty staff to write a new one."
      ));
      return;
    }

    const commit = (key, value) => this.hooks.onNote(positions, { [key]: value });

    if (events.length === 1) {
      const summary = element("div", "ed-note-summary");
      summary.appendChild(element("span", "ed-note-pitch", describeNote(events[0], this.doc.key_signature)));
      summary.appendChild(element(
        "span", "ed-note-place",
        `bar ${positions[0].barIndex + 1}, note ${positions[0].noteIndex + 1}`
      ));
      body.appendChild(summary);
    }

    // Pitch, spelled the way the source spells it: letter, octave index and
    // an optional modifier, rather than a single opaque token.
    const token = events.length === 1 ? splitToken(events[0].note_name) : null;
    const pitchSpecs = [
      {
        // "Note", not "Letter": with the note-name field gone these buttons
        // *are* how the note is chosen, and a teacher picking one is picking
        // a note, not a character.
        key: "__letter", label: "Note", type: "buttons",
        options: LETTER_CHOICES.map(([letter, title]) => ({ value: letter, label: letter, title })),
        get: () => (token ? token.letter : MIXED),
      },
      {
        // Shown as the octave a musician would name — C4 is middle C — rather
        // than as the source library's index, where middle C lives in octave
        // 1.  The index is a storage detail: nobody reading a stave thinks
        // "octave 1", the panel's own summary line above already says "F♯5",
        // and a control that disagreed with the summary sitting two rows above
        // it was the surest way to make a teacher mistrust both.  Stored
        // unchanged; only the number on screen moves.
        key: "__octave", label: "Octave", type: "number",
        min: OCTAVE_BASE, max: OCTAVE_BASE + 9,
        hint: "The octave as it is written: 4 is the middle-C octave.",
        get: () => (token ? token.octave + OCTAVE_BASE : MIXED),
      },
      {
        key: "__modifier", label: "Accidental", type: "buttons",
        options: MODIFIERS.map((m) => ({
          value: m === null ? "" : m,
          accidental: m,
          label: MODIFIER_LABELS[m === null ? "null" : m],
          title: MODIFIER_LABELS[m === null ? "null" : m],
        })),
        get: () => (token ? (token.modifier || "") : MIXED),
      },
    ];

    // The token itself, read-only.  It is what the library stores and worth
    // seeing, but it is *derived* from the three controls above — typing into
    // it and then touching a button meant one of the two edits silently won.
    // The note name now follows the letter, octave and accidental, which is
    // the direction the teacher actually works in.
    if (events.length === 1) {
      const token_row = element("div", "ed-token");
      token_row.appendChild(element("span", "ed-token-lbl", "Stored as"));
      token_row.appendChild(element("code", "ed-token-value", events[0].note_name || "—"));
      body.appendChild(token_row);
    }

    renderGroup(body, "Pitch", pitchSpecs, events, (key, value) => {
      if (key === "note_name") return commit("note_name", value);
      // The three spelling controls edit one token, so each rebuilds it from
      // the note's own current parts — never from a stale cached token.
      return this.hooks.onNote(positions, (event) => {
        const parts = splitToken(event.note_name);
        if (key === "__letter") parts.letter = value;
        if (key === "__octave") parts.octave = Number(value) - OCTAVE_BASE;
        if (key === "__modifier") parts.modifier = value || null;
        return { note_name: buildToken(parts) };
      });
    });

    renderGroup(body, "Rhythm", [
      {
        // Shortest first, matching the toolbar palette and the number keys.
        key: "duration", label: "Note value", type: "buttons",
        options: DURATIONS.slice().reverse().map((d) => ({
          value: d.value, label: d.short, title: `${d.label} — ${d.short}`, duration: d.value,
        })),
      },
      {
        key: "tuplet_num", label: "Tuplet", type: "buttons",
        options: [{ value: 0, label: "—", title: "No tuplet" }].concat(
          TUPLET_CHOICES.map(([num, den]) => ({
            value: num, label: String(num), title: `${num} in the time of ${den}`,
          }))
        ),
        hint: "The note keeps its written value and sounds a fraction of it.",
      },
    ], events, (key, value, spec) => {
      // A tuplet is the one property here that is not a property of a note:
      // it is a statement about a group of them, and only the editor knows
      // whether this selection is a group the stave can actually draw.  So
      // it goes back through the same door the toolbar's buttons use rather
      // than being written onto the notes from here — writing it directly is
      // how a lone note came to be marked as a triplet, which nothing could
      // draw and which the playback shortened all the same.
      if (key !== "tuplet_num") return commit(key, value, spec);
      return this.hooks.onTuplet(positions, Number(value));
    });

    // Not part of Rhythm: an offset is not a note value and does not change
    // one.  Where the note is written stays exactly where it is written — this
    // moves only the moment it sounds, which is the thing these exercises use
    // it for and the thing the field's old name and its nudge-shaped mark on
    // the stave both managed to hide.
    renderGroup(body, "Playback timing", [
      {
        key: "horizontal_offset_ms", label: "Playback offset", type: "range",
        min: -MAX_OFFSET_MS, max: MAX_OFFSET_MS, step: OFFSET_GAIN, scale: OFFSET_GAIN,
        hint: "Milliseconds. The note sounds earlier (−) or later (+) than it is written; " +
          "the notation itself does not move.",
      },
    ], events, commit);

    // Polyphony.  The voice moves whole chords (see `ScoreDoc.setVoice`), so
    // it goes through the editor rather than writing the field directly.
    renderGroup(body, "Voice and chord", [
      {
        key: "voice", label: "Voice", type: "buttons",
        get: (items) => {
          const first = items[0].voice || 1;
          return items.every((e) => (e.voice || 1) === first) ? first : MIXED;
        },
        options: [1, 2, 3, 4].map((v) => ({ value: v, label: String(v) })),
        hint: "Voice 1 is the melody a student sings. Ctrl+Alt+1…4.",
      },
      {
        key: "stacked", label: "Sounds with the note before (chord)", type: "checkbox",
        get: (items) => {
          const first = !!items[0].stacked;
          return items.every((e) => !!e.stacked === first) ? first : MIXED;
        },
        hint: "Shift+letter or Alt+2…9 adds a note to a chord.",
      },
    ], events, (key, value) => {
      if (key === "voice") this.hooks.onVoice(positions, value);
      else commit(key, value);
    });

    // Its counterpart, and deliberately in a group of its own so the two are
    // never read as one control with two spellings: this one moves the
    // notehead and leaves the sound alone.
    renderGroup(body, "Notation", [
      {
        key: "visual_offset_px", label: "Visual offset", type: "range",
        min: -MAX_VISUAL_OFFSET_PX, max: MAX_VISUAL_OFFSET_PX, step: 1,
        hint: "Pixels. Moves the notehead left (−) or right (+) on the stave — " +
          "for spacing that reads badly. When it sounds does not change.",
      },
      {
        key: "accidental_offset_px", label: "Accidental offset", type: "range",
        min: -40, max: 40, step: 1,
        hint: "Pixels. Moves only the sharp or flat, left (−) or right (+) — " +
          "for one that crowds its neighbour.",
      },
      {
        // The mark after the note.  It is a note property rather than a bar
        // one because that is where it sits in the source and where a
        // musician puts it: between these two notes, not at the end of
        // something.  How much silence it opens is the exercise's to say —
        // see the Exercise panel — so a breath is the same length wherever
        // it appears.
        key: "separator", label: "Separator after", type: "select",
        options: (this.options && this.options.separators) || SEPARATOR_FALLBACK,
        hint: "Drawn after this note, and heard as the exercise's separator time.",
      },
      {
        // Six shapes, drawn.  A dropdown made a teacher read the word
        // "diamond" to find out what the note would look like, which is a
        // translation a row of the shapes themselves does not ask for.
        key: "notehead", label: "Notehead", type: "buttons",
        options: ((this.options && this.options.noteheads) || NOTEHEAD_FALLBACK)
          .map((option) => Object.assign({}, option, {
            notehead: option.value, title: option.label,
          })),
      },
    ], events, commit);

    renderGroup(body, "Sound", [
      { key: "volume", label: "Volume", type: "range", min: 0, max: 127, step: 1 },
      {
        key: "attack_decay_time", label: "Attack / decay", type: "number",
        min: 0, max: 5, step: 0.005, nullable: true,
        hint: "Seconds. Leave empty to use the exercise default.",
      },
    ], events, commit);

    renderGroup(body, "Role", [
      {
        key: "alias_degree", label: "Degree alias", type: "text",
        hint: "What the note is called in the exercise — a scale degree (1..8, 5', 5,) or a chromatic index.",
      },
      {
        key: "is_rest", label: "Rest", type: "checkbox",
        hint: "A silent slot: it still takes its duration.",
      },
      {
        key: "is_enharmonic", label: "Follows the key signature", type: "checkbox",
        hint: "The note takes its accidental from the key rather than from its own token.",
      },
      { key: "event_type", label: "Event type", type: "text" },
    ], events, commit);
  }

  // -- bars --------------------------------------------------------------

  _renderBars(body) {
    const indices = this.selection.bars.length
      ? this.selection.bars
      : Array.from(new Set((this.selection.notes || []).map((n) => n.barIndex)));
    const bars = indices.map((i) => this.doc.bars[i]).filter(Boolean);

    if (!bars.length) {
      body.appendChild(element("p", "ed-hint", "Select a bar — click the empty part of one, or select a note in it."));
      return;
    }

    const commit = (key, value) => this.hooks.onBar(indices, { [key]: value });
    const options = this.options || {};

    const specs = [
      {
        key: "label", label: "Label", type: "text",
        hint: "Drawn above the bar — a Roman numeral for a harmonic function, or a chord name.",
      },
      {
        key: "music_mode_chord", label: "Key of this bar", type: "text",
        suggestions: options.mode_chords || [],
        hint: "German root + mode, e.g. As_Major. Sets the key signature the stave draws.",
      },
      {
        // A choice, not a typed name.  The library is written entirely in
        // `Violin`, so the field had never had to be anything else and a free
        // text box was as good as a list of one; now that the stave actually
        // draws the clef, choosing another is a real edit and the panel has to
        // say which ones exist.  Anything the import brings in that is not on
        // this list is kept as an extra option rather than silently changed.
        key: "music_clef", label: "Clef", type: "select",
        options: CLEF_CHOICES.concat(
          (options.clefs || [])
            .filter((name) => !CLEF_CHOICES.some((c) => c.value === name))
            .map((name) => ({ value: name, label: name })),
        ),
        hint: "Drawn at the start of every line, and wherever it changes.",
      },
      {
        key: "music_rhythm", label: "Rhythm", type: "text",
        suggestions: options.rhythms || [],
      },
      {
        key: "is_incomplete_bar", label: "Pickup bar", type: "checkbox",
        hint: "An upbeat: it is played but does not count as a full bar.",
      },
      {
        key: "incomplete_bar_playback_count", label: "Pickup repeats", type: "number",
        min: 0, max: 99,
      },
    ];

    if (this.doc.system === "relative") {
      specs.push(
        {
          key: "degree", label: "Scale degree", type: "text",
          hint: "The degree this bar is built on — e.g. 1, 5', 5, or a run like 3,2,1.",
        },
        {
          key: "quality", label: "Degree quality", type: "select",
          options: [
            { value: "natural", label: "Natural" },
            { value: "raised", label: "Raised" },
            { value: "lowered", label: "Lowered" },
          ],
        },
      );
    }

    renderGroup(body, bars.length > 1 ? `${bars.length} bars` : `Bar ${indices[0] + 1}`, specs, bars, commit);

    renderGroup(body, "On the page", [
      {
        // Shown as a percentage, stored as a factor.  Dragging the bar's
        // right-hand barline on the stave sets the same value.
        key: "width_scale", label: "Width", type: "range",
        min: 25, max: 400, step: 5, scale: 100, round: 2,
        hint: "Percent of the width the notes ask for. Or drag the barline on the stave.",
      },
      {
        key: "note_align", label: "Notes in the bar", type: "buttons",
        options: [
          { value: null, label: "Spread" },
          { value: 0, label: "Left" },
          { value: 0.5, label: "Centre" },
          { value: 1, label: "Right" },
        ],
        hint: "Spread fills the bar. The others keep the notes at their own spacing and place them.",
      },
      {
        key: "note_align", label: "Position", type: "range",
        min: 0, max: 100, step: 5, scale: 100, round: 2,
        hint: "Anywhere between the left barline (0) and the right (100).",
      },
    ], bars, commit);
  }

  // -- the exercise ------------------------------------------------------

  _renderExercise(body) {
    const meta = this.doc.meta;
    const options = this.options || {};
    const commit = (key, value) => this.hooks.onMeta({ [key]: value });
    const asOptions = (list) => (list || []).map((o) =>
      (typeof o === "object" ? { value: o.value, label: o.label } : { value: o, label: o })
    );

    if (this.doc.system === "relative") {
      const keys = options.keys || [];
      const keyRow = element("div", "ed-group");
      keyRow.appendChild(element("h3", "ed-group-title", "Key"));
      const select = element("select", "ed-input");
      keys.forEach((key) => {
        const option = element("option", null, keyDisplayName(key.name));
        option.value = String(key.id);
        select.appendChild(option);
      });
      select.value = String(this.doc.key_model ?? "");
      select.addEventListener("change", () => {
        const key = keys.find((k) => String(k.id) === select.value);
        if (key) this.hooks.onKey(key);
      });
      keyRow.appendChild(fieldRow(
        { label: "Built on", hint: "Changing the key re-signs every bar; the written notes stay as they are." },
        select
      ));
      body.appendChild(keyRow);

      renderGroup(body, "Identity", [
        { key: "texture", label: "Texture", type: "select", options: asOptions((options.relative || {}).textures) },
        {
          key: "formula_name", label: "Formula", type: "text",
          suggestions: (options.relative || {}).formula_names,
          hint: "Melodic lessons only: Octave, Quinta, Extended.",
        },
        {
          key: "category", label: "Category", type: "select",
          options: [{ value: "", label: "— (melodic)" }].concat(asOptions((options.relative || {}).categories)),
        },
        { key: "inversion", label: "Inversion", type: "text", suggestions: (options.relative || {}).inversions, hint: "Figured bass: 53 63 64, or 7 65 43 2." },
        { key: "interval_name", label: "Interval", type: "text", suggestions: (options.relative || {}).interval_names },
        { key: "part", label: "Part", type: "text", suggestions: (options.relative || {}).parts },
        {
          key: "variant", label: "Variant", type: "text",
          suggestions: (options.relative || {}).variants,
          hint: "What makes this exercise different from its siblings — SKALA, ABC, v1_F …",
        },
      ], [meta], commit);
    } else {
      const absolute = options.absolute || {};
      renderGroup(body, "Identity", [
        { key: "texture", label: "Texture", type: "select", options: asOptions(absolute.textures) },
        { key: "category", label: "Category", type: "select", options: asOptions(absolute.categories) },
        { key: "span", label: "Span", type: "select", options: [{ value: "", label: "— (harmonic)" }].concat(asOptions(absolute.spans)) },
        {
          key: "grades", label: "Octave range", type: "text", suggestions: absolute.grades,
          // Stored as "2Grades" / "3Grades", read by everyone as the number of
          // octaves the Extended span covers.  The field keeps its name (it is
          // in the data and the API); the label says what it means.
          hint: "Extended span only: 2Grades / 3Grades — how many octaves the exercise covers.",
        },
        { key: "quality", label: "Quality", type: "text", suggestions: absolute.qualities },
        { key: "interval_size", label: "Interval size", type: "text", suggestions: absolute.interval_sizes },
        { key: "inversion", label: "Inversion", type: "text", suggestions: absolute.inversions },
        { key: "part", label: "Part", type: "text", suggestions: absolute.parts },
        {
          key: "phase", label: "Phase", type: "number", min: 0, max: 2,
          hint: "Harmonic lessons: 1 presents the material melodically, 2 harmonically. 0 for melodic lessons.",
        },
        { key: "exercise_number", label: "Exercise number", type: "number", min: 1, max: 99 },
        {
          key: "exercise_type", label: "Exercise type", type: "text",
          suggestions: absolute.exercise_types,
          hint: "What the student does: listening_model, singing_model, guessing_notes …",
        },
        { key: "timed", label: "Timed", type: "checkbox" },
        { key: "chromatic", label: "Chromatic", type: "checkbox" },
      ], [meta], commit);
    }

    this._renderStyle(body, meta, commit);

    renderGroup(body, "Provenance", [
      { key: "default_rhythm", label: "Default rhythm", type: "text", suggestions: options.rhythms },
      {
        key: "source_file", label: "Source file", type: "text",
        hint: "Where this exercise was imported from. Blank for one written here.",
      },
    ], [meta], commit);
  }

  /**
   * How the exercise is laid out and paced — its *style*.
   *
   * These are the settings the source files have always carried and nothing
   * ever read: how far apart the bars sit, whether the stems are drawn, how
   * long a breath lasts, whether a phrase carries over the barline.  They are
   * per exercise, because that is where they were, and a named style is a way
   * of setting twelve of them at once rather than a thing an exercise belongs
   * to — see `ScoreStyle` on the server for why the link is a copy.
   */
  _renderStyle(body, meta, commit) {
    const options = this.options || {};
    const styles = options.styles || [];

    const group = element("div", "ed-group");
    group.appendChild(element("h3", "ed-group-title", "Style"));
    const picker = element("div", "ed-style-row");
    const select = element("select", "ed-input");
    const none = element("option", null, "Apply a style…");
    none.value = "";
    select.appendChild(none);
    styles.forEach((style) => {
      const option = element("option", null,
        style.is_default ? `${style.name} (house style)` : style.name);
      option.value = String(style.id);
      select.appendChild(option);
    });
    select.addEventListener("change", () => {
      const style = styles.find((s) => String(s.id) === select.value);
      select.value = "";
      if (style && this.hooks.onStyle) this.hooks.onStyle(style);
    });
    picker.appendChild(select);
    // Keeping a style is an administrator's act — it is the method's own
    // look, and every exercise it is applied to takes it.  Applying one is
    // anybody's.
    if (options.is_admin) {
      const keep = element("button", "ed-btn ed-btn-quiet", "Save as style…");
      keep.type = "button";
      keep.addEventListener("click", () => this.hooks.onSaveStyle && this.hooks.onSaveStyle());
      picker.appendChild(keep);
    }
    group.appendChild(picker);
    group.appendChild(element(
      "p", "ed-hint",
      "Applying a style copies its settings here. Nothing stays linked, so "
      + "editing the style later leaves this exercise as it is.",
    ));
    body.appendChild(group);

    renderGroup(body, "On the page", [
      {
        key: "mid_bar_space", label: "Gap between bars", type: "number",
        min: 0, max: 200, step: 1, hint: "Pixels between one bar and the next.",
      },
      {
        key: "bars_per_row", label: "Bars per line", type: "number",
        min: 0, max: 16, step: 1,
        hint: "0 fits as many as the width allows.",
      },
      {
        key: "auto_align", label: "Stretch lines to the width", type: "checkbox",
        hint: "Off leaves every bar the width its notes ask for.",
      },
      {
        key: "align_to_center", label: "Centre each line", type: "checkbox",
      },
      {
        key: "draw_only_note_heads", label: "Note heads only", type: "checkbox",
        hint: "Hides stems, flags and beams. The Rhythm view still shows them here, faintly.",
      },
      {
        key: "are_all_notes_same_duration", label: "Draw all notes alike", type: "checkbox",
        hint: "Every note drawn as the same value. What is played does not change.",
      },
      {
        key: "separator_space", label: "Gap at a separator", type: "number",
        min: 0, max: 120, step: 1, hint: "Pixels opened up around a separator.",
      },
      {
        key: "note_label_type", label: "Under each note", type: "select",
        options: options.note_labels || NOTE_LABEL_FALLBACK,
      },
      {
        key: "bar_number_type", label: "Bar numbers", type: "select",
        options: options.bar_numbers || BAR_NUMBER_FALLBACK,
      },
    ], [meta], commit);

    renderGroup(body, "Playback", [
      {
        // Milliseconds on screen, seconds in the document: the field has
        // always been in seconds and the numbers teachers reach for are
        // 40 and 120, not 0.04 and 0.12.
        key: "mid_bar_time", label: "Pause between bars", type: "number",
        min: 0, max: 5000, step: 10, scale: 1000, round: 3,
        hint: "Milliseconds of silence after each bar.",
      },
      {
        key: "mute_last_played_notes_after_bar_finishes",
        label: "Cut the last note at the barline", type: "checkbox",
        hint: "Off lets it ring into the pause, which is what carries a phrase across.",
      },
      {
        key: "separator_time", label: "Pause at a separator", type: "number",
        min: 0, max: 5000, step: 10, scale: 1000, round: 3,
        hint: "Milliseconds of silence at a separator.",
      },
      {
        key: "separator_cancel_previous_note",
        label: "Cut the note at a separator", type: "checkbox",
        hint: "Off lets the note ring through the breath.",
      },
    ], [meta], commit);
  }
}
