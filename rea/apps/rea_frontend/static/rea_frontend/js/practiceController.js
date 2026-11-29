/**
 * practiceController.js
 *
 * The interactive session engine behind each of the 10 practice chapters.
 *
 * The controller owns:
 *   - the round loop (one round per bar/question, depending on the mode),
 *   - the mic capture (singing modes),
 *   - the countdown timers (timed modes),
 *   - the live session deck UI (round progress, score ring, animated
 *     per-round feedback, and a celebration summary),
 *
 * It reuses the existing AudioPlayer + NotationRenderer so playback and
 * highlighting are identical to the lesson view.
 *
 * Each chapter maps to one of these modes:
 *   1  listen            loop playback of the bars (no input)
 *   2  sing_repeat        play bar -> sing -> note report + score
 *   3  guess              play bar (hidden) -> click bar -> score
 *   4  guess_timed        as 3, with a per-bar countdown
 *   5  sing_proposed      highlight random bar -> sing -> score
 *   6  guess_notes        play a note (hidden) -> write it on the answer staff
 *   7  guess_notes_t      as 6, with a per-bar countdown
 *   8  sing_notes         highlight a single note -> sing -> score
 *   9  sing_notes_t       as 8, with a per-bar countdown
 *  10  guess_multi        as 6 but multiple notes with generation options
 */

import { AudioPlayer } from "./audioPlayer.js?v=185";
import {
  PitchDetector, midiToName, getVoiceVibratoCents, getVoiceOnsetFloor,
} from "./pitchDetector.js?v=185";
import { API } from "./api.js?v=185";
import {
  buildBarSteps, barsToFlat, barPitches, barDegrees, barDurationMs,
  vexKeyOf, shuffle, randInt, tempoOf, isMelodic,
} from "./practiceData.js?v=185";
import {
  centsToScore, scoreGuessBar, scoreLabel,
} from "./practiceScore.js?v=185";
import { tuning } from "./difficulty.js?v=185";
import { keyAccidentals, modeChordToVexKey, parseNoteToken, shiftNoteOctave } from "./notation.js?v=185";
import { isSignedIn, loadNoteOctaves, saveNoteOctave } from "./account.js?v=185";
import { vexClef } from "./components/staveLayout.js?v=185";
import { AnswerStaff, naturalMidi, tokenStep, writtenName } from "./components/answerStaff.js?v=185";

const TIMED_DEFAULT = 8;   // per-bar countdown (seconds)
// Above this many rounds the per-round pips stop being readable (a 39-bar
// combination wrapped to three rows of dots) — the bar and the counter carry
// progress on their own from there.
const PIP_LIMIT = 20;
const SING_TAIL_MS = 600;  // extra recording tail so the user can finish
// How long one reference note may hold the marker.
//
// PATIENCE is the promise that the exercise waits while the singer looks for
// the note.  It has to end somewhere — a voice that never settles would
// otherwise park the bar on its first reference forever — but it is measured
// in the singer's own note-lengths, so it is generous at any tempo, and in
// how many of them by the student's difficulty setting (`difficulty.js`):
// a beginner gets longer to find the note than someone who has chosen not to
// need it.
// Overhold is not a lead.  It exists for one case — a singer who has stopped
// doing the exercise and is sitting on a note — and for nothing else, because
// the marker moving off a note somebody is still singing is the whole
// complaint this work answers.  There is no longer any need for it to come
// early: the reading now appears on the note being sung and keeps refining
// while it is held, so a marker that stays put reads as "still listening"
// rather than as "stuck".  Generously long, with an absolute floor as well so
// a wound-down pace estimate cannot bring it into range.
const SLOT_OVERHOLD_PACES = 5;
const SLOT_OVERHOLD_MIN_MS = 3000;
// Silence ends the argument.  A short note is only a search if the singer went
// on to sing something better; if they stopped instead, it is what they sang
// and it answers its reference.
const SLOT_SILENCE_FLUSH_MS = 300;
// How much longer a real note is than a pause on the way to one.  A singer
// taking the phrase quickly sings notes of roughly equal length, so anything
// within this factor of the note that resolved it is a note in its own right;
// a plateau a fraction as long was the voice passing through.
const SLOT_SEARCH_RATIO = 2.2;
// Two readings this close together are the same note as far as any of this is
// concerned: a singer sagging off a note and coming back, or wavering inside
// one, moves further than a tuner would like and nowhere near a neighbouring
// degree.  Comfortably under a semitone, so two adjacent scale degrees are
// never confused for one.
const SLOT_SAME_NOTE_CENTS = 80;
// How far outside the span between two notes a pause may sit and still count
// as having been "on the way" between them.  A fifth of a semitone: enough for
// a scoop that overshoots a little, not enough to take in the note next door.
const SLOT_ON_THE_WAY_MARGIN = 0.2;

// ---------------------------------------------------------------------------
// Live note capture (singing modes 2, 5, 8, 9)
// ---------------------------------------------------------------------------
//
// The exercise does NOT wait for the *correct* note.  As soon as the singer
// settles on **any** pitch, that pitch is committed as the attempt for the
// current reference note, scored against it, and the marker moves on.  Singing
// a wrong note therefore costs points but never stalls the exercise — which is
// the whole point of a sight-singing drill: you keep going.
//
// Where a note begins and ends is decided by `makeNoteSegmenter` below, from
// three cues — an articulation (an onset from the detector), a confirmed change
// of pitch, and a gap.  The constants live with it.
//
// There is deliberately no *level* requirement for scoring a note.  One was
// tried (a note had to sit some margin above the calibrated gate) and it can
// only ever cause the exercise to stall: soft singing that the detector tracks
// perfectly well would fail it, the note would never score, and the marker
// would sit there.  Level belongs in one place — the calibrated noise gate in
// pitchDetector, which decides what counts as sound at all.

// Pitch-lock constants.  These now serve one caller only —
// `_captureFirstStablePitch`, which the soundcheck uses to read a single sung
// note for calibration.  The exercise's own note capture does not use the lock;
// it segments notes with `makeNoteSegmenter` (below), which knows about
// articulation onsets and so can tell two notes at the same pitch apart.
// What one note is worth in the single-note chapters (8, 9).  There is no
// phrase to take a tempo from, so the segmenter is given a plain note-length
// and left to it; every threshold it uses scales from this.
const SINGLE_NOTE_PACE_MS = 600;

// The 10 modes, keyed by chapter key.  Each carries enough metadata to render
// the session deck.  The `key` must match the chapter keys in chapters.js.
// A small inline-SVG glyph helper (no emoji).  Keeps the deck UI visual.
function glyph(name, size) {
  const s = size || 18;
  const common = 'width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  switch (name) {
    // The chapter glyphs (shared with the map and the session topbar) — without
    // them a chapter's icon fell through to the default circle here, so the
    // same exercise wore two different marks on two screens.
    case "wave": return '<svg ' + common + '><path d="M4 12h2M8 7v10M12 4v16M16 7v10M20 12h-2"/></svg>';
    case "ear": return '<svg ' + common + '><path d="M6 10a6 6 0 0 1 12 0c0 3-2 4-3 6s-1 4-3 4-2-2-2-4"/><path d="M9 10a3 3 0 0 1 6 0"/></svg>';
    case "note": return '<svg ' + common + '><circle cx="7" cy="18" r="3"/><circle cx="17" cy="16" r="3"/><path d="M10 18V6l10-2v12"/></svg>';
    case "seq": return '<svg ' + common + '><circle cx="6" cy="18" r="2.2"/><circle cx="12" cy="16" r="2.2"/><circle cx="18" cy="14" r="2.2"/><path d="M8 18V8M14 16V6M20 14V4"/></svg>';
    case "mic": return '<svg ' + common + '><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg>';
    case "clock": return '<svg ' + common + '><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>';
    case "info": return '<svg ' + common + '><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>';
    case "bars": return '<svg ' + common + '><path d="M4 12h2M8 7v10M12 4v16M16 7v10M20 12h-2"/></svg>';
    case "rounds": return '<svg ' + common + '><circle cx="6" cy="12" r="2.4"/><circle cx="12" cy="12" r="2.4"/><circle cx="18" cy="12" r="2.4"/></svg>';
    case "flame": return '<svg ' + common + '><path d="M12 3c4 4 5 7 3 11-1 2-3 3-3 3s-2-1-3-3c-2-4-1-7 3-11z"/><path d="M12 21c-3 0-5-2-5-5 0-1 1-2 2-2"/></svg>';
    case "play": return '<svg ' + common + ' fill="currentColor" stroke="none"><path d="M7 5l12 7-12 7z"/></svg>';
    case "stop": return '<svg ' + common + ' fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
    case "replay": return '<svg ' + common + '><path d="M3 12a9 9 0 1 0 3-7M3 4v5h5"/></svg>';
    case "check": return '<svg ' + common + '><path d="M5 12l5 5L20 7"/></svg>';
    case "next": return '<svg ' + common + '><path d="M9 6l6 6-6 6"/></svg>';
    default: return '<svg ' + common + '><circle cx="12" cy="12" r="8"/></svg>';
  }
}

export const PRACTICE_MODES = {
  listen:        { id: 1,  key: "listen",        needsMic: false, timed: false },
  sing_repeat:   { id: 2,  key: "sing_repeat",   needsMic: true,  timed: false },
  guess:         { id: 3,  key: "guess",          needsMic: false, timed: false },
  guess_timed:   { id: 4,  key: "guess_timed",    needsMic: false, timed: true  },
  sing_proposed: { id: 5,  key: "sing_proposed", needsMic: true,  timed: false },
  guess_notes:   { id: 6,  key: "guess_notes",    needsMic: false, timed: false },
  guess_notes_t: { id: 7,  key: "guess_notes_t", needsMic: false, timed: true  },
  sing_notes:    { id: 8,  key: "sing_notes",     needsMic: true,  timed: false },
  sing_notes_t:  { id: 9,  key: "sing_notes_t",   needsMic: true,  timed: true  },
  guess_multi:   { id: 10, key: "guess_multi",    needsMic: false, timed: false },
};

export class PracticeController {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.stage   the #notation container
   * @param {HTMLElement} opts.legend
   * @param {HTMLElement} opts.info    session deck container
   * @param {AudioPlayer} opts.player
   * @param {function} opts.renderNotation  (lesson, onBarClick) => NotationRenderer
   * @param {function} opts.setStatus     (msg) => void
   * @param {function} [opts.onSessionComplete]  (chapter, avg) => void
   */
  constructor({ stage, legend, info, player, renderNotation, renderKeyModelNotation, getKeyModel, setStatus, onSessionComplete }) {
    this.stage = stage;
    this.legend = legend;
    this.info = info;
    this.player = player;
    this.renderNotation = renderNotation;
    this.renderKeyModelNotation = renderKeyModelNotation || renderNotation;
    this.getKeyModel = getKeyModel || (() => null);
    this.setStatus = setStatus || (() => {});
    this.onSessionComplete = onSessionComplete || (() => {});

    this.chapter = null;
    this.mode = null;
    this.lesson = null;
    this.keyModel = null;          // resolved key model for note-based modes
    this.barSteps = null;
    this.renderer = null;
    this.running = false;
    this.round = 0;
    this.order = [];
    this.scores = [];
    this.detector = null;

    this.multiOpts = {
      generation: "intervals", interval: "thirds",
      chord: "5/3", seventh: "7", noteCount: 3,
    };

    // Listening (chapter 1) playback options.
    this.listenOpts = { repeat: false, random: false };
    // The bars the student has singled out to practise — see
    // `_toggleFocusBar`.  Empty means the whole exercise.
    this.focusBars = [];

    this._clickGuard = null;
    this._timer = null;
    this._loopTimer = null;
    this._roundToken = 0;
    this._countdownTimer = null;
  }

  // ---- lifecycle -----------------------------------------------------------

  /** Open a chapter against a lesson: render the deck + the score. */
  async openChapter(chapter, lesson) {
    this.stop();
    this._leaveFocus();
    this.chapter = chapter;
    this.mode = PRACTICE_MODES[chapter.key] || null;
    this.lesson = lesson;
    this.keyModel = null;
    this.barSteps = null;
    this.round = 0;
    this.scores = [];
    this.order = [];
    this._playedBars = new Set();
    this.running = false;

    // Note-based chapters (6-10) practise the bare scale degrees of the key
    // model, not the formula lesson.  Resolve and use the key model for
    // those, so the stave shows the 7 scale degrees (one per bar) instead
    // of the multi-note lesson bars.
    if (this._usesKeyModel()) {
      this.keyModel = await this._resolveKeyModel(lesson);
    }
    // The exercise as written, kept apart from the one this student sings:
    // their octave moves are applied to a copy, so moving a note back is
    // always moving it back to what the teacher wrote.
    this._rawLesson = this.lesson;
    this._rawKeyModel = this.keyModel;
    // Fetched once the account is known, and kept: a student's moves change
    // only through this controller, which updates the map itself.
    if (!this._octaves && isSignedIn()) this._octaves = await loadNoteOctaves();
    this._applyOctaves();
    this.barSteps = buildBarSteps(this._source());
    // A different exercise has different bars, so a selection made in the
    // last one would point at the wrong music here.
    this.focusBars = [];
    // The answer sheet is derived from the bars, so it goes when they do.
    this._degreeBarCache = null;

    this._renderDeck();
    this._renderScoreVisual();
    this._showNotes();
    this._setLegend(this.chapter.instruct);
  }

  /** The deck's fold handle: a tap toggles, a flick down folds, up opens. */
  _wireGrab(grab, foot) {
    if (!grab || !foot) return;
    const set = (folded) => {
      foot.classList.toggle("is-folded", folded);
      grab.setAttribute("aria-expanded", folded ? "false" : "true");
    };
    let y0 = null;
    grab.addEventListener("pointerdown", (e) => { y0 = e.clientY; grab.setPointerCapture && grab.setPointerCapture(e.pointerId); });
    grab.addEventListener("pointerup", (e) => {
      if (y0 == null) return;
      const dy = e.clientY - y0;
      y0 = null;
      if (Math.abs(dy) < 12) set(!foot.classList.contains("is-folded"));
      else set(dy > 0);
    });
  }

  // ---- focus mode ------------------------------------------------------------

  /**
   * An exercise, once started, takes the whole window: the header, the path
   * line and the previous/next bar step aside so nothing but the music and its
   * controls is left.  It is the app's own fullscreen, not the browser's —
   * the tabs stay.  The cross in the deck, or Esc, brings everything back.
   */
  _enterFocus() {
    if (document.body.classList.contains("exercise-focus")) return;
    document.body.classList.add("exercise-focus");
    this._focusKey = (e) => {
      if (e.key !== "Escape" || document.querySelector(".curriculum-scrim:not([hidden])")) return;
      this.stopSession();
      this._leaveFocus();
    };
    document.addEventListener("keydown", this._focusKey);
    // The stave lays itself out to the width it has, which just changed.
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }

  _leaveFocus() {
    document.body.classList.remove("exercise-focus");
    if (this._focusKey) document.removeEventListener("keydown", this._focusKey);
    this._focusKey = null;
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }

  /** True when the chapter practises the key model's scale degrees. */
  _usesKeyModel() {
    const k = this.mode && this.mode.key;
    return k === "guess_notes" || k === "guess_notes_t" ||
           k === "sing_notes" || k === "sing_notes_t" ||
           k === "guess_multi";
  }

  /** True for the chapters answered by clicking the score rather than singing.
   *
   *  These are the ones where the score doubles as the answer sheet, so they
   *  share a visual contract the singing chapters don't have: nothing on the
   *  stave moves or lights up while the question is being asked, and the
   *  moment an answer is given the score shows what was picked and what was
   *  right.  See `_markPick` / `_showAnswer`. */
  _isGuessing() {
    const k = this.mode && this.mode.key;
    return k === "guess" || k === "guess_timed" || k === "guess_notes" ||
           k === "guess_notes_t" || k === "guess_multi";
  }

  /** True for the chapters answered by writing the note on the answer staff
   *  (6, 7).  Their exercise stave is drawn without accidentals beside the
   *  notes, because it is there to show where the notes lie, and a sharp
   *  printed beside every answer would be the answer.  A relative exercise
   *  keeps its key signature — that is the key being practised, not a hint. */
  _isNoteWriting() {
    const k = this.mode && this.mode.key;
    return k === "guess_notes" || k === "guess_notes_t";
  }

  /** True when the exercise is in a key (relative, read from a key model),
   *  false for an absolute one, which is answered note by note with its own
   *  accidentals. */
  _inKey() {
    return !!(this._usesKeyModel() && this.keyModel);
  }

  /** The VexFlow key a bar is written in, or "" outside a key. */
  _barKey(barIndex) {
    if (!this._inKey()) return "";
    const bar = this.keyModel.bars && this.keyModel.bars[barIndex];
    return modeChordToVexKey((bar && bar.music_mode_chord) || "");
  }

  /** Mark the bar the student just clicked, before it has been judged.
   *
   *  A click on a stave has nothing of a button's press about it — without
   *  this the only sign the answer landed is the card that appears a beat
   *  later, and a student who is not sure they hit the bar clicks again. */
  _markPick(barIndex) {
    if (this.renderer && this.renderer.markBarResult) this.renderer.markBarResult(barIndex, "picked");
  }

  /**
   * Show the outcome of a guess on the score itself.
   *
   * The picked bar turns green or red, and when the pick was wrong the bar
   * that was actually played is framed as well, so the two are read together:
   * "you chose this one, it was that one" is the whole lesson of a guessing
   * round, and it is far easier to take from the notes than from a sentence
   * naming two bar numbers.  Then the answer is scrolled into view — after
   * the guess, never before it.
   */
  _showAnswer(pickedBar, answerBar, correct) {
    const r = this.renderer;
    if (!r || !r.markBarResult) return;
    if (pickedBar != null) r.markBarResult(pickedBar, correct ? "correct" : "wrong");
    if (answerBar != null && (!correct || pickedBar == null)) r.markBarResult(answerBar, "correct");
    if (r.highlightBar) r.highlightBar(answerBar != null ? answerBar : pickedBar, { reveal: false });
    if (r.revealBar) r.revealBar(answerBar != null ? answerBar : pickedBar);
  }

  /** Clear the previous round's answer marks and highlighting. */
  _clearAnswerMarks() {
    if (!this.renderer) return;
    this.renderer.clearHighlight();
    this.renderer.clearBarHighlight();
    if (this.renderer.clearBarResults) this.renderer.clearBarResults();
  }

  /** The data source (key model for note modes, lesson otherwise). */
  _source() {
    return (this._usesKeyModel() && this.keyModel) ? this.keyModel : this.lesson;
  }

  async _resolveKeyModel(lesson) {
    if (!lesson || !lesson.key_model) return null;
    try {
      return await this.getKeyModel(lesson.key_model);
    } catch (e) {
      this.setStatus("Could not load key model: " + e.message);
      return null;
    }
  }

  stop() {
    this.running = false;
    this._pitchGuard = null;
    this._question = null;
    this._multiHint = false;
    this._closeAccidentalHint();
    this._singleRun = false;
    this._roundToken++;
    this.player.stop();
    this._clearTimers();
    this._stopMic();
    this._clickGuard = null;
    this._closeOctavePopover();
    if (this.answerStaff) this.answerStaff.disarm();
    this._hideDoneButton();
    if (this.renderer && this.renderer.clearSungNote) this.renderer.clearSungNote();
    const bar = document.getElementById("countdown-bar");
    if (bar) bar.hidden = true;
  }

  _clearTimers() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._loopTimer) { clearTimeout(this._loopTimer); this._loopTimer = null; }
    if (this._countdownTimer) { cancelAnimationFrame(this._countdownTimer); this._countdownTimer = null; }
  }

  // ---- mic -----------------------------------------------------------------

  _stopMic() { if (this.detector) this.detector.stop(); }

  async _ensureMic() {
    // Browsers only expose the microphone to secure origins.  Over plain HTTP
    // — which is how a phone usually reaches a dev server on the LAN —
    // `navigator.mediaDevices` is not merely blocked but absent, so say that
    // plainly instead of failing on an undefined property.
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        window.isSecureContext === false
          ? "The microphone needs a secure connection. Open this page over HTTPS (or on localhost) to sing."
          : "This browser does not offer microphone access."
      );
    }
    if (!this.detector) this.detector = new PitchDetector();
    if (!this.detector.isRunning) await this.detector.start(() => {});
  }

  // ---- deck UI -------------------------------------------------------------

  _renderDeck() {
    const c = this.chapter;
    const m = this.mode;
    const source = this._source();
    const bars = (source && source.bars || []).length;
    const total = this._sessionTotal();

    // The staff is the exercise, so it owns the middle of the screen and the
    // chrome is pushed to two thin bands: what you are doing and how far in
    // (above), how to drive it (below).  Everything that used to sit under
    // the staff in tall blocks — the icon banner, the 84px score ring, the
    // duplicated instruction line — is gone or folded into those bands.
    const pips = total <= PIP_LIMIT ? '<div class="dsp-pips" id="d-pips"></div>' : "";

    this.info.innerHTML =
      '<div class="deck">' +
        '<div class="deck-head">' +
          '<div class="dh-title">' +
            '<span class="dh-name">' + c.title + "</span>" +
            '<span class="dh-tags">' +
              (m && m.needsMic ? '<span class="tag mic">' + glyph("mic", 12) + " mic</span>" : "") +
              (m && m.timed ? '<span class="tag timed">' + glyph("clock", 12) + " " + TIMED_DEFAULT + "s</span>" : "") +
              '<span class="tag">' + glyph("bars", 12) + " " + bars + "</span>" +
            "</span>" +
          "</div>" +
          '<div class="dh-progress">' +
            '<div class="dhp-line">' +
              '<span>Round <b id="d-round">0</b>/<b id="d-total">' + total + "</b></span>" +
              '<span id="d-streak"></span>' +
            "</div>" +
            '<div class="dsp-track"><div class="dsp-fill" id="d-fill"></div></div>' +
            pips +
          "</div>" +
          '<div class="dh-avg"><b id="d-avg" class="empty">–</b><small>avg</small></div>' +
          '<button type="button" class="dh-exit" id="d-exit" aria-label="Leave focus mode" title="Leave focus mode (Esc)">' +
            '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
          "</button>" +
        "</div>" +

        // The staff itself is moved in below — it is a long-lived node the
        // renderer draws into, not markup we can rebuild here.
        '<div class="deck-stage" id="deck-stage">' +
          (this._isNoteWriting()
            ? '<div class="answer-staff-wrap"><div class="answer-staff" id="d-answer"'
              + ' aria-label="Answer staff: write the note you heard"></div></div>'
            : "") +
        "</div>" +

        '<div class="deck-foot">' +
          // On a phone the band under the music can be folded away to the
          // transport alone, and opened again, by its handle.
          '<button type="button" class="deck-grab" id="d-grab" aria-label="Show or hide the exercise details" aria-expanded="true"><span></span></button>' +
          '<div class="deck-controls">' +
            '<button id="d-start" class="btn btn-primary">' + glyph("play", 14) + '<span>Start</span></button>' +
            '<button id="d-stop" class="btn" disabled>' + glyph("stop", 14) + '<span>Stop</span></button>' +
            '<button id="d-replay" class="btn" disabled>' + glyph("replay", 14) + '<span>Replay</span></button>' +
            this._controlsExtras() +
            '<button id="d-info" type="button" class="btn btn-info" aria-label="How this exercise works" aria-expanded="false">' +
              glyph("info", 14) + "</button>" +
          "</div>" +
          '<div id="d-report" class="deck-report">' +
            '<div class="fb-prompt is-hint" id="d-prompt">' + this._readyHint() + "</div>" +
          "</div>" +
          '<div id="d-config"></div>' +
        "</div>" +
      "</div>";

    // Re-home the staff between the two bands.  innerHTML above detached it,
    // but the node survives on `this.stage`, so the renderer's reference and
    // every listener on it stay valid.
    const slot = this.info.querySelector("#deck-stage");
    const stageWrap = this.stage.closest(".session-stage");
    if (slot && stageWrap) slot.appendChild(stageWrap);

    this._mountAnswerStaff();

    this.info.querySelector("#d-start").addEventListener("click", () => this.start());
    // On a narrow screen the idle instruction is folded behind this; on a wide
    // one there is room for the sentence itself and the button is not shown.
    const info = this.info.querySelector("#d-info");
    if (info) info.addEventListener("click", () => {
      const foot = this.info.querySelector(".deck-foot");
      if (!foot) return;
      const open = foot.classList.toggle("hint-open");
      info.setAttribute("aria-expanded", open ? "true" : "false");
    });
    this.info.querySelector("#d-stop").addEventListener("click", () => this.stopSession());
    this._wireGrab(this.info.querySelector("#d-grab"), this.info.querySelector(".deck-foot"));
    this.info.querySelector("#d-exit").addEventListener("click", () => { this.stopSession(); this._leaveFocus(); });
    const replay = this.info.querySelector("#d-replay");
    if (replay) replay.addEventListener("click", () => this._replayAnswer());
    this._wireControlsExtras();

    this._renderConfig();
    this._renderPips();
    this._renderScore();
    this._setControls(false);
  }

  _sessionTotal() {
    if (!this.mode || !this.barSteps) return 0;
    const pool = this._barPool();
    // A single-bar run (started by clicking a bar) is one round, whatever the
    // full session for this chapter would have been.
    if (this._singleRun) return 1;
    if (this.mode.key === "guess_multi") {
      // generated questions; compute lazily but cap for display
      return Math.max(1, Math.min(12, pool.length));
    }
    return pool.length;
  }

  _setControls(running) {
    const start = this.info.querySelector("#d-start");
    const stop = this.info.querySelector("#d-stop");
    const replay = this.info.querySelector("#d-replay");
    if (start) start.disabled = running;
    if (stop) stop.disabled = !running;
    if (replay) replay.disabled = running ? !this._question : this._lastAnswerBar == null;
  }

  /**
   * True when the person at the keyboard teaches.
   *
   * Read off the page rather than fetched, because it decides nothing: the
   * only thing it changes is whether the answer key is offered.  Everything
   * a teacher may actually *do* is checked on the server.
   */
  _isTeacher() {
    const role = document.body && document.body.dataset ? document.body.dataset.role : "";
    return role === "teacher" || role === "admin";
  }

  /** Inline controls-row extras (e.g. listen repeat/random toggles). */
  _controlsExtras() {
    // The answer key, for a teacher, in every chapter.  A teacher checking a
    // student's work on a guessing exercise had no way to see what the right
    // answers were except to sit the exercise themselves — nine rounds of
    // clicking to find out what nine bars are, every time somebody asks.
    const key = this._isTeacher()
      ? '<button id="cfg-answers" type="button" class="btn btn-toggle">'
        + glyph("info", 14) + "<span>Answer key</span></button>"
      : "";
    if (!this.mode || this.mode.key !== "listen") {
      return key ? '<span class="ctrl-extras">' + key + "</span>" : "";
    }
    const o = this.listenOpts;
    return '<span class="ctrl-extras">' + key +
      '<button id="cfg-repeat" type="button" class="btn btn-toggle' + (o.repeat ? " on" : "") + '">' + glyph("replay", 14) + '<span>Repeat</span></button>' +
      '<button id="cfg-random" type="button" class="btn btn-toggle' + (o.random ? " on" : "") + '">' + glyph("rounds", 14) + '<span>Random</span></button>' +
    "</span>";
  }

  /** Wire controls-row extras after the deck is in the DOM. */
  _wireControlsExtras() {
    const answers = this.info.querySelector("#cfg-answers");
    if (answers) answers.addEventListener("click", () => {
      const on = answers.classList.toggle("on");
      if (on) this._renderAnswerKey(); else this._prompt(this._readyHint(), { hint: true });
    });
    if (!this.mode || this.mode.key !== "listen") return;
    const rep = this.info.querySelector("#cfg-repeat");
    if (rep) rep.addEventListener("click", () => {
      this.listenOpts.repeat = rep.classList.toggle("on");
    });
    const rnd = this.info.querySelector("#cfg-random");
    if (rnd) rnd.addEventListener("click", () => {
      this.listenOpts.random = rnd.classList.toggle("on");
    });
  }

  _renderPips() {
    const el = this.info.querySelector("#d-pips");
    if (!el) return;
    const total = this._sessionTotal();
    const isListen = !!(this.mode && this.mode.key === "listen");
    let html = "";
    const playedCount = isListen ? (this._playedBars ? this._playedBars.size : 0) : 0;
    for (let i = 0; i < total; i++) {
      let cls;
      if (isListen) {
        // No scoring in listening mode — pips fill left-to-right as unique
        // bars are played (sequential or manual), one step per bar.
        cls = i < playedCount ? "good" : "pending";
      } else {
        const s = this.scores[i];
        cls = s == null ? "pending" : s >= 70 ? "good" : s >= 40 ? "ok" : "weak";
      }
      html += '<span class="pip ' + cls + '" title="Round ' + (i + 1) + '"></span>';
    }
    el.innerHTML = html;
  }

  _renderProgress() {
    const total = this._sessionTotal();
    const round = Math.min(this.round, total);
    const fill = this.info.querySelector("#d-fill");
    if (fill) fill.style.width = total ? (round / total * 100) + "%" : "0%";
    const re = this.info.querySelector("#d-round");
    if (re) re.textContent = round;
    const te = this.info.querySelector("#d-total");
    if (te) te.textContent = total;
    // streak
    let streak = 0;
    for (let i = this.scores.length - 1; i >= 0; i--) { if (this.scores[i] >= 70) streak++; else break; }
    const se = this.info.querySelector("#d-streak");
    if (se) se.textContent = streak >= 2 ? streak + " streak" : "";
    this._renderPips();
  }

  _renderScore() {
    const arc = this.info.querySelector("#d-gauge-arc");
    const avgEl = this.info.querySelector("#d-avg");
    const avg = this.scores.length ? Math.round(this.scores.reduce((a, b) => a + b, 0) / this.scores.length) : null;
    if (arc) {
      const circ = 2 * Math.PI * 52;
      arc.style.strokeDasharray = circ;
      arc.style.strokeDashoffset = circ * (1 - (avg || 0) / 100);
      arc.style.stroke = avg == null ? "var(--muted-2)" : avg >= 85 ? "var(--accent-2)" : avg >= 60 ? "var(--accent)" : avg >= 35 ? "var(--warn)" : "var(--bad)";
    }
    if (avgEl) {
      if (avg == null) { avgEl.textContent = "–"; avgEl.classList.add("empty"); }
      else { avgEl.textContent = avg; avgEl.classList.remove("empty"); }
    }
  }

  /** The idle prompt: both ways into an exercise (Start, or a single bar). */
  _readyHint() {
    const mic = this.mode && this.mode.needsMic;
    return "Press <b>Start</b> for the whole set, or <b>click a bar</b> to practise just that one" +
      (mic ? " (the mic is enabled for you)." : ".") +
      (mic && isSignedIn() ? " Too high or too low? <b>Click a note</b> to sing it an octave away." : "");
  }

  /** Write the round prompt.  `_feedback` replaces the whole report block, so
   *  the prompt element is routinely gone by the time the next round wants it
   *  — recreate it rather than silently writing nowhere (which is what left
   *  later rounds, and the timed modes' countdown readout, blank). */
  /** Say what to do now.  `hint` marks the idle instruction, which a phone
   *  folds behind the info button; a round's own prompt is always shown. */
  _prompt(html, { hint = false } = {}) {
    let el = this.info.querySelector("#d-prompt");
    if (!el) {
      const rep = this.info.querySelector("#d-report");
      if (!rep) return;
      rep.innerHTML = '<div class="fb-prompt" id="d-prompt"></div>';
      el = rep.querySelector("#d-prompt");
    }
    if (!el) return;
    el.classList.toggle("is-hint", hint);
    el.innerHTML = html;
  }

  _report(html) {
    const el = this.info.querySelector("#d-report");
    if (el) el.innerHTML = html;
  }

  _setLegend(text) { this.legend.textContent = text; }

  /**
   * What the exercise's bars actually are — the teacher's answer key.
   *
   * Every bar, its degree and the note it sounds, read straight off the same
   * `barSteps` the rounds are built from, so it cannot drift from what a
   * student is being asked.  Shown in the report panel rather than on the
   * stave: the stave is the student's answer sheet, and writing the answers
   * onto it would leave them there for the next person who sits down.
   */
  _renderAnswerKey() {
    const rows = (this.barSteps || []).map((bar, index) => {
      const pitches = barPitches(bar);
      const degrees = barDegrees(bar);
      const notes = pitches.map((midi) => midiToName(midi)).join(" ");
      return '<tr><td>' + (index + 1) + "</td><td>"
        + (degrees.filter((d) => d !== "" && d != null).join(" ") || "—")
        + "</td><td>" + (notes || "—") + "</td></tr>";
    }).join("");
    this._report(
      '<div class="answer-key">'
      + "<h4>Answer key</h4>"
      + '<table><thead><tr><th>Bar</th><th>Degree</th><th>Notes</th></tr></thead>'
      + "<tbody>" + rows + "</tbody></table>"
      + "<p>Only teachers see this. Press the button again to put it away.</p>"
      + "</div>",
    );
  }

  /** Mode-10 generation config.  (Listen options live in the controls row.) */
  _renderConfig() {
    const cfg = this.info.querySelector("#d-config");
    if (!cfg) return;
    if (!this.mode || this.mode.key === "guess_multi") {
      this._renderMultiConfig(cfg);
      return;
    }
    cfg.innerHTML = "";
  }

  _renderListenConfig(cfg) {
    cfg.innerHTML = "";
  }

  _renderMultiConfig(cfg) {
    if (!this.mode || this.mode.key !== "guess_multi") { cfg.innerHTML = ""; return; }
    const o = this.multiOpts;
    cfg.innerHTML =
      '<div class="cfg">' +
        '<div class="cfg-title">Generation</div>' +
        '<label>Style<select id="cfg-gen">' +
          '<option value="intervals">Intervals</option><option value="chords">Chords</option>' +
          '<option value="random_no_repeat">Random (no repeat)</option><option value="random_with_repeat">Random (with repeat)</option>' +
        "</select></label>" +
        '<label class="cfg-gen cfg-int">Interval<select id="cfg-interval">' +
          '<option value="seconds">Seconds</option><option value="thirds">Thirds</option><option value="fourths">Fourths</option>' +
          '<option value="fifths">Fifths</option><option value="sixths">Sixths</option><option value="sevenths">Sevenths</option><option value="octaves">Octaves</option>' +
        "</select></label>" +
        '<label class="cfg-gen cfg-chord">Chord<select id="cfg-chord"><option value="5/3">5/3</option><option value="6/3">6/3</option><option value="6/4">6/4</option></select></label>' +
        '<label class="cfg-gen cfg-chord">Seventh<select id="cfg-seventh"><option value="7">7</option><option value="6/5">6/5</option><option value="2">2</option><option value="4/3">4/3</option></select></label>' +
        '<label>Notes<input id="cfg-count" type="number" min="2" max="12" value="' + o.noteCount + '" /></label>' +
      "</div>";
    const setSel = (id, key) => {
      const el = cfg.querySelector(id);
      if (el) { el.value = o[key]; el.addEventListener("change", () => { o[key] = el.value; this._toggleGen(); }); }
    };
    setSel("#cfg-gen", "generation"); setSel("#cfg-interval", "interval");
    setSel("#cfg-chord", "chord"); setSel("#cfg-seventh", "seventh");
    const cnt = cfg.querySelector("#cfg-count");
    if (cnt) cnt.addEventListener("change", () => { o.noteCount = Math.max(2, Math.min(12, parseInt(cnt.value, 10) || 3)); });
    this._toggleGen();
  }

  _toggleGen() {
    const cfg = this.info.querySelector("#d-config");
    if (!cfg) return;
    const gen = this.multiOpts.generation;
    cfg.querySelectorAll(".cfg-gen").forEach((el) => el.style.display = "none");
    if (gen === "intervals") cfg.querySelectorAll(".cfg-int").forEach((el) => el.style.display = "");
    if (gen === "chords") cfg.querySelectorAll(".cfg-chord").forEach((el) => el.style.display = "");
  }

  // ---- notation helpers ----------------------------------------------------

  _renderScoreVisual() {
    const source = this._source();
    if (!source) return;
    const writing = this._isNoteWriting();
    // A multi-note guess is answered by pointing at a note and saying how it
    // is altered, so its options are drawn plain: an accidental printed on
    // the stave would be half the answer given away.
    const plain = writing || (this.mode && this.mode.key === "guess_multi");
    const drawOpts = {
      keySignature: !plain || this._inKey(),
      accidentals: !plain,
    };
    if (this._usesKeyModel() && this.keyModel) {
      this.renderer = this.renderKeyModelNotation(this.keyModel, (idx) => this._onBarClick(idx), drawOpts);
    } else {
      this.renderer = this.renderNotation(source, (idx) => this._onBarClick(idx), drawOpts);
    }
    // A fresh run starts from a clean stave — accuracy colours accumulate
    // across the rounds of one session, not across sessions.
    if (this.renderer && this.renderer.clearNoteAccuracy) this.renderer.clearNoteAccuracy();
    // The renderer redraws itself when its panel changes width (rotation, a
    // resize, the first paint before layout has settled).  That rebuilds the
    // SVG, so the hidden-notes state has to be put back afterwards.
    if (this.renderer) {
      this.renderer.onRelayout = () => {
        if (this._notesHidden) this._hideNotes(); else this._showNotes();
        this._markOctaves();
      };
      this.renderer.onNoteClick = (entry, event) => this._onNoteClick(entry, event);
      this.renderer.onBarHover = (idx, rect) => this._onBarHover(idx, rect);
      this.renderer.onPitchClick = (midi) => this._onPitchClick(midi);
    }
    this._lastAnswerBar = null;
    // A fresh stave: re-attach the focus handler and put back whatever the
    // student had chosen, which survives a redraw because it is about the
    // exercise rather than about this drawing of it.
    if (this.renderer) {
      this.renderer.onBarContext = (idx) => this._toggleFocusBar(idx);
      if (this.renderer.markFocus) this.renderer.markFocus(this.focusBars || []);
    }
    this._markOctaves();
  }

  // ---- a student's own octave for a note -------------------------------------

  /** Which system a note row belongs to: key models and relative lessons are
   *  relative, everything else absolute. */
  _lessonSystem() {
    return this._rawLesson && this._rawLesson.key_model != null ? "relative" : "absolute";
  }

  /** The copies of the exercise this student sings — every note they moved,
   *  moved.  Drawn, played and judged from these. */
  _applyOctaves() {
    const map = this._octaves || new Map();
    const shift = (item, system) => {
      if (!item || !map.size) return item;
      return Object.assign({}, item, {
        bars: (item.bars || []).map((bar) => Object.assign({}, bar, {
          events: (bar.events || []).map((event) => {
            const by = event.id != null ? map.get(system + ":" + event.id) : 0;
            if (!by || event.is_rest) return event;
            const name = shiftNoteOctave(event.note_name, by);
            return name ? Object.assign({}, event, { note_name: name, octave_shift: by }) : event;
          }),
        })),
      });
    };
    this.lesson = shift(this._rawLesson, this._lessonSystem());
    this.keyModel = shift(this._rawKeyModel, "relative");
  }

  /** The note row behind a drawn note, and the system it lives in. */
  _eventFor(entry) {
    const r = this.renderer;
    const bar = r && r.bars && r.bars.find((b) => b.barIndex === entry.barIndex);
    const source = this._source();
    if (!bar || !source || !source.bars[entry.barIndex]) return null;
    const event = source.bars[entry.barIndex].events[entry.globalIndex - bar.noteStart];
    if (!event) return null;
    const system = this._usesKeyModel() && this.keyModel ? "relative" : this._lessonSystem();
    return { event, system };
  }

  /** Colour the moved notes, so a student can see which ones they moved. */
  _markOctaves() {
    const r = this.renderer;
    if (!r || !r.notes) return;
    r.notes.forEach((entry) => {
      if (!entry.el) return;
      const found = this._eventFor(entry);
      const by = found && found.event.octave_shift;
      entry.el.classList.toggle("vf-octave-shifted", !!by);
      let title = entry.el.querySelector(":scope > title");
      if (by) {
        if (!title) {
          title = document.createElementNS("http://www.w3.org/2000/svg", "title");
          entry.el.prepend(title);
        }
        title.textContent = "Sung " + Math.abs(by) + " octave" + (Math.abs(by) > 1 ? "s " : " ")
          + (by > 0 ? "higher" : "lower") + " than written";
      } else if (title) {
        title.remove();
      }
    });
  }

  /**
   * A click on a notehead, in a singing chapter between runs: offer to move
   * the note an octave for this student.  Anywhere else — a guessing round,
   * a run in progress — the click is left to the bar.
   */
  _onNoteClick(entry, event) {
    if (!this.mode || !this.mode.needsMic || this.running || !isSignedIn()) return false;
    const found = this._eventFor(entry);
    if (!found || found.event.is_rest || found.event.id == null) return false;
    this._openOctavePopover(found, entry, event);
    return true;
  }

  _closeOctavePopover() {
    if (this._octavePopover) this._octavePopover.remove();
    this._octavePopover = null;
    if (this._octaveDismiss) document.removeEventListener("mousedown", this._octaveDismiss, true);
    this._octaveDismiss = null;
  }

  _openOctavePopover(found, entry, clickEvent) {
    this._closeOctavePopover();
    const current = found.event.octave_shift || 0;
    const original = current
      ? shiftNoteOctave(found.event.note_name, -current)
      : found.event.note_name;
    const pop = document.createElement("div");
    pop.className = "octave-pop";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Sing this note an octave away");
    const state = current === 0 ? "Sung as written"
      : "Sung " + Math.abs(current) + " octave" + (Math.abs(current) > 1 ? "s " : " ")
        + (current > 0 ? "higher" : "lower");
    pop.innerHTML = '<div class="octave-pop-state"></div><div class="octave-pop-row"></div>';
    pop.querySelector(".octave-pop-state").textContent = state;
    const row = pop.querySelector(".octave-pop-row");
    const add = (label, next, enabled) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn octave-pop-btn";
      button.textContent = label;
      button.disabled = !enabled;
      button.addEventListener("click", () => this._setOctave(found, next));
      row.appendChild(button);
    };
    add("Octave up", current + 1, current < 2 && !!shiftNoteOctave(original, current + 1));
    add("Octave down", current - 1, current > -2 && !!shiftNoteOctave(original, current - 1));
    if (current) add("As written", 0, true);
    document.body.appendChild(pop);
    const head = entry.el.getBoundingClientRect();
    const x = Math.min(window.innerWidth - pop.offsetWidth - 8, Math.max(8, head.left + head.width / 2 - pop.offsetWidth / 2));
    pop.style.left = x + window.scrollX + "px";
    pop.style.top = head.bottom + window.scrollY + 8 + "px";
    this._octavePopover = pop;
    this._octaveDismiss = (e) => { if (!pop.contains(e.target)) this._closeOctavePopover(); };
    document.addEventListener("mousedown", this._octaveDismiss, true);
    if (clickEvent) clickEvent.stopPropagation();
  }

  async _setOctave(found, shift) {
    this._closeOctavePopover();
    const ok = await saveNoteOctave(found.system, found.event.id, shift);
    if (!ok) { this.setStatus("Could not save that — the note is sung as before."); return; }
    const key = found.system + ":" + found.event.id;
    if (shift) this._octaves.set(key, shift); else this._octaves.delete(key);
    this._applyOctaves();
    this.barSteps = buildBarSteps(this._source());
    this._degreeBarCache = null;
    this._renderScoreVisual();
    this.setStatus(shift ? "Moved for you only — your teacher's exercise is unchanged." : "Back to the written note.");
  }

  /**
   * The bars a student has chosen to work on, and only those.
   *
   * Right-clicking a bar adds it to the set, right-clicking it again takes it
   * out, and while the set is not empty every session — every playback, every
   * question — is built from those bars alone.  It is how somebody practises
   * the two bars they keep getting wrong without sitting through the six they
   * do not, and it costs one gesture and no dialog.
   */
  _toggleFocusBar(barIndex) {
    if (!this.focusBars) this.focusBars = [];
    const at = this.focusBars.indexOf(barIndex);
    if (at >= 0) this.focusBars.splice(at, 1);
    else this.focusBars.push(barIndex);
    this.focusBars.sort((a, b) => a - b);
    if (this.renderer && this.renderer.markFocus) this.renderer.markFocus(this.focusBars);
    this._renderFocusNote();
    // The round count is about the set being practised, so it changes with it.
    this._renderProgress();
  }

  clearFocusBars() {
    this.focusBars = [];
    if (this.renderer && this.renderer.markFocus) this.renderer.markFocus([]);
    this._renderFocusNote();
    this._renderProgress();
  }

  /** The bars a session draws on: the chosen ones, or all of them. */
  _barPool() {
    const all = (this.barSteps || []).map((bar, i) => i);
    const chosen = (this.focusBars || []).filter((i) => this.barSteps[i]);
    return chosen.length ? chosen : all;
  }

  /** Say which bars are being practised, with a way out of it. */
  _renderFocusNote() {
    const foot = this.info.querySelector(".deck-foot");
    if (!foot) return;
    const existing = foot.querySelector(".focus-note");
    if (existing) existing.remove();
    const chosen = this.focusBars || [];
    if (!chosen.length) return;
    const note = document.createElement("div");
    note.className = "focus-note";
    note.innerHTML = "Practising bar" + (chosen.length === 1 ? " " : "s ")
      + chosen.map((i) => i + 1).join(", ")
      + ' <button type="button" class="focus-clear">all bars</button>';
    note.querySelector(".focus-clear").addEventListener("click", () => this.clearFocusBars());
    foot.insertBefore(note, foot.querySelector("#d-config"));
  }

  _showNotes() {
    this._notesHidden = false;
    if (this.stage) this.stage.classList.remove("hidden-notes");
  }

  _hideNotes() {
    this._notesHidden = true;
    if (this.stage) this.stage.classList.add("hidden-notes");
  }

  // ---- session -------------------------------------------------------------

  async start() {
    if (!this.mode) { this.setStatus("No mode."); return; }
    if (!this.barSteps || !this.barSteps.length) { this.setStatus("No bars to practice."); return; }
    this.stop();

    // Ask for the mic here, while we are still inside the Start click.
    // Requesting it later — lazily, from inside the first singing round — is
    // outside any user gesture, which browsers refuse: the round then got no
    // frames, scored zero and advanced, so a singing chapter played through
    // like a listening one without ever recording the student.
    if (this.mode.needsMic) {
      this.setStatus("Enabling microphone…");
      try { await this._ensureMic(); }
      catch (e) {
        this.setStatus("Microphone unavailable.");
        this._feedback({ score: 0, verdict: "—", head: "Mic unavailable", detail: e.message });
        return;
      }
    }

    this._enterFocus();
    this.running = true;
    this._singleRun = false;
    this.round = 0;
    this.scores = [];
    this._playedBars = new Set();
    this._renderScoreVisual();
    // Noteheads are always visible across every mode — the hidden-notes
    // toggle previously caused a first-playback flash in guessing modes.
    this._showNotes();
    this._setControls(true);
    this._renderProgress();
    this._renderScore();
    this._beginSession();
  }

  /**
   * Run a single bar as a one-off exercise.
   *
   * This is what clicking a bar does when no session is running: instead of
   * working through every bar the way Start does, the clicked bar becomes the
   * whole (one-round) exercise, in whatever mode the chapter is.  The click is
   * a user gesture, which is exactly what `getUserMedia` wants, so for the
   * singing chapters the mic is requested right here rather than a beat later
   * inside the round.
   */
  async startSingle(barIndex) {
    if (!this.mode) { this.setStatus("No mode."); return; }
    if (!this.barSteps || !this.barSteps[barIndex]) return;
    this.stop();

    // Ask for the mic while we are still inside the click handler.
    if (this.mode.needsMic) {
      this._setLegend("Enabling microphone…");
      this.setStatus("Enabling microphone…");
      try { await this._ensureMic(); }
      catch (e) {
        this._setLegend("Microphone unavailable.");
        this.setStatus("Microphone unavailable.");
        this._feedback({ score: 0, verdict: "—", head: "Mic unavailable", detail: e.message });
        return;
      }
    }

    this.running = true;
    this._singleRun = true;
    this.round = 0;
    this.scores = [];
    this._playedBars = new Set();
    this._renderScoreVisual();
    this._showNotes();
    this._setControls(true);
    this.order = this.mode.key === "guess_multi"
      ? [this._buildMultiQuestion(barIndex)].filter((q) => q && q.length)
      : [barIndex];
    if (!this.order.length) { this.running = false; this._setControls(false); return; }
    this._renderProgress();
    this._renderScore();
    this.setStatus("Bar " + (barIndex + 1));
    this._nextRound();
  }

  stopSession() {
    this.stop();
    if (this.renderer) { this.renderer.clearHighlight(); this.renderer.clearBarHighlight(); }
    this._showNotes();
    this._setControls(false);
    this._prompt("Session stopped. " + this._readyHint());
    this._setLegend("Stopped.");
    this.setStatus("Stopped.");
  }

  _beginSession() {
    // Every mode draws its rounds from the same pool, so a student who has
    // chosen two bars practises those two whatever chapter they are in.
    const pool = this._barPool();
    if (this.mode.key === "listen") {
      this.order = this.listenOpts.random ? shuffle(pool) : pool;
    } else if (this.mode.key === "guess_multi") {
      this.order = this._generateMultiQuestions();
    } else if (this.mode.key === "sing_repeat") {
      this.order = pool;
    } else {
      this.order = shuffle(pool);
    }
    this._renderProgress();
    this._nextRound();
  }

  _nextRound() {
    if (!this.running) return;
    if (this.round >= this.order.length) { this._finishSession(); return; }
    this._renderProgress();
    this._runRound();
  }

  _finishSession() {
    // `_singleRun` deliberately stays set: the deck should keep reading 1/1
    // for the bar just practised rather than snapping back to the full
    // session's round count.  start()/startSingle()/stop() clear it.
    const single = this._singleRun;
    this.running = false;
    this._stopMic();
    this.round = this.order.length;
    this._renderProgress();
    this._renderScore();
    this._showNotes();
    this._setControls(false);

    // A single-bar run is a practice attempt, not a completed chapter: keep
    // the round's own feedback card on screen, don't show the chapter summary,
    // and don't record it against the chapter's progress.
    if (single) {
      const s = this.scores.length ? this.scores[this.scores.length - 1] : null;
      this._setLegend(s == null ? "Bar done." : "Bar score: " + s + " — click another bar, or press Start for the full set.");
      this.setStatus(s == null ? "Ready" : "Bar score: " + s);
      return;
    }

    // Listening (chapter 1) has no scoring — show a simple completion card.
    if (this.mode && this.mode.key === "listen") {
      this._setLegend("Listening complete.");
      this.setStatus("Complete");
      this._renderListenSummary();
      this.onSessionComplete(this.chapter, 0);
      return;
    }

    const avg = this.scores.length ? Math.round(this.scores.reduce((a, b) => a + b, 0) / this.scores.length) : 0;
    const passed = avg >= 70;
    const verdict = avg >= 95 ? "Flawless!" : avg >= 85 ? "Excellent" : avg >= 70 ? "Well done!" : avg >= 50 ? "Good effort" : "Keep practising";
    this._setLegend("Chapter complete — " + avg + "/100");
    this.setStatus("Complete: " + avg);
    this._renderSummary(avg, passed, verdict);
    this.onSessionComplete(this.chapter, avg);
  }

  _renderListenSummary() {
    this._report(
      '<div class="summary pass">' +
        '<div class="sum-verdict">Listening complete</div>' +
        '<div class="sum-sub">You heard all ' + this.order.length + ' bars.</div>' +
        '<div class="sum-actions">' +
          '<button class="btn btn-primary" id="sum-again">' + glyph("play", 14) + '<span>Listen again</span></button>' +
          '<button class="btn" id="sum-next">' + glyph("next", 14) + '<span>Next chapter</span></button>' +
        '</div>' +
      '</div>'
    );
    const again = this.info.querySelector("#sum-again");
    if (again) again.addEventListener("click", () => this.start());
    const next = this.info.querySelector("#sum-next");
    if (next) next.addEventListener("click", () => this._goNext());
  }

  _renderSummary(avg, passed, verdict) {
    const pips = this.scores.map((s, i) => {
      const cls = s >= 70 ? "good" : s >= 40 ? "ok" : "weak";
      return '<span class="pip ' + cls + '" title="Round ' + (i + 1) + ": " + s + '"></span>';
    }).join("");
    const ringColor = avg >= 85 ? "var(--accent-2)" : avg >= 60 ? "var(--accent)" : avg >= 35 ? "var(--warn)" : "var(--bad)";
    this._report(
      '<div class="summary ' + (passed ? "pass" : "try") + '">' +
        '<div class="sum-ring">' +
          '<svg viewBox="0 0 120 120">' +
            '<circle class="g-bg" cx="60" cy="60" r="52"></circle>' +
            '<circle cx="60" cy="60" r="52" fill="none" stroke-width="8" stroke-linecap="round" style="stroke:' + ringColor + ";stroke-dasharray:" + (2 * Math.PI * 52) + ";stroke-dashoffset:" + (2 * Math.PI * 52 * (1 - avg / 100)) + '"></circle>' +
          '</svg>' +
          '<div class="sum-score" style="color:' + ringColor + '">' + avg + '</div>' +
        '</div>' +
        '<div class="sum-verdict" data-i18n-ctx="verdict">' + verdict + '</div>' +
        '<div class="sum-sub">' + (passed ? "Completed" : "Score 70+ to complete") + '</div>' +
        '<div class="sum-pips">' + pips + '</div>' +
        '<div class="sum-actions">' +
          '<button class="btn btn-primary" id="sum-again">' + glyph("play", 14) + '<span>Try again</span></button>' +
          '<button class="btn" id="sum-next">' + glyph("next", 14) + '<span>Next chapter</span></button>' +
        '</div>' +
      '</div>'
    );
    const again = this.info.querySelector("#sum-again");
    if (again) again.addEventListener("click", () => this.start());
    const next = this.info.querySelector("#sum-next");
    if (next) next.addEventListener("click", () => this._goNext());
  }

  _goNext() {
    // ask the app to open the next chapter via a custom event
    this.info.dispatchEvent(new CustomEvent("rea:next-chapter", { bubbles: true, detail: { from: this.chapter.id } }));
  }

  // ---- round dispatch ------------------------------------------------------

  _runRound() {
    const key = this.mode.key;
    if (key === "listen") return this._roundListen();
    if (key === "sing_repeat") return this._roundSingRepeat();
    if (key === "sing_proposed") return this._roundSingProposed();
    if (key === "guess") return this._roundGuess(false);
    if (key === "guess_timed") return this._roundGuess(true);
    if (key === "guess_notes") return this._roundGuessNotes(false);
    if (key === "guess_notes_t") return this._roundGuessNotes(true);
    if (key === "sing_notes") return this._roundSingNotes(false);
    if (key === "sing_notes_t") return this._roundSingNotes(true);
    if (key === "guess_multi") return this._roundGuessMulti();
  }

  // ---- countdown (timed modes) -------------------------------------------
  // Drives both a textual "Ns" readout and a realtime decreasing progress bar
  // below the sheet music (#countdown-bar), so the user sees the time left
  // per question degrading smoothly.

  _startCountdown(onTimeout) {
    this._clearTimers();
    const bar = document.getElementById("countdown-bar");
    const fill = document.getElementById("cd-bar-fill");
    if (bar) bar.hidden = false;
    if (fill) { fill.style.width = "100%"; }
    const totalMs = TIMED_DEFAULT * 1000;
    const start = performance.now();
    this._renderCountdown(TIMED_DEFAULT);
    const tick = () => {
      if (!this._countdownTimer) return; // stopped
      const elapsed = performance.now() - start;
      const remainMs = Math.max(0, totalMs - elapsed);
      const remainSec = Math.ceil(remainMs / 1000);
      this._renderCountdown(remainSec);
      if (fill) fill.style.width = (remainMs / totalMs * 100) + "%";
      if (bar) bar.classList.toggle("urgent", remainSec <= 3);
      if (remainMs <= 0) {
        this._countdownTimer = null;
        if (bar) bar.hidden = true;
        onTimeout();
        return;
      }
      this._countdownTimer = requestAnimationFrame(tick);
    };
    this._countdownTimer = requestAnimationFrame(tick);
  }

  _renderCountdown(sec) {
    const el = this.info.querySelector("#d-countdown");
    if (el) { el.textContent = sec + "s"; el.classList.toggle("urgent", sec <= 3); }
  }

  _stopCountdown() {
    if (this._countdownTimer) {
      cancelAnimationFrame(this._countdownTimer);
      this._countdownTimer = null;
    }
    const el = this.info.querySelector("#d-countdown");
    if (el) el.textContent = "";
    const bar = document.getElementById("countdown-bar");
    if (bar) bar.hidden = true;
  }

  // ---- 1. Listening --------------------------------------------------------
  //
  // Start plays every bar once, in sequence (no per-bar repeat).  When the
  // "Repeat" option is on the whole sequence restarts after the last bar;
  // otherwise the session ends.  "Random order" shuffles the bars (applied
  // at session start).  Clicking a bar plays just that bar and, once it
  // finishes, resumes the sequence from the following bar.

  _roundListen() {
    if (!this.running) return;
    if (!this.mode || this.mode.key !== "listen") return;
    if (this.round >= this.order.length) {
      if (this.listenOpts.repeat) {
        this.round = 0;
        if (this.listenOpts.random) this.order = shuffle(this.order);
      } else { this._finishSession(); return; }
    }
    const barIndex = this.order[this.round];
    if (typeof barIndex !== "number" || !this.barSteps[barIndex]) return;
    if (!this._playedBars) this._playedBars = new Set();
    this._playedBars.add(barIndex);
    this._renderProgress();
    this._setLegend("Listening · bar " + (barIndex + 1) + "/" + this.barSteps.length +
      (this.listenOpts.repeat ? " (repeat)" : ""));
    this._prompt("Listening <b>" + (this.round + 1) + "/" + this.order.length + "</b>");
    this._playBar(barIndex, () => {
      if (!this.running) return;
      if (!this.mode || this.mode.key !== "listen") return;
      this.round += 1;
      this._renderProgress();
      this._loopTimer = setTimeout(() => this._roundListen(), 350);
    });
  }

  _playBar(barIndex, onDone) {
    if (barIndex == null || !this.barSteps[barIndex]) { if (onDone) onDone(); return; }
    if (!this.renderer) this._renderScoreVisual();
    // Cancel any pending sequence-advance so a manual bar click doesn't
    // collide with the running listen sequence.
    if (this._loopTimer) { clearTimeout(this._loopTimer); this._loopTimer = null; }
    this._roundToken++;
    this.player.stop();
    const token = this._roundToken;
    const { steps } = barsToFlat(this.barSteps, [barIndex], this.renderer);
    if (!steps.length) { if (onDone) onDone(); return; }
    this.renderer.highlightBar(barIndex);
    const ok = this.player.play(steps, {
      onStep: (i) => {
        if (i < 0) { if (token === this._roundToken && onDone) onDone(); return; }
        if (token !== this._roundToken) return;
        const s = steps[i];
        if (s) { this.renderer.highlightBar(s.barIndex); this.renderer.highlightNote(s.scoreGlobalIndex); }
      },
    });
    if (!ok) { this.setStatus("Audio unavailable."); if (onDone && token === this._roundToken) onDone(); }
  }

  // ---- 2. Singing with repetition -----------------------------------------

  async _roundSingRepeat() {
    const barIndex = this.order[this.round];
    this._setLegend("Sing bar " + (barIndex + 1) + " back after you hear it…");
    this._prompt("Listen, then sing it back. <b>" + (this.round + 1) + "/" + this.order.length + "</b>");
    this._playBar(barIndex, async () => {
      if (!this.running) return;
      await this._recordAndScoreBar(barIndex);
    });
  }

  // ---- 5. Singing proposed -------------------------------------------------

  async _roundSingProposed() {
    const barIndex = this.order[this.round];
    this.renderer.highlightBar(barIndex);
    this._setLegend("Sing the highlighted bar (bar " + (barIndex + 1) + ").");
    this._prompt("Sing the highlighted bar. <b>" + (this.round + 1) + "/" + this.order.length + "</b>");
    await this._recordAndScoreBar(barIndex);
  }

  // ---- 8/9. Singing proposed notes -----------------------------------------

  async _roundSingNotes(timed) {
    const barIndex = this.order[this.round];
    const pitches = barPitches(this.barSteps[barIndex]);
    const degrees = barDegrees(this.barSteps[barIndex]);
    if (!pitches.length) { this._advance(); return; }
    const noteIdx = randInt(pitches.length);
    const targetMidi = pitches[noteIdx];
    const targetDegree = degrees[noteIdx];

    this.renderer.clearBarHighlight();
    const range = this.renderer.getBarNoteRange(barIndex);
    if (range) { this.renderer.highlightBar(barIndex); this.renderer.highlightNote(range.start + noteIdx); }
    this._setLegend("Sing the highlighted note (" + midiToName(targetMidi) + ", degree " + targetDegree + ")." + (timed ? " Timed!" : ""));
    this._prompt("Sing the highlighted note. <b>" + (this.round + 1) + "/" + this.order.length + "</b>" +
      (timed ? ' <span class="cd" id="d-countdown">' + TIMED_DEFAULT + "s</span>" : ""));

    // Play the target note as a short preview so the user hears what to sing;
    // recording (and, for the timed variant, the countdown) only starts once
    // the preview has finished.
    const preview = [{ midi: targetMidi, isRest: false, startMs: 0, durationMs: 700, volume: 85, barIndex: -1, scoreGlobalIndex: -1 }];
    this._roundToken++;          // invalidate any stale onStep(-1) from the previous round
    this.player.stop();
    const token = this._roundToken;
    const ok = this.player.play(preview, {
      onStep: (i) => {
        if (i < 0 && token === this._roundToken && this.running) this._beginSingNotesRecord(barIndex, targetMidi, targetDegree, noteIdx, timed);
      },
    });
    if (!ok) { this.setStatus("Audio unavailable."); if (token === this._roundToken) this._beginSingNotesRecord(barIndex, targetMidi, targetDegree, noteIdx, timed); }
  }

  async _beginSingNotesRecord(barIndex, targetMidi, targetDegree, noteIdx, timed) {
    if (!this.running) return;
    const recMs = timed ? Math.min(TIMED_DEFAULT * 1000, 4000) : 4000;
    let done = false;
    const finish = (timedOut, sung) => {
      if (done) return; done = true;
      this._stopCountdown();
      this._stopRecording();
      this._finishSingNotes(barIndex, targetMidi, targetDegree, noteIdx, timedOut, sung);
    };
    // Live capture of the single target note.  Whatever pitch the singer
    // settles on is taken as the attempt — right or wrong — and the round ends
    // there instead of running the recorder out to its full length.
    const capture = this._makeSingleNoteCapture(barIndex, noteIdx, targetMidi, (note) => finish(false, note));
    // Countdown starts now — after the preview playback has ended.
    if (timed) this._startCountdown(() => { if (this.running) finish(true, null); });
    await this._recordNotes(recMs + SING_TAIL_MS, () => finish(false, capture.best()), capture.onPitch);
  }

  /**
   * Single-note variant of `_makeLiveCapture`: watch one note, and hand back
   * the pitch the singer *settles on* — right or wrong.
   *
   * It runs the same segmenter the bar capture does, and for the same reason.
   * The old version committed the first pitch held steadily for 240 ms, which
   * is not a decision: a singer working out an interval slides towards it and
   * pauses on the way, and a quarter of a second on the way past a note is
   * exactly what those pauses look like.  The round ended on the pause, scored
   * it, and moved on before they had sung the note they were reaching for.
   *
   * Settling is the same test as everywhere else: held long enough, and
   * steadily enough, to be an answer.  A search does not end the round — the
   * singer can hunt, and the round waits — but it is remembered, so an attempt
   * cut short by the countdown is scored where they actually were rather than
   * read as silence.
   */
  _makeSingleNoteCapture(barIndex, noteIdx, targetMidi, onNote) {
    const r = this.renderer;
    const pitched = (r && r.getPitchedNotesInBar) ? r.getPitchedNotesInBar(barIndex) : [];
    const slot = pitched[noteIdx] || pitched[0] || null;
    if (r && slot) {
      r.setSungTarget(slot.globalIndex, targetMidi);
      r.showSungNote(slot.globalIndex, targetMidi, targetMidi);
    }
    const seg = makeNoteSegmenter({
      // There is no phrase here to take a tempo from, so the segmenter is told
      // what one note is worth and left to it.
      paceMs: SINGLE_NOTE_PACE_MS,
      vibratoCents: getVoiceVibratoCents(),
      onsetFloor: getVoiceOnsetFloor(),
    });
    let bestNote = null, done = false;
    let smoothMidi = targetMidi, lastT = null, lastDraw = 0;

    /** Keep the strongest attempt so far: a settled note beats a search, and
     *  between two of a kind the one held longer was the more meant. */
    const keep = (midi, durMs, settled) => {
      if (midi == null) return;
      if (!bestNote || (settled && !bestNote.settled) ||
          (settled === bestNote.settled && durMs > bestNote.durMs)) {
        bestNote = { midi, durMs, settled };
      }
    };

    return {
      best: () => bestNote,
      onPitch: (info) => {
        if (!this.running || done) return;
        const now = (info && info.t != null) ? info.t : performance.now();
        const dt = lastT == null ? 0 : now - lastT;
        lastT = now;
        const usableDt = (dt > 0 && dt < 500) ? dt : 0;
        const midi = (info && info.midi != null) ? info.midi
                   : (info && info.midiRound != null) ? info.midiRound : null;

        if (midi != null) {
          if (usableDt) smoothMidi = smoothMidi + (midi - smoothMidi) * Math.min(1, usableDt / 90);
          else smoothMidi = midi;
          if (r && slot && now - lastDraw > 60) {
            r.showSungNote(slot.globalIndex, smoothMidi, targetMidi);
            lastDraw = now;
          }
        }

        const note = seg.feed({
          midi,
          onsetStrength: (info && info.onsetStrength) || 0,
          onsetAttack: (info && info.onsetAttack) || 0,
          t: now,
          dt: usableDt,
        });

        // A note that finished without ever settling is a search: worth
        // remembering in case it is all the singer manages, but not an answer.
        if (note.ended && note.ended.confident) {
          keep(note.ended.midi, note.ended.durMs, !!note.ended.settled);
          if (note.ended.settled) {
            done = true;
            if (onNote) onNote(bestNote);
            return;
          }
        }

        // Settled while still being sung: that is the answer, and there is no
        // reason to make them hold it any longer.
        if (note.settled && note.pitch != null) {
          keep(note.pitch, note.heldMs, true);
          done = true;
          if (onNote) onNote(bestNote);
          return;
        }
        if (note.rough != null) keep(note.rough, note.heldMs, false);
      },
    };
  }


  _finishSingNotes(barIndex, targetMidi, targetDegree, noteIdx, timedOut, sung) {
    if (!this.running) return;
    const sungMidi = sung == null ? null : (typeof sung === "number" ? sung : sung.midi);
    const cents = sungMidi != null ? (sungMidi - targetMidi) * 100 : null;
    const score = sungMidi != null ? noteScoreFor(sungMidi, targetMidi) : 0;
    this.scores.push(score);
    this._renderScore(); this._renderProgress();
    this._feedback({
      score, verdict: scoreLabel(score),
      head: (timedOut ? "Time up! " : "") + "Target " + midiToName(targetMidi) + " (deg " + targetDegree + ")",
      detail: "You sang " + (sungMidi != null ? midiToName(Math.round(sungMidi)) : "—") +
        (cents != null ? " · " + (cents > 0 ? "+" : "") + Math.round(cents) + "c" : ""),
      extra: '<div class="sn-row">' + noteCellHTML({ sung: sungMidi, ref: targetMidi, score }) + "</div>",
    });
    this._setLegend("Note score: " + score);
    const slots = (this.renderer && this.renderer.getPitchedNotesInBar)
      ? this.renderer.getPitchedNotesInBar(barIndex) : [];
    this._markNoteAccuracy(slots, noteIdx, sungMidi != null ? score : null);
    this._advanceAfter(1100);
  }

  // ---- 3/4. Guessing --------------------------------------------------------

  _roundGuess(timed) {
    const barIndex = this.order[this.round];
    this._lastAnswerBar = barIndex;
    this._setLegend("Listen, then click the bar you heard." + (timed ? " (" + TIMED_DEFAULT + "s)" : ""));
    this._prompt("Hear the hidden bar, click the one you heard. <b>" + (this.round + 1) + "/" + this.order.length + "</b>" +
      (timed ? ' <span class="cd" id="d-countdown">' + TIMED_DEFAULT + "s</span>" : ""));
    const { steps } = barsToFlat(this.barSteps, [barIndex], this.renderer);
    this._clearAnswerMarks();
    this._ask(steps, () => this._awaitGuess(barIndex, timed));
  }

  /**
   * Play a guessing round's question, with the answer open from its first note.
   *
   * A student who recognises the bar on its second note should not have to sit
   * through the rest of it to say so, so the answer is armed before the audio
   * starts rather than when it ends.  Only the countdown of a timed round waits
   * for the end (`_afterAsked`): the clock is for answering, not for listening.
   * The question is kept on `_question` so Replay can play it again mid-round.
   */
  _ask(sched, arm) {
    this._roundToken++;          // invalidate any stale onStep(-1) from the previous round
    this.player.stop();
    this._question = { sched, token: this._roundToken, asked: false, then: [] };
    arm();
    if (!this._playQuestion()) {
      this.setStatus("Audio unavailable.");
      this._question = null;
      this._advance();
    }
    this._setControls(true);
  }

  /** Sound the current question (again).  Nothing on the stave moves. */
  _playQuestion() {
    const q = this._question;
    if (!q) return false;
    return this.player.play(q.sched, {
      onStep: (i) => {
        if (i >= 0 || q !== this._question || q.token !== this._roundToken) return;
        if (q.asked) return;
        q.asked = true;
        q.then.splice(0).forEach((fn) => fn());
      },
    });
  }

  /** Run `fn` once the question has been heard to the end the first time. */
  _afterAsked(fn) {
    const q = this._question;
    if (!q || q.asked) fn(); else q.then.push(fn);
  }

  /** The round is answered: stop asking, and stop sounding the question. */
  _answered() {
    if (!this._question) return;
    this._question = null;
    this.player.stop();
    this._setControls(this.running);
  }

  _awaitGuess(answerBar, timed) {
    if (!this.running) return;
    let resolved = false;
    this._clickGuard = (idx) => {
      if (resolved || !this.running) return;
      resolved = true;
      this._answered();
      this._stopCountdown();
      this._showNotes();
      this._markPick(idx);
      const score = scoreGuessBar(idx, answerBar, this.barSteps.length);
      this.scores.push(score);
      this._renderScore(); this._renderProgress();
      this._showAnswer(idx, answerBar, idx === answerBar);
      this._feedback({
        score, verdict: scoreLabel(score),
        head: "You picked bar " + (idx + 1) + " · correct was bar " + (answerBar + 1),
        detail: idx === answerBar ? "Spot on!" : Math.abs(idx - answerBar) === 1 ? "One bar off" : "Not quite",
      });
      this._setLegend("Guess: " + score + "/100 (correct bar " + (answerBar + 1) + ")");
      this._advanceAfter(1100);
    };
    if (timed) this._afterAsked(() => { if (!resolved) this._startCountdown(() => {
      if (resolved || !this.running) return;
      resolved = true;
      this._answered();
      this._showNotes();
      this.scores.push(0);
      this._renderScore(); this._renderProgress();
      this._showAnswer(null, answerBar, false);
      this._feedback({ score: 0, verdict: "Miss", head: "Time up! Correct was bar " + (answerBar + 1), detail: "" });
      this._setLegend("Time up");
      this._advanceAfter(900);
    }); });
  }

  // ---- 6/7. Guessing notes -------------------------------------------------

  /** The written notes of a bar's pitched steps, index for index with
   *  `barPitches` — what the stave draws for each note it sounds. */
  _barNoteNames(barIndex) {
    const source = this._source();
    const bar = source && source.bars && source.bars[barIndex];
    const events = (bar && bar.events) || [];
    const steps = (this.barSteps[barIndex] && this.barSteps[barIndex].steps) || [];
    const names = [];
    steps.forEach((step, i) => {
      if (!step.isRest && step.midi != null && isMelodic(step)) names.push(events[i] ? events[i].note_name : null);
    });
    return names;
  }

  /** Put the answer staff into the deck, drawn in the exercise's clef. */
  _mountAnswerStaff() {
    this.answerStaff = null;
    const host = this.info.querySelector("#d-answer");
    if (!host) return;
    this.answerStaff = new AnswerStaff(host, { onAnswer: (note) => this._onStaffAnswer(note) });
    const source = this._source();
    const first = source && source.bars && source.bars[0];
    this.answerStaff.draw(first && first.music_clef, this._barKey(0));
  }

  _onStaffAnswer(note) {
    if (this._staffAnswer) this._staffAnswer(note);
  }

  _roundGuessNotes(timed) {
    const barIndex = this.order[this.round];
    const pitches = barPitches(this.barSteps[barIndex]);
    const degrees = barDegrees(this.barSteps[barIndex]);
    if (!pitches.length) { this._advance(); return; }
    const noteIdx = randInt(pitches.length);
    const name = this._barNoteNames(barIndex)[noteIdx];
    const source = this._source();
    const target = {
      bar: barIndex,
      midi: pitches[noteIdx],
      degree: degrees[noteIdx],
      step: tokenStep(parseNoteToken(name)),
      clef: source.bars[barIndex] && source.bars[barIndex].music_clef,
      key: this._barKey(barIndex),
    };
    // How the note is written: in a key the signature carries its accidental,
    // so the answer is the position alone; outside one it is spelled out.
    target.alteration = (target.key || target.step == null) ? 0 : target.midi - naturalMidi(target.step);
    this._lastAnswerBar = barIndex;

    const { steps } = barsToFlat(this.barSteps, [barIndex], this.renderer);
    const single = steps.filter((s) => !s.isRest).slice(noteIdx, noteIdx + 1).map((s) => ({ ...s, startMs: 0 }));
    const sched = single.length ? single : steps.filter((s) => !s.isRest).slice(0, 1).map((s) => ({ ...s, startMs: 0 }));
    this._clearAnswerMarks();
    if (this.answerStaff) {
      // A bar in another clef gets a staff in that clef: the same height
      // means a different note in each, and the answer has to be read the
      // way the exercise is.
      if ((target.clef && this.answerStaff.clef !== vexClef(target.clef)) || this.answerStaff.key !== target.key) {
        this.answerStaff.draw(target.clef, target.key);
      }
      this.answerStaff.reset();
    }
    this._setLegend("Hear the note, then write it on the staff." + (timed ? " (" + TIMED_DEFAULT + "s)" : ""));
    const inst = document.getElementById("instrument");
    const playable = inst && !inst.hidden && inst.querySelector("[data-midi]");
    this._prompt("Hear the note, write it on the staff above" + (playable ? " or play it below" : "") + ". <b>" + (this.round + 1) + "/" + this.order.length + "</b>" +
      (timed ? ' <span class="cd" id="d-countdown">' + TIMED_DEFAULT + "s</span>" : ""));
    this._ask(sched, () => this._awaitNoteGuess(target, timed));
  }

  /**
   * Wait for the note to be written on the answer staff, and mark it.
   *
   * In a key the answer is a line or a space, right when it is the one the
   * played note is written on — the key signature says the rest.  Outside a
   * key it is a line or space plus an accidental, right when together they
   * sound the note that was played, however it is spelled: B♭ and A♯ are
   * both the note a student heard.
   *
   * Neither compares degree labels.  Every absolute lesson's labels are
   * empty, so "same degree" was true of every bar and every answer was right.
   */
  _awaitNoteGuess(target, timed) {
    if (!this.running) return;
    let resolved = false;
    // The exercise stave is the map, not the answer sheet: a click on it
    // while the question stands must neither answer nor start another round.
    this._clickGuard = () => {};
    const playedName = target.step != null ? writtenName(target.step, target.midi) : midiToName(target.midi);
    const said = (target.degree !== "" && target.degree != null ? "degree " + target.degree + ", " : "")
      + "bar " + (target.bar + 1);
    const answer = { step: target.step, alteration: target.alteration };
    const keyMap = keyAccidentals(target.key);
    /** The pitch a written answer sounds, the key signature included. */
    const sounds = (note) => naturalMidi(note.step)
      + (target.key ? (keyMap["cdefgah"[((note.step % 7) + 7) % 7]] || 0) : note.alteration);
    const finish = (score, verdict, head, detail, picked) => {
      resolved = true;
      this._answered();
      this._staffAnswer = null;
      this._pitchGuard = null;
      this._clickGuard = null;
      this.scores.push(score);
      this._renderScore(); this._renderProgress();
      if (this.answerStaff) this.answerStaff.showResult(picked, answer, score === 100);
      this._showAnswer(null, target.bar, score === 100);
      this._feedback({ score, verdict, head, detail });
    };
    this._staffAnswer = (note) => {
      if (resolved || !this.running) return;
      this._stopCountdown();
      const hit = target.key ? note.step === target.step : sounds(note) === target.midi;
      finish(hit ? 100 : 0, hit ? "Perfect" : "Miss",
        "Note was " + playedName + " (" + said + ")",
        "You wrote " + writtenName(note.step, sounds(note)), note);
      this._setLegend("Note guess: " + (hit ? 100 : 0) + "/100");
      this._advanceAfter(1500);
    };
    // A key or fret pressed on the instrument is the same answer, said as a
    // pitch: right when it is the note that sounded, however it is spelled.
    this._pitchGuard = (midi) => {
      if (resolved || !this.running) return;
      this._stopCountdown();
      const hit = midi === target.midi;
      this._markPitchResult(midi, target.midi, hit);
      finish(hit ? 100 : 0, hit ? "Perfect" : "Miss",
        "Note was " + playedName + " (" + said + ")", "You played " + midiToName(midi), null);
      this._setLegend("Note guess: " + (hit ? 100 : 0) + "/100");
      this._advanceAfter(1500);
    };
    if (this.answerStaff) this.answerStaff.arm();
    if (timed) this._afterAsked(() => { if (!resolved) this._startCountdown(() => {
      if (resolved || !this.running) return;
      finish(0, "Miss", "Time up! Note was " + playedName + " (" + said + ")", "", null);
      this._setLegend("Time up");
      this._advanceAfter(1200);
    }); });
  }

  // ---- 10. Guessing notes (multiple) ---------------------------------------

  /**
   * Every bar that carries a pitch, as the answer sheet for a guess.
   *
   * A guessing round asks "which of these is the note you heard", and the
   * only honest way to grade it is against the bars the student can actually
   * click.  So this is the one table both the question and the marking are
   * built from.
   */
  _degreeBars() {
    if (this._degreeBarCache) return this._degreeBarCache;
    const out = [];
    (this.barSteps || []).forEach((bar, barIndex) => {
      const pitches = barPitches(bar);
      const degrees = barDegrees(bar);
      if (pitches.length) {
        out.push({ barIndex, midi: pitches[0], degree: degrees[0] });
      }
    });
    this._degreeBarCache = out;
    return out;
  }

  /**
   * Say a pitch in the language of this exercise: which bar's degree it is,
   * and whether it is raised or lowered from it.
   *
   * Generated questions can land on pitches the exercise does not contain —
   * a minor third above the seventh degree of a major scale is not in the
   * scale.  The student still has to be able to *say* it, and the way a
   * musician says it is "the fourth, sharpened".  So a pitch is spelled as
   * the nearest degree plus an alteration, and the same spelling is what the
   * answer is compared against.  Nothing further than a semitone away is
   * spelled at all: two semitones from every degree in the exercise is a
   * question with no sayable answer, and the generator drops it.
   */
  _spellPitch(midi) {
    let best = null;
    this._degreeBars().forEach((entry) => {
      const delta = midi - entry.midi;
      if (Math.abs(delta) > 1) return;
      if (!best || Math.abs(delta) < Math.abs(best.alteration)) {
        best = { barIndex: entry.barIndex, degree: entry.degree, alteration: delta, midi };
      }
    });
    return best;
  }

  /**
   * Build one generated question rooted at `rootBar`.
   *
   * Every note is a pitch *and* the way this exercise says it, spelled by
   * `_spellPitch` from the same table the marking uses.  The generator used
   * to invent the degrees instead — the k-th note of an interval run was
   * labelled degree k+1 whatever it sounded, and a chord's notes were
   * labelled with their own semitone offsets — so the note a student heard
   * and the bar they were told was right had nothing to do with each other.
   * A student who clicked the bar that actually sounded the note was marked
   * wrong, and one who clicked the invented answer was marked right.
   */
  _buildMultiQuestion(rootBar) {
    const o = this.multiOpts;
    const count = Math.max(2, Math.min(12, o.noteCount || 3));
    const bars = this._degreeBars();
    if (!bars.length) return null;
    // Semitones, as the intervals are actually sized — a third is major here
    // and the spelling below turns it into whatever degree it lands on.
    const intervalSemitones = {
      seconds: 2, thirds: 4, fourths: 5, fifths: 7, sixths: 9, sevenths: 11, octaves: 12,
    };
    // Triads by their figured bass, in semitones above the lowest note: 5/3
    // is a root-position major triad, 6/3 its first inversion, 6/4 its
    // second.  The old table said 0/3/5 for a 5/3, which is not a triad in
    // any inversion.
    const chordShapes = { "5/3": [0, 4, 7], "6/3": [0, 3, 8], "6/4": [0, 5, 9] };

    const root = bars.find((b) => b.barIndex === rootBar) || bars[0];
    const rootMidi = root.midi;

    /** A pitch, spelled — or nothing, if this exercise cannot say it. */
    const note = (midi) => this._spellPitch(midi);

    if (o.generation === "intervals") {
      const iv = intervalSemitones[o.interval] || 4;
      const arr = [];
      for (let k = 0; k < count; k++) {
        const spelled = note(rootMidi + iv * k);
        if (spelled) arr.push(spelled);
      }
      return arr.length >= 2 ? arr : null;
    }
    if (o.generation === "chords") {
      const shape = chordShapes[o.chord] || chordShapes["5/3"];
      const arr = [];
      for (let k = 0; k < count; k++) {
        // Past the top of the chord it starts again an octave up, which is
        // how a chord is arpeggiated rather than how a list wraps.
        const octave = 12 * Math.floor(k / shape.length);
        const spelled = note(rootMidi + shape[k % shape.length] + octave);
        if (spelled) arr.push(spelled);
      }
      return arr.length >= 2 ? arr : null;
    }
    if (o.generation === "random_no_repeat") {
      const pool = bars.slice();
      const arr = [];
      for (let k = 0; k < count && pool.length; k++) {
        const entry = pool.splice(randInt(pool.length), 1)[0];
        arr.push({ barIndex: entry.barIndex, degree: entry.degree, alteration: 0, midi: entry.midi });
      }
      return arr.length >= 2 ? arr : null;
    }
    const arr = [];
    for (let k = 0; k < count; k++) {
      const entry = bars[randInt(bars.length)];
      arr.push({ barIndex: entry.barIndex, degree: entry.degree, alteration: 0, midi: entry.midi });
    }
    return arr.length >= 2 ? arr : null;
  }

  /**
   * Whether a guess names the note that was played.
   *
   * Judged by pitch: the bar's note plus the armed accidental against the
   * note that sounded.  Degree labels cannot decide it — an absolute lesson
   * carries none, and with every label empty every bar "matched".
   */
  _sameNote(guess, answer) {
    return guess != null && answer != null && guess.midi != null && guess.midi === answer.midi;
  }

  /** A note as this exercise says it: its degree when the exercise labels
   *  degrees, its name when it does not (absolute lessons). */
  _sayNote(entry) {
    if (entry.degree === "" || entry.degree == null) return midiToName(entry.midi);
    return this._sayDegree(entry.degree, entry.alteration);
  }

  /** A degree with its alteration, as a student reads it: "4♯". */
  _sayDegree(degree, alteration) {
    const sign = alteration > 0 ? "\u266f" : alteration < 0 ? "\u266d" : "";
    return String(degree == null ? "?" : degree) + sign;
  }

  _generateMultiQuestions() {
    const questions = [];
    const pool = this._barPool();
    const rounds = Math.max(1, Math.min(12, pool.length));
    for (let r = 0; r < rounds; r++) {
      const rootBar = pool.length ? pool[r % pool.length] : 0;
      const q = this._buildMultiQuestion(rootBar);
      if (q && q.length) questions.push(q);
    }
    return questions;
  }

  _roundGuessMulti() {
    const question = this.order[this.round];
    if (!question || !question.length) { this._advance(); return; }
    this._setLegend("Listen to the " + question.length + " notes, then click the bars in order.");
    this._prompt("Hear the sequence, click the matching bars in order. <b>" + (this.round + 1) + "/" + this.order.length + "</b>");
    // Generated sequences have no notated rhythm of their own, so their pace
    // comes from the lesson's tempo — through `tempoOf`, so the singer's speed
    // setting reaches them the same way it reaches every written bar.
    const tempo = tempoOf(this._source());
    const wholeMs = (4 * 60000) / tempo;
    const noteMs = Math.max(200, Math.round(0.25 * wholeMs));
    const sched = question.map((qn, i) => ({ midi: qn.midi, isRest: false, startMs: i * noteMs, durationMs: noteMs, volume: 85, barIndex: -1, scoreGlobalIndex: -1 }));
    this._clearAnswerMarks();
    this._ask(sched, () => this._awaitMultiGuess(question));
  }

  _awaitMultiGuess(question) {
    if (!this.running) return;
    const guesses = [];
    let resolved = false;
    const same = (guess, answer) => this._sameNote(guess, answer);
    const renderProgress = () => {
      const cells = question.map((a, i) => {
        const g = guesses[i];
        const ok = same(g, a);
        return "<span class='mg-cell " + (g == null ? "pending" : ok ? "good" : "wrong") + "'>"
          + (i + 1) + ": " + (g ? this._sayNote(g) : "?") + "</span>";
      }).join("");
      this._prompt("Click bar for note <b>" + (guesses.length + 1) + "/" + question.length + "</b>");
      const rep = this.info.querySelector("#d-prompt");
      if (rep) {
        rep.innerHTML = "Click bar for note <b>" + (guesses.length + 1) + "/" + question.length
          + "</b> <span class='mg-tip'>" + (this._noHover() ? "tap a note to choose ♭ ♮ ♯" : "hover a note for ♭ ♯") + "</span>"
          + "<div class='mg-row'>" + cells + "</div>";
      }
    };
    this._multiHint = true;
    renderProgress();
    const pickedBars = [];
    const pickedPitches = [];
    this._pitchGuard = (midi) => {
      if (resolved || !this.running) return;
      // Named the way the exercise names notes, so the feedback reads as one
      // language: a degree and its alteration when the pitch has one.
      const spelled = this._spellPitch(midi);
      guesses.push({ degree: spelled ? spelled.degree : null, alteration: spelled ? spelled.alteration : 0, midi, barIndex: null });
      pickedPitches.push(midi);
      if (this.renderer && this.renderer.markPitch) this.renderer.markPitch(midi, "picked");
      settle();
    };
    this._clickGuard = (idx, alt) => {
      if (resolved || !this.running) return;
      // On a screen without a pointer to hover with, a tap opens the hint
      // instead, and the answer is the accidental tapped in it.
      if (alt === undefined && this._noHover()) { this._openAccidentalHint(idx); return; }
      const degrees = barDegrees(this.barSteps[idx]);
      // The accidental chosen in the hint applies to this answer and no
      // further, the way a written accidental applies to its own note.
      const alteration = alt || 0;
      const written = this._writtenMidi(idx);
      guesses.push({
        degree: degrees.length ? degrees[0] : null,
        alteration,
        // Judged by what it sounds: B♭ and A♯ are the same answer.
        midi: written != null ? written + alteration : null,
        barIndex: idx,
      });
      this._closeAccidentalHint();
      pickedBars.push(idx);
      this._markPick(idx);
      settle();
    };
    const settle = () => {
      if (guesses.length >= question.length) {
        resolved = true;
        this._multiHint = false;
        this._pitchGuard = null;
        this._answered();
        let correct = 0;
        question.forEach((a, i) => { if (same(guesses[i], a)) correct++; });
        const score = Math.round((correct / question.length) * 100);
        // Correct first, wrong second: one bar can be picked for more than one
        // note of the sequence, and a bar that was right once and wrong once
        // should end up reading as the mistake.
        this._markMultiResults(pickedBars, guesses.filter((g) => g.barIndex != null),
          question.filter((a, i) => guesses[i].barIndex != null));
        if (this.renderer && this.renderer.markPitch) {
          question.forEach((a, i) => {
            const g = guesses[i];
            if (g.barIndex != null) return;
            this._markPitchResult(g.midi, a.midi, same(g, a));
          });
        }
        this.scores.push(score);
        this._renderScore(); this._renderProgress();
        const cells = question.map((a, i) => {
          const g = guesses[i];
          return "<span class='mg-cell " + (same(g, a) ? "good" : "wrong") + "'>" + (i + 1) + ": "
            + (g ? this._sayNote(g) : "?")
            + " / " + this._sayNote(a) + "</span>";
        }).join("");
        this._feedback({
          score, verdict: scoreLabel(score),
          head: correct + "/" + question.length + " notes correct",
          detail: "", extra: '<div class="mg-row">' + cells + "</div>",
        });
        this._setLegend("Multi: " + score + "/100");
        this._advanceAfter(1300);
      } else {
        renderProgress();
      }
    };
  }

  /**
   * The accidental a student can put on their answer.
   *
   * The options on the stave are drawn plain, so a note between two of them
   * could be heard perfectly well and not be sayable.  Hovering a note opens
   * a small hint beside it — ♭ ♮ ♯ — and clicking one answers with that note,
   * so altered: the fourth, the fourth sharpened, the fourth flattened.  A
   * click on the note itself answers it as written.
   */
  _onBarHover(idx, rect) {
    if (!this._multiHint || !this._clickGuard || this._noHover()) return;
    clearTimeout(this._hintSwitch);
    if (idx == null) { this._scheduleHintClose(); return; }
    // The hint sits above its note, over the bars of the line above, so the
    // pointer crosses another bar on its way up to it.  A hint already open
    // waits a moment before following the pointer to a different bar.
    const open = this._accHint && !this._accHint.hidden && this._accHintBar != null;
    if (open && this._accHintBar !== idx) {
      this._hintSwitch = setTimeout(() => this._openAccidentalHint(idx, rect), 400);
      return;
    }
    this._openAccidentalHint(idx, rect);
  }

  /** True on a touch screen, where nothing can be hovered. */
  _noHover() {
    return !!(window.matchMedia && window.matchMedia("(hover: none)").matches);
  }

  _openAccidentalHint(idx, rect) {
    rect = rect || (this.renderer && this.renderer.barRect && this.renderer.barRect(idx));
    if (!rect) return;
    clearTimeout(this._hintTimer);
    let hint = this._accHint;
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "acc-hint";
      hint.setAttribute("role", "group");
      hint.setAttribute("aria-label", "Add an accidental");
      [[-1, "\u266d", "Flat"], [0, "\u266e", "As written"], [1, "\u266f", "Sharp"]].forEach(([value, sign, title]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "acc-hint-btn";
        button.textContent = sign;
        button.title = title;
        button.addEventListener("click", (e) => {
          e.stopPropagation();
          const bar = this._accHintBar;
          this._closeAccidentalHint();
          if (bar != null && this._clickGuard) this._clickGuard(bar, value);
        });
        hint.appendChild(button);
      });
      hint.addEventListener("mouseenter", () => { clearTimeout(this._hintTimer); clearTimeout(this._hintSwitch); });
      hint.addEventListener("mouseleave", () => this._scheduleHintClose());
      document.body.appendChild(hint);
      this._accHint = hint;
    }
    this._accHintBar = idx;
    hint.hidden = false;
    const w = hint.offsetWidth || 120;
    const x = Math.max(6, Math.min(window.innerWidth - w - 6, rect.left + rect.width / 2 - w / 2));
    hint.style.left = x + "px";
    hint.style.top = Math.max(6, rect.top - (hint.offsetHeight || 36) - 4) + "px";
  }

  _scheduleHintClose() {
    clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => this._closeAccidentalHint(), 350);
  }

  _closeAccidentalHint() {
    clearTimeout(this._hintTimer);
    clearTimeout(this._hintSwitch);
    this._accHintBar = null;
    if (this._accHint) this._accHint.hidden = true;
  }

  /** The pitch a bar's first note has as drawn on a plain stave: its line or
   *  space, with the key signature but without the note's own accidental. */
  _writtenMidi(barIndex) {
    const pitches = barPitches(this.barSteps[barIndex]);
    const step = tokenStep(parseNoteToken(this._barNoteNames(barIndex)[0]));
    if (step == null) return pitches.length ? pitches[0] : null;
    const letter = "cdefgab"[((step % 7) + 7) % 7];
    const key = this._barKey(barIndex);
    const keyMap = key ? keyAccidentals(key) : {};
    return naturalMidi(step) + (keyMap[letter] || keyMap[letter === "b" ? "h" : letter] || 0);
  }

  /** Colour every bar picked during a multi-note round by whether the note it
   *  stood for was the one played. */
  _markMultiResults(pickedBars, guesses, question) {
    const r = this.renderer;
    if (!r || !r.markBarResult) return;
    const ok = (i) => this._sameNote(guesses[i], question[i]);
    pickedBars.forEach((bar, i) => { if (ok(i)) r.markBarResult(bar, "correct"); });
    pickedBars.forEach((bar, i) => { if (!ok(i)) r.markBarResult(bar, "wrong"); });
    const firstWrong = pickedBars.find((bar, i) => !ok(i));
    if (firstWrong != null && r.revealBar) r.revealBar(firstWrong);
  }

  // ---- recording / singing helpers -----------------------------------------

  async _recordAndScoreBar(barIndex) {
    if (!this.running) return;
    try { await this._ensureMic(); }
    catch (e) { this._feedback({ score: 0, verdict: "—", head: "Mic unavailable", detail: e.message }); this._advance(); return; }
    const ref = barPitches(this.barSteps[barIndex]);
    const dur = barDurationMs(this.barSteps[barIndex]);
    // Non-timed singing: no fixed time limit.  The bar ends by itself the
    // moment the last reference note has been captured (see the capture's
    // onComplete below) — the "Done" button is only an escape hatch for a
    // singer who wants to give up on the remaining notes.
    const maxMs = Math.max(8000, dur * 3 + 4000);
    this._setLegend("Sing bar " + (barIndex + 1) + " — each note scores as soon as you hold it.");
    this._renderLiveStrip(ref, [], 0);

    // `captured[i]` is the sung attempt for reference note i (or null if the
    // singer stopped before reaching it).
    const captured = new Array(ref.length).fill(null);
    let finished = false;
    const finishNow = () => {
      if (finished) return;
      finished = true;
      // `_doneFinish` is installed by `_recordNotesUntilDone`; calling it
      // tears down the recorder and routes into onDone below.
      if (this._doneFinish) this._doneFinish();
    };

    // Stave slots for this bar's pitched notes, so a scored note can be
    // coloured in place on the score.
    const slots = (this.renderer && this.renderer.getPitchedNotesInBar)
      ? this.renderer.getPitchedNotesInBar(barIndex) : [];
    const onPitch = this._makeLiveCapture(barIndex, ref, {
      noteMs: medianNoteDurationMs(this.barSteps[barIndex]),
      onNote: (i, note) => {
        captured[i] = note;
        // The note being sung, not the one after it.  The strip used to point
        // at the next reference because the marker did; now that the marker
        // stays with the singer, so does this.
        this._renderLiveStrip(ref, captured, Math.min(i, ref.length - 1));
      },
      // The note is finished being sung: settle its colour on the stave.
      onNoteDone: (i, note) => this._markNoteAccuracy(slots, i, noteScoreFor(note.midi, ref[i])),
      // Every reference note has an attempt: end the bar immediately instead
      // of leaving the singer waiting on a timer with nothing left to sing.
      onComplete: () => finishNow(),
    });
    await this._recordNotesUntilDone(maxMs, () => this._scoreCapturedBar(barIndex, ref, captured), onPitch);
  }

  /**
   * Build the live capture callback for a bar.
   *
   * ------------------------------------------------------------------------
   * What this owes the singer
   * ------------------------------------------------------------------------
   *
   * A solfège teacher listening to a student does two things this code has to
   * do as well, and for a long time did not.
   *
   * They let you look for the note.  A student who does not yet hear the
   * interval slides towards it and pauses on the way — and none of those
   * pauses is their answer.  The teacher waits for the one they land on.  So
   * does this: only a *settled* note — one the singer held long enough for it
   * to be a decision — moves the marker on.  Everything shorter is a search.
   * It is still heard, and still scored if the search is all there ever is,
   * but it does not spend a reference note.  Hunt through five pitches on the
   * way to the sixth and the exercise is still on the first reference, waiting.
   *
   * And they stay with you while you sing.  The marker does not leave a note
   * the singer is still on.  It used to: the slot was committed at three
   * quarters of a note and the marker jumped ahead, which from the singer's
   * side is the exercise walking off mid-phrase.  The reading now appears on
   * the note being sung, and the marker moves when the singer does — the one
   * moment that is honestly the end of the note.
   *
   * ------------------------------------------------------------------------
   * The mechanics
   * ------------------------------------------------------------------------
   *
   * `makeNoteSegmenter` decides where each sung note begins and ends and
   * whether it settled.  This function decides what that means for the
   * reference the singer is on:
   *
   *   a settled note ends      the slot is answered with it; the marker moves
   *   a search fragment ends   it is kept as the best answer *so far* for this
   *                            slot; the marker stays
   *   the open note settles    its pitch is reported live, refining as it is
   *                            held, so the singer sees they have been heard
   *   nothing settles at all   after `patienceMs` the best fragment answers
   *                            the slot, so a voice that never holds still
   *                            cannot freeze the exercise
   *   a settled note is held
   *   far past its own length  it has told us everything it can; the slot is
   *                            answered and the marker moves rather than
   *                            waiting out a fermata
   *
   * Nothing here compares the sung pitch to the target in order to decide
   * whether to advance; the target is used only to colour the marker and,
   * later, to score.  Singing the wrong note costs points, never alignment —
   * and now, singing the wrong note *briefly* costs neither.
   *
   * @param {number} barIndex
   * @param {number[]} refPitches  ordered reference MIDI pitches (pitched notes)
   * @param {{onNote:(i:number, note:{midi:number,durMs:number})=>void, onComplete:()=>void}} hooks
   * @returns {(info)=>void}  pass to the recorder as onPitch
   */
  _makeLiveCapture(barIndex, refPitches, { noteMs, onNote, onNoteDone, onComplete } = {}) {
    const r = this.renderer;
    const targets = (refPitches || []).slice();
    if (!targets.length) return () => {};
    const pitched = (r && r.getPitchedNotesInBar) ? r.getPitchedNotesInBar(barIndex) : [];
    const slotOf = (i) => pitched[i] || pitched[pitched.length - 1] || null;

    let step = 0;
    const showTarget = (i, sung) => {
      if (i >= targets.length) return;
      const slot = slotOf(i);
      if (!r || !slot) return;
      r.setSungTarget(slot.globalIndex, targets[i]);
      r.showSungNote(slot.globalIndex, sung != null ? sung : targets[i], targets[i]);
    };
    showTarget(0);

    const seg = makeNoteSegmenter({
      paceMs: noteMs,
      vibratoCents: getVoiceVibratoCents(),
      onsetFloor: getVoiceOnsetFloor(),
    });

    // Notes the singer has sung that have not yet been ruled either an answer
    // or a search.  A note the segmenter opened on pitch alone and that was
    // never held could be either — a quick note, or a pause on the way to one
    // — and the thing that tells them apart has not happened yet.  So it
    // waits here until it can be judged against what the singer does next.
    let searching = [];          // [{ midi, durMs, articulated }]
    let slotOpenedAt = null;     // when the marker arrived at this reference
    let lastReport = 0;          // throttle for the live refinement
    let openAnswered = false;    // the open note has already answered a slot
    let openContinues = null;    // ...or it is an earlier one, still being sung
    let done = false;
    // The answer given to the reference before this one, and whether the
    // singer has been anywhere since.  Together they recognise a singer coming
    // back to the note they were on: see `continuationOf`.
    let lastAnswer = null;       // { index, midi }
    let excursion = false;
    // The bar's last reference has its answer, but the singer is still singing
    // it.  See `answer` — the bar waits for them rather than stopping
    // underneath them.
    let finishing = -1;          // the slot being finished, or -1

    /**
     * Answer the current reference with `note` and move the marker on.
     * Returns true when the caller should stop touching the capture.
     *
     * `stillSinging` says the singer is in the middle of a note as this is
     * decided — which happens whenever the answer comes from the open note
     * rather than from one that has ended.  On any reference but the last that
     * changes nothing.  On the last it changes everything: completing there
     * ends the bar, and ending the bar takes the marker off the note the
     * singer is still holding and scores it from a partial reading.  So the
     * bar waits, keeps refining, and finishes when they do.
     */
    const answer = (note, stillSinging) => {
      if (!note || done) return false;
      const i = step;
      step += 1;
      slotOpenedAt = null;
      lastAnswer = { index: i, midi: note.midi };
      excursion = false;
      if (onNote) onNote(i, { midi: note.midi, durMs: note.durMs });
      if (step >= targets.length) {
        if (stillSinging) { finishing = i; return true; }
        if (onNoteDone) onNoteDone(i, { midi: note.midi, durMs: note.durMs });
        done = true;
        if (onComplete) onComplete();
        return true;
      }
      if (onNoteDone) onNoteDone(i, { midi: note.midi, durMs: note.durMs });
      showTarget(step, smoothMidi);
      return false;
    };

    /** Settle the note the bar has been waiting on, and end the bar. */
    const finishBar = (midi, durMs) => {
      const i = finishing;
      finishing = -1;
      done = true;
      if (i >= 0) {
        if (onNote) onNote(i, { midi, durMs });
        if (onNoteDone) onNoteDone(i, { midi, durMs });
      }
      if (onComplete) onComplete();
    };

    /**
     * Judge the notes still waiting, now that a real one has arrived.
     *
     * A note the singer *meant* and a pause they passed through look identical
     * at the moment they end; what separates them is scale.  Against a note
     * held for the better part of a second, a tenth-of-a-second plateau was
     * the voice on its way somewhere.  Against a note of its own length, it
     * was a note — that is simply a singer taking the phrase quickly.
     *
     * So each waiting note is measured against the one that resolved it, and
     * anything within a factor of `SLOT_SEARCH_RATIO` is a note and answers
     * its own reference.  Anything far shorter was a search and is dropped —
     * dropped, not scored, because scoring it would spend a reference on a
     * pitch the singer never claimed, and every note after it would be judged
     * against the wrong one.
     *
     * Returns true if the bar ended while flushing.
     */
    /**
     * Was a waiting note a pause on the way to `against`, or a note of its own?
     *
     * Two questions, and both have to say yes.
     *
     * Short enough to have been a pause — measured against the note that
     * resolved it, because "short" only means anything relative to what this
     * singer is actually singing.
     *
     * And *on the way*, which is what a pause on the way to a note is.  A
     * singer hunting for an interval stops at pitches between where they were
     * and where they end up; a singer taking a phrase quickly does not, and
     * their short notes go wherever the music goes.  Without this the only
     * question that could be asked was how long the note lasted, and by that
     * measure a quick note in the middle of a phrase and a plateau on the way
     * to one are indistinguishable — which they are not.
     */
    const wasSearch = (f, againstMs, againstMidi) => {
      if (f.durMs * SLOT_SEARCH_RATIO >= againstMs) return false;
      if (!lastAnswer || againstMidi == null) return true;
      const from = lastAnswer.midi;
      return f.midi >= Math.min(from, againstMidi) - SLOT_ON_THE_WAY_MARGIN &&
             f.midi <= Math.max(from, againstMidi) + SLOT_ON_THE_WAY_MARGIN;
    };

    const resolveSearches = (againstMs, againstMidi, stillSinging) => {
      const keep = searching;
      searching = [];
      for (const f of keep) {
        if (wasSearch(f, againstMs, againstMidi)) continue;
        if (answer(f, stillSinging)) return true;
      }
      return false;
    };

    /** Add a note to the waiting list, merging it with the one before it when
     *  they are the same pitch.  A singer wavering on one note produces a
     *  string of short fragments that are not several attempts at several
     *  notes; they are one attempt, and their lengths add up to say so. */
    const pend = (cand) => {
      const prev = searching[searching.length - 1];
      if (prev && Math.abs(prev.midi - cand.midi) * 100 <= SLOT_SAME_NOTE_CENTS) {
        const total = prev.durMs + cand.durMs;
        prev.midi = (prev.midi * prev.durMs + cand.midi * cand.durMs) / total;
        prev.durMs = total;
      } else {
        searching.push(cand);
      }
      excursion = true;
    };

    /**
     * Is this the singer still on the note they were already on?
     *
     * A note cannot be repeated without being articulated — that is what makes
     * two of them two.  So a note that arrives at the pitch of the answer just
     * given, and that the singer did not *begin*, is not a second note at all:
     * it is the first one, after they sagged off it and caught it again, or
     * wavered in the middle of it, or let it drift and pulled it back.  It
     * refines the reference it belongs to rather than taking the next one,
     * which is the difference between "you sang 4, then 4 again" and "you sang
     * 4".
     *
     * This matters more than it sounds.  On a recording of somebody actually
     * singing an exercise, the pitch inside one sung note wanders sixty cents
     * and often more — the note is an arc, not a line — and the segmenter,
     * quite correctly, reports the arc as two or three notes.  Every one of
     * those was taking a reference of its own, so a bar of four notes was over
     * before the singer had sung three of them, and the highlight appeared to
     * jump about at random.  What makes them one note again is not a wider
     * tolerance, which would merge the notes of a stepwise phrase; it is that
     * the singer never articulated anything.
     */
    const continuationOf = (midi, articulated) => {
      if (!lastAnswer) return null;
      if (Math.abs(midi - lastAnswer.midi) * 100 > SLOT_SAME_NOTE_CENTS) return null;
      if (articulated) return null;
      // The singer let the last one go and started this one.  That is what
      // makes two notes two, and it is now the whole of the test: an
      // articulation used to have to be corroborated by the singer not having
      // been anywhere in between, because the flag meant "the level rose",
      // which the tail of any earlier attack could counterfeit.  It now means
      // the singer released — the one thing that cannot happen in the middle
      // of a note being held — so it needs no corroboration, and asking for
      // some cost a real second note its slot whenever anything at all had
      // been heard between the two.
      // Otherwise the sound alone is ambiguous — a repeat and an arc look the
      // same — and the exercise itself settles it.  If a repeat is *written*
      // here, a second note at the same pitch is the second note; if it is
      // not, nobody sings the same degree twice by accident and this is one
      // note wandering.  Reading the score to tell two identical sounds apart
      // is what a musician does; it is not the same as scoring leniently, and
      // nothing here compares the sung pitch to the reference.
      const prevRef = targets[lastAnswer.index];
      const nextRef = targets[step];
      if (prevRef != null && nextRef != null &&
          Math.abs(nextRef - prevRef) * 100 <= SLOT_SAME_NOTE_CENTS) return null;
      return lastAnswer.index;
    };

    /** Re-answer an earlier reference: the singer is still on that note. */
    const refine = (index, midi, durMs, final) => {
      searching = [];
      excursion = false;
      if (lastAnswer && lastAnswer.index === index) lastAnswer.midi = midi;
      if (onNote) onNote(index, { midi, durMs });
      if (final && onNoteDone) onNoteDone(index, { midi, durMs });
    };

    let smoothMidi = targets[0];
    let lastT = null;
    let lastDraw = 0;
    let silentMs = 0;

    return (info) => {
      if (!this.running || done) return;

      const now = (info && info.t != null) ? info.t : performance.now();
      const dt = lastT == null ? 0 : now - lastT;
      lastT = now;
      const usableDt = (dt > 0 && dt < 500) ? dt : 0;

      const midi = (info && info.midi != null) ? info.midi
                 : (info && info.midiRound != null) ? info.midiRound : null;

      if (midi != null) {
        // Smooth the displayed pitch (time-constant ~90 ms) for a calm marker.
        if (usableDt) smoothMidi = smoothMidi + (midi - smoothMidi) * Math.min(1, usableDt / 90);
        else smoothMidi = midi;
        const slot = slotOf(step);
        if (r && slot && now - lastDraw > 60) {   // ~16fps DOM update cap
          r.showSungNote(slot.globalIndex, smoothMidi, targets[step]);
          lastDraw = now;
        }
        if (slotOpenedAt == null) slotOpenedAt = now;
      }

      const note = seg.feed({
        midi,
        onsetStrength: (info && info.onsetStrength) || 0,
        onsetAttack: (info && info.onsetAttack) || 0,
        t: now,
        dt: usableDt,
      });

      // How long the singer has been quiet, so a phrase that simply ends can
      // be settled up rather than leaving its last note waiting to be judged
      // against a note that is never going to come.
      if (midi == null) silentMs += usableDt; else silentMs = 0;

      // --- waiting for the singer to finish the last note --------------------
      // Its reference is already answered; what is left is to let them finish
      // it and to score it from the whole note rather than from the part of it
      // that had been sung when the answer was taken.
      if (finishing >= 0) {
        if (note.ended) { finishBar(note.ended.midi, note.ended.durMs); return; }
        if (!note.open && silentMs >= SLOT_SILENCE_FLUSH_MS) {
          finishBar(note.pitch != null ? note.pitch : note.rough, note.heldMs);
          return;
        }
        if (onNote && note.pitch != null && now - lastReport > 80) {
          lastReport = now;
          onNote(finishing, { midi: note.pitch, durMs: note.heldMs });
        }
        return;
      }

      // --- a sung note finished --------------------------------------------
      // `openAnswered` still belongs to the note that just ended: a note that
      // already answered a reference while it was being held must not answer
      // a second one on its way out.  The flags are reset below, after it has
      // been dealt with, for whatever note started in its place.
      const endedAlreadyAnswered = openAnswered;
      // Recognising the open note as an earlier one still being sung clears
      // the excursion that identified it, so the recognition has to be
      // remembered — otherwise the note answers a fresh reference on its way
      // out, having spent its whole length refining a different one.
      const endedContinues = openContinues;
      if (note.started) { openAnswered = false; openContinues = null; }
      if (note.ended && note.ended.confident && !endedAlreadyAnswered) {
        const cand = {
          midi: note.ended.midi,
          durMs: note.ended.durMs,
          articulated: !!note.ended.articulated,
        };
        const back = endedContinues != null
          ? endedContinues : continuationOf(cand.midi, cand.articulated);
        if (back != null) {
          // The singer never left this note; they wavered inside it.
          refine(back, cand.midi, cand.durMs, true);
        } else if (!note.ended.settled && lastAnswer &&
                   Math.abs(cand.midi - lastAnswer.midi) * 100 <= SLOT_SAME_NOTE_CENTS) {
          // A short note at the pitch of the one just answered.  A note is not
          // repeated by accident — repeating it means articulating it *and*
          // holding it — so this is far more likely the singer wavering inside
          // the note they are on: sagging off it and catching it again,
          // hesitating in the middle of it, losing it for a moment.  It waits,
          // and if they come back it will be recognised as that note
          // continuing rather than as the next one.  A repeat they actually
          // mean is held, and a held note never reaches here.
          pend(cand);
          if (onNote) onNote(step, { midi: cand.midi, durMs: cand.durMs });
        } else if (note.ended.settled || cand.articulated) {
          // A note the singer meant: they held it, or they began it.  Being
          // *begun* is enough on its own, and has to be — a singer detaching
          // short notes means every one of them, and waiting to see what came
          // next before believing any of them would leave the marker a note
          // behind for the whole bar.
          if (resolveSearches(cand.durMs, cand.midi)) return;
          if (answer(cand)) return;
        } else {
          // Neither held nor begun: the voice was somewhere, briefly, and moved
          // on.  That is what a pause on the way to a note looks like, and also
          // what a quick note looks like, and the two are told apart by what
          // the singer does next — so it waits, rather than being spent or
          // thrown away.
          pend(cand);
          if (onNote) onNote(step, { midi: cand.midi, durMs: cand.durMs });
        }
      }

      // --- the note being sung right now ------------------------------------
      if (note.settled && note.pitch != null && !openAnswered) {
        const back = openContinues != null
          ? openContinues : continuationOf(note.pitch, note.articulated);
        if (back != null) {
          // Still the note before: keep its reference up to date and leave the
          // marker where it is.
          openContinues = back;
          if (now - lastReport > 80) {
            lastReport = now;
            refine(back, note.pitch, note.heldMs, false);
          }
          return;
        }
        // A note the singer is holding.  Anything still waiting that was a
        // pause on the way here can be let go now rather than at the end of
        // the note, which is what lets the marker find the right reference
        // while they are still singing.
        searching = searching.filter((f) => !wasSearch(f, note.heldMs, note.pitch));
        // Report it live so the singer can see they have been heard, and keep
        // refining as they hold.  The marker stays where it is: they are still
        // singing this note, and this is the reference it belongs to.
        if (onNote && now - lastReport > 80) {
          lastReport = now;
          onNote(step, { midi: note.pitch, durMs: note.heldMs });
        }
        // A note held far beyond its own length has nothing left to tell us,
        // and the singer is entitled to see the marker acknowledge it rather
        // than sitting under a fermata until the bar times out.
        if (note.heldMs >= Math.max(SLOT_OVERHOLD_MIN_MS, SLOT_OVERHOLD_PACES * seg.paceMs())) {
          openAnswered = true;
          if (answer({ midi: note.pitch, durMs: note.heldMs }, true)) return;
        }
        return;
      }

      // --- the singer has stopped -------------------------------------------
      if (silentMs >= SLOT_SILENCE_FLUSH_MS && searching.length) {
        // Nothing better is coming.  Everything waiting is a note the singer
        // sang, so it answers its reference — judged against nothing, which
        // keeps all of it.
        if (resolveSearches(0, null)) return;
      }

      // --- patience ---------------------------------------------------------
      // A voice that never holds still enough to settle must not freeze the
      // exercise.  After a few of this singer's own note-lengths on one
      // reference, the best thing we heard is taken as the answer and the
      // marker moves on: they are audibly singing, and scoring where they
      // actually are beats stopping the bar dead — a stall costs every later
      // note too.  Measured from when the marker arrived at this reference,
      // not from the start of the sound, so a slot that opened mid-phrase
      // still gets its full share of patience.
      if (slotOpenedAt != null && now - slotOpenedAt >= tuning().patiencePaces * seg.paceMs()) {
        if (searching.length) {
          const longest = searching.reduce((a, b) => (b.durMs > a.durMs ? b : a));
          searching = [];
          if (answer(longest)) return;
        } else if (note.rough != null && !openAnswered) {
          openAnswered = true;
          if (answer({ midi: note.rough, durMs: note.heldMs }, note.open)) return;
        }
      }
    };
  }


  /**
   * Score a bar from the notes captured live, one per reference note.
   *
   * Because each sung note was committed against a known reference slot there
   * is nothing left to align: the pairing is positional by construction, so
   * no DTW pass and no pruning of "seeking stabs" is needed (a stab never gets
   * committed in the first place — it does not survive the hold gate).
   * Reference notes the singer never reached (they pressed Done, or the safety
   * cap fired) score 0 and are shown as missing.
   */
  _scoreCapturedBar(barIndex, ref, captured) {
    if (!this.running) return;
    const perNote = ref.map((refMidi, i) => {
      const c = captured && captured[i];
      if (!c) return { sung: null, ref: refMidi, cents: null, score: 0, missing: true };
      const cents = (c.midi - refMidi) * 100;
      return { sung: c.midi, ref: refMidi, cents, score: noteScoreFor(c.midi, refMidi), missing: false };
    });
    const score = perNote.length
      ? Math.round(perNote.reduce((a, p) => a + p.score, 0) / perNote.length)
      : 0;
    // Final, authoritative pass over the stave: every reference note gets the
    // score it ended up with, including ones the singer never reached (which
    // the live colouring never sees, because they had no note to finish).
    const slots = (this.renderer && this.renderer.getPitchedNotesInBar)
      ? this.renderer.getPitchedNotesInBar(barIndex) : [];
    perNote.forEach((p, i) => this._markNoteAccuracy(slots, i, p.missing ? null : p.score));
    this.scores.push(score);
    this._renderScore(); this._renderProgress();
    this._feedback({
      score, verdict: scoreLabel(score),
      head: "Bar " + (barIndex + 1) + " singing",
      detail: score + "/100",
      extra: '<div class="sn-row">' + perNote.map(noteCellHTML).join("") + "</div>",
    });
    this._setLegend("Bar score: " + score);
    this._advanceAfter(1200);
  }

  /** Colour one reference note on the stave by its accuracy.  `slots` is the
   *  bar's pitched-note list from the renderer (reference index -> stave slot). */
  _markNoteAccuracy(slots, i, score) {
    const slot = slots && slots[i];
    if (!slot || !this.renderer || !this.renderer.setNoteAccuracy) return;
    this.renderer.setNoteAccuracy(slot.globalIndex, score);
  }

  /** Live per-note strip shown in the prompt while the bar is being sung, so
   *  the singer sees each note score land as they move through the bar. */
  _renderLiveStrip(ref, captured, activeIdx) {
    const cells = ref.map((refMidi, i) => {
      const c = captured && captured[i];
      if (!c) {
        const cls = i === activeIdx ? "sn-cell pending active" : "sn-cell pending";
        return "<span class='" + cls + "'>" + midiToName(refMidi) + "</span>";
      }
      return noteCellHTML({ sung: c.midi, ref: refMidi, score: noteScoreFor(c.midi, refMidi) });
    }).join("");
    this._prompt("Sing it — <b>" + (this.round + 1) + "/" + this.order.length +
      "</b> · each note scores as soon as you hold it" +
      "<div class='sn-row'>" + cells + "</div>");
    // The Done button lives inside the prompt, so a re-render drops it.
    if (this._doneFinish) this._showDoneButton(this._doneFinish);
  }

  /**
   * Detach the live recorder: stop feeding pitch frames to the round's
   * callbacks, drop the safety timer, and clear the sung-pitch marker.  Called
   * whenever a round ends — including when it ends *early* because the live
   * capture already collected every note it needed.
   */
  _stopRecording() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this.detector) this.detector.onPitch = () => {};
    this._hideDoneButton();
    if (this.renderer && this.renderer.clearSungNote) this.renderer.clearSungNote();
  }

  /** Record for a fixed window.  Every frame is forwarded to `onPitch`,
   *  unvoiced ones included — the live capture needs to see silence to know a
   *  note was released. */
  _recordNotes(ms, onDone, onPitch) {
    const token = this._roundToken;
    if (!this.detector || !this.detector.isRunning) {
      this._ensureMic().then(() => this._recordNotes(ms, onDone, onPitch)).catch((e) => {
        if (token !== this._roundToken) return;
        // Don't hand back an empty take: that scores zero and advances, which
        // walks the whole exercise without the student singing a note.
        this._feedback({ score: 0, verdict: "—", head: "Mic unavailable", detail: e.message });
        this.stopSession();
      });
      return;
    }
    const frames = [];
    const start = performance.now();
    this.detector.onPitch = (info) => {
      if (!this.running || token !== this._roundToken) return;
      if (onPitch) onPitch(info);
    };
    const finish = () => {
      this._timer = null;
      if (token !== this._roundToken) return;
      this._stopRecording();
      onDone();
    };
    this._timer = setTimeout(finish, ms);
  }

  /**
   * Record singing with no fixed time limit.  The round normally ends by
   * itself the moment the live capture has an attempt for every reference
   * note (it calls `_doneFinish`); the "Done" button is the escape hatch for a
   * singer who wants to stop early, and the safety cap keeps an abandoned
   * session bounded.  Used by the non-timed singing modes (2, 5).
   */
  _recordNotesUntilDone(maxMs, onDone, onPitch) {
    const token = this._roundToken;
    const start = performance.now();
    const begin = () => {
      this.detector.onPitch = (info) => {
        if (!this.running || token !== this._roundToken) return;
        if (onPitch) onPitch(info);
      };
      const finish = () => {
        if (token !== this._roundToken) return;
        this._stopRecording();
        onDone();
      };
      // Safety cap.
      this._timer = setTimeout(finish, maxMs);
      // Done button (escape hatch) — also the hook the live capture calls to
      // end the bar as soon as the last note has been sung.
      this._doneFinish = finish;
      this._showDoneButton(finish);
    };
    if (!this.detector || !this.detector.isRunning) {
      this._ensureMic().then(() => { this._recordNotesUntilDone(maxMs, onDone, onPitch); }).catch((e) => {
        if (token !== this._roundToken) return;
        this._feedback({ score: 0, verdict: "—", head: "Mic unavailable", detail: e.message });
        this.stopSession();
      });
      return;
    }
    begin();
  }

  _showDoneButton(onClick) {
    const rep = this.info.querySelector("#d-prompt");
    if (!rep) return;
    let btn = this.info.querySelector("#d-done");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "d-done";
      btn.className = "btn btn-primary";
      btn.innerHTML = glyph("check", 14) + "<span>Score now</span>";
      rep.appendChild(btn);
    }
    btn.disabled = false;
    btn.onclick = () => { btn.disabled = true; onClick(); };
  }

  _hideDoneButton() {
    const btn = this.info.querySelector("#d-done");
    if (btn) btn.remove();
    this._doneFinish = null;
  }

  // ---- feedback card ------------------------------------------------------

  _feedback({ score, verdict, head, detail, extra }) {
    const cls = score >= 70 ? "good" : score >= 40 ? "ok" : "weak";
    this._report(
      '<div class="fb fb-' + cls + '">' +
        '<div class="fb-score">' +
          '<div class="fb-ring ' + cls + '">' +
            '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="17" class="fb-r-bg"></circle>' +
            '<circle cx="20" cy="20" r="17" class="fb-r-fg" style="stroke-dasharray:' + (2 * Math.PI * 17) + ";stroke-dashoffset:" + (2 * Math.PI * 17 * (1 - score / 100)) + '"></circle></svg>' +
            '<span class="fb-r-val">' + score + "</span>" +
          "</div>" +
          '<div class="fb-verdict ' + cls + '" data-i18n-ctx="verdict">' + verdict + "</div>" +
        "</div>" +
        '<div class="fb-body">' +
          '<div class="fb-head">' + head + "</div>" +
          (detail ? '<div class="fb-detail">' + detail + "</div>" : "") +
          (extra || "") +
        "</div>" +
      "</div>"
    );
  }

  // ---- the instrument -----------------------------------------------------

  /**
   * A key or fret pressed.  While a note question stands it is the answer;
   * otherwise it just sounds, so the instrument can be tried out between
   * rounds without starting anything.
   */
  _onPitchClick(midi) {
    if (this._pitchGuard) { this._pitchGuard(midi); return true; }
    if (this.running) return false;
    this.player.play([{ midi, isRest: false, startMs: 0, durationMs: 700, volume: 90 }]);
    return false;
  }

  /** Show a pitch answer on the instrument: the key played, and the right one. */
  _markPitchResult(played, answer, hit) {
    const r = this.renderer;
    if (!r || !r.markPitch) return;
    r.markPitch(played, hit ? "correct" : "wrong");
    if (!hit && answer != null) r.markPitch(answer, "correct");
  }

  // ---- replay (browse answers) -------------------------------------------

  _replayAnswer() {
    // Mid-round, Replay asks the question again — without lighting up the bar,
    // which would be the answer.  Between rounds it plays the last answer.
    if (this.running && this._question) { this._playQuestion(); return; }
    if (this.running || this._lastAnswerBar == null) return;
    this._playBar(this._lastAnswerBar);
  }

  // ---- round advancement ---------------------------------------------------

  _advanceAfter(ms) {
    if (!this.running) return;
    this._loopTimer = setTimeout(() => this._advance(), ms);
  }

  _advance() {
    if (!this.running) return;
    this.round += 1;
    this._nextRound();
  }

  _onBarClick(idx) {
    // A round is waiting for an answer (the guessing modes): the click is the
    // answer, not a request to start something.
    if (this._clickGuard) { this._clickGuard(idx); return; }
    if (!this.mode) return;
    // Listening: a bar click just plays that bar and moves the progress on.
    if (this.mode.key === "listen") { this._listenClick(idx); return; }
    // A round is mid-flight (playing back, or recording a sung bar): ignore
    // stray clicks rather than restarting underneath the user.
    if (this.running) return;
    // Otherwise the click starts that one bar as a one-round exercise.
    this.startSingle(idx);
  }

  /** Manual bar click in listening mode: play it and advance the round
   *  progress by one for every unique bar played (matching the sequential
   *  behaviour, where each bar moves the progress one step forward). */
  _listenClick(barIndex) {
    if (barIndex == null || !this.barSteps[barIndex]) return;
    if (!this._playedBars) this._playedBars = new Set();
    const wasNew = !this._playedBars.has(barIndex);
    this._playedBars.add(barIndex);
    if (wasNew) {
      const total = this._sessionTotal();
      this.round = Math.min(this._playedBars.size, total);
    }
    this._renderProgress();
    this._playBar(barIndex);
  }
}

// ---------------------------------------------------------------------------
// Note segmentation
// ---------------------------------------------------------------------------
//
// Turns a stream of pitch frames into sung notes.  Three ideas carry it:
//
// 1. EVIDENCE, NOT VERDICTS.  A note boundary is not one test passing.  The
//    detector reports how strongly the audio was articulated (a number, not a
//    yes), the pitch reports how far it has moved beyond what this note's own
//    vibrato explains, and the two accumulate.  A boundary happens when the
//    evidence adds up.  A single frame's opinion decides nothing, which is what
//    stops one loud consonant — or one wide vibrato peak — from cutting a note
//    in half.
//
// 2. A LOCK RESISTS.  The longer and more consistently a pitch has been held,
//    the more evidence it takes to end it.  This is the deliberate coupling
//    between locking, vibrato and onset strength: inside a firmly held note we
//    are entitled to be sceptical of a weak articulation, because we know what
//    we are listening to.  Inside an unsettled one we should believe it
//    quickly, because we do not.
//
// 3. A HELD NOTE IS AN ANSWER; A TOUCHED ONE IS A SEARCH.  Every note the
//    segmenter finds is reported, but it also says whether the singer *held*
//    it and whether they *began* it, because a student who cannot yet hear the
//    interval slides towards it and pauses on the way — and none of those
//    pauses is their answer.  What the exercise does with that is in
//    `_makeLiveCapture`; what belongs here is measuring it honestly.
//
// 4. THE SINGER SETS THE TEMPO, NOT THE SCORE.  Every duration here scales
//    with `pace` — a running median of the notes this singer has actually sung.
//    The written note length only seeds it.  Sight-singing is not a rhythm
//    test: singing the phrase half as fast must work exactly as well, and when
//    the thresholds came from the written tempo it did not.
const SEG_TOL_BASE_CENTS = 42;      // how far a steady note may wander and still be itself
const SEG_TOL_MAX_CENTS = 95;       // never as far as a semitone, or a wrong note reads as the right one
const SEG_TOL_VIB_MARGIN = 18;      // headroom above measured vibrato width
const SEG_FOLLOW_LIMIT_CENTS = 35;  // how far a locked pitch may track the voice
// How much extra evidence it takes to end a note, on top of the base 1.0.
// Both are measured, not guessed — rea/tests/audio/strength.mjs reports the
// accumulated evidence at real boundaries against the worst false peak:
//
//                       real boundary   worst false
//   steady voice ......... 1.49 - 2.19      0.86
//   voice in vibrato ..... 2.52             1.27
//
// So a steady note can be broken at 1.0 with room on both sides, while a voice
// in vibrato needs a higher bar — vibrato is a genuine spectral disturbance and
// it is the only thing that comes close to looking like an articulation.  This
// is the coupling that matters: the pitch tells us whether to believe the
// spectrum.
const SEG_LOCK_RESISTANCE = 0.2;    // ...per unit of lock confidence
const SEG_VIB_RESISTANCE = 0.35;    // ...while the voice is in vibrato
// ...and again once the note is *settled* — held long enough to be an answer
// rather than a place the voice passed through.  A settled note is the one
// thing in this whole file we are genuinely sure about, and breaking it on
// thin evidence is what "it drifts off the note" felt like.
const SEG_SETTLED_RESISTANCE = 0.1;
// Short, because an articulation is a burst and vibrato is a stream.  Summing
// over a longer window gathers more of the burst but proportionally more of the
// stream too, and past ~70 ms vibrato overtakes real onsets outright.
const SEG_ONSET_DECAY_MS = 55;      // an articulation's evidence fades over this
// How much of this singer's measured sustain activity to add to the bar, and
// how far that may ever raise it.  Capped, because a bad measurement must not
// be able to make the exercise unresponsive — the worst a wrong profile can do
// is ask for a little more evidence than necessary.
const SEG_PROFILE_FLOOR_WEIGHT = 0.8;
const SEG_PROFILE_FLOOR_MAX = 0.5;
const SEG_RELEASE_TRIM_MS = 60;     // drop the slide *out* of a note before scoring it
const SEG_VIB_WINDOW_MS = 450;      // window the vibrato estimate is made over
const SEG_VIB_MIN_HZ = 3.5;         // slower than this is drift, not vibrato
const SEG_VIB_MAX_HZ = 9;           // faster is jitter
const SEG_VIB_MIN_CENTS = 12;       // narrower than this needs no allowance
const SEG_VIB_MAX_CENTS = 130;      // wider than this is not vibrato, it is two notes
const SEG_VIB_DEADBAND_CENTS = 4;   // ignore crossings this small when counting rate
const SEG_NOTE_MIN_SPAN_MS = 55;    // steady pitch this long is a note, however short
// --- settling: the difference between an answer and a search ---------------
//
// A student who does not yet hear the note hunts for it: the voice slides, and
// on the way it pauses — a tenth of a second here, two on the way past there.
// Every one of those pauses is a steady pitch, and the old segmenter called
// each of them a note.  The exercise then spent a reference slot on each, so a
// singer working out the interval had used up half the bar before they sang
// anything they meant.  That is the whole of "it moves too fast over the notes
// and never gives me a chance to hit them".
//
// Settling is the test that separates the two.  A note is *settled* when the
// singer has held it — not merely touched it — for long enough that it reads
// as a decision.  Only a settled note is an answer.  Everything shorter is
// still a note as far as the segmenter is concerned (it is reported, it can be
// scored, a singer who only ever stabs is not left with nothing), but the
// exercise will not move on for it.
//
// The threshold is a fraction of this singer's own pace, because "held" only
// means anything relative to how they are singing: half a second is a hold in
// a slow exercise and a whole note in a fast one.  The floor is what stops a
// wound-down pace from making everything count again.
const SEG_SETTLE_FRACTION = 0.5;
const SEG_SETTLE_MIN_MS = 190;
const SEG_SETTLE_MAX_MS = 620;
// --- departure: leaving a note means arriving at another -------------------
//
// Distance from the note is not evidence of having left it.  A singer sliding
// between two notes is far from both for the whole of the slide; so is one
// wobbling with doubt, or scooping, or letting a vowel change pull the pitch.
// Counting that distance as departure ended the note in the middle of the
// glide and invented a note out of the journey.
//
// What actually says a note is over is *arrival*: the voice has stopped
// somewhere else.  So departure only accrues while the last breath of pitch is
// itself coherent — a short window whose own spread is inside the tolerance.
// Mid-slide the window is wide and nothing accrues; the moment the singer
// lands, it collapses and the boundary follows within a frame or two.
const SEG_ARRIVE_WINDOW_MS = 100;
// ...but never more than a third of a note, or there is no window that fits
// inside one.  At a written 220 ms the steady part of a note slid into is
// barely longer than a fixed hundred-millisecond window, so the voice was
// never judged to have landed at all and a quick legato phrase went by with
// two of its four notes unread.
const SEG_ARRIVE_FRACTION = 0.33;
const SEG_ARRIVE_MIN_FRAMES = 3;
// How much of the tolerance the window may span and still count as landed.
// Twice, because a note in vibrato spans its full width twice over in a
// window this long while going nowhere at all.
const SEG_ARRIVE_SPREAD = 2;
// ...and how slowly it has to be moving.  A fifth of the speed a note change
// is taken at: below this the voice is settling, not travelling.
const SEG_ARRIVE_RATE_CPS = 700;
// How far a boundary may be moved back to where the singer actually began the
// note.  Not the whole arrival window: the voice is judged to have landed when
// that window is steady, which is up to a window later than the landing
// itself, and dating a note from the window's own start hands it the tail of
// the note before — on a real recording that cost a whole bar its alignment.
// Forty milliseconds is the part that is safely the new note.
const SEG_BACKDATE_MS = 40;
// Did the singer *begin* this note, or did the tracker find them elsewhere?
//
// This was asked of the level attack — dB of a 25 ms envelope over a 180 ms
// one — against a threshold, and it cannot be.  The attack is a *decaying*
// measurement: a real note start reads 5-16 dB on a recording of somebody
// actually singing, and it is still reading 5 dB two hundred milliseconds
// later.  So a boundary that falls anywhere in the tail of a genuine
// articulation inherits that number and calls itself an articulation too,
// which is how one sung note came to be read as three.  Setting the threshold
// from the voice's own sustain did not rescue it: the baseline needs a
// stretch of held note to measure, the exercise is over before enough of one
// has accumulated, and until then the threshold sits at its floor and calls
// everything deliberate.
//
// The question has a better answer, and a physical one.  A note cannot be
// started without the one before it being let go: a consonant, a breath, a
// glottal stop, a bow change all *release* first.  So the evidence is the
// release, which is a fall in level rather than a rise, and unlike the rise
// it cannot be manufactured by the tail of an earlier event.  Measured across
// the nine bars of a real session: at every boundary the singer actually made,
// the fast envelope fell 6.5-15 dB below the slow one; where the segmenter cut
// a note that the singer was still singing, the deepest it ever fell was 4.2.
const SEG_RELEASE_DB = -5;         // fast envelope this far under slow: the voice let go
const SEG_RELEASE_LOOK_MS = 220;   // how recently, for it to explain this note's start
const SEG_RESTART_DB = 0;          // ...and the level back to its own average: singing again
// A note change is a *move*, not a distance.
//
// This is the other half of the same mistake, and the more damaging one.  A
// singer who is not sure of the note does not hold a line: they scoop into it,
// sag off it, drift through a vowel, and come back.  Measured on the same
// recording, one sung note wanders 100-330 cents from end to end — several
// times the tolerance a note is allowed — so judging the boundary on how far
// the voice has gone cut every note at the top of its own scoop and again at
// the bottom of its own sag.
//
// What the wander cannot do is move *fast*.  Over that recording every
// interval the singer actually sang crossed 3500-18500 cents per second, and
// no within-note excursion ever exceeded 2800 — a clean separation, with
// nothing in between.  So distance is still what raises the question, and
// speed is what answers it: a large excursion taken slowly is one note, and a
// small one taken quickly is two.
const SEG_MOVE_RATE_CPS = 1500;    // the speed that separates an interval from a wander
const SEG_MOVE_SLOPE_MS = 50;      // window the speed is measured over
const SEG_MOVE_LOOK_MS = 200;      // how long a move stays the explanation for a boundary
const SEG_RECENT_MS = 400;         // frames kept for both of the above
// ...and the same question asked the slow way, for a singer who takes the
// interval slowly.  Speed cannot separate a semitone slid into over a tenth of
// a second from a voice sagging a semitone off its note and coming back: both
// travel at much the same rate.  What separates them is that the sag comes
// back and the step does not.  Measured on the recording, the voice never
// strayed outside its note's tolerance for more than 200 ms while still
// singing that note; a legato step, being a note of its own, stays away for
// the whole of its length — 217 ms for a very short one taken by portamento,
// and 370-500 ms for an ordinary one.  So a boundary is also earned by simply
// staying away, and the fast path above exists to reach the same verdict
// sooner when the singer moves at speed, rather than leaving the marker a
// fifth of a second behind every note.
const SEG_AWAY_MS = 150;
const SEG_ATTACK_SKIP_FRACTION = 0.35;  // ...of the note so far, when that is less
const SEG_PACE_MIN_MS = 180;
const SEG_PACE_BAND_LO = 0.5;     // how far under the written tempo a singer may honestly be
const SEG_PACE_BAND_HI = 2;       // ...and over
const SEG_PACE_MAX_MS = 1600;

/** Median of an array of numbers (copies; the caller's order is preserved). */
function medianOf(values) {
  if (!values.length) return null;
  const v = values.slice().sort((a, b) => a - b);
  return v[(v.length - 1) >> 1];
}

/** Value at a percentile of an already-sorted array. */
function percentileOf(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i];
}

const segClamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Segment a stream of pitch frames into sung notes.
 *
 * Exported for testing: pure state over a frame stream, so it can be driven
 * from synthesised singing without a microphone (see rea/tests/audio).
 *
 * `feed({ midi, onsetStrength, t, dt })` returns what happened this frame:
 *   ended   — the note that just finished: { midi, durMs, startT }.  Its pitch
 *             is measured over the note's *body*, with the attack and the slide
 *             out trimmed off, so a singer is scored on the note they sang.
 *   started — a new note began on this frame.
 *   pitch   — the open note's locked pitch, or null before it locks.
 *   locked  — the pitch has been held long enough to be trusted.  Nothing
 *             should be scored before this.
 *   rough   — best estimate regardless of lock, for the caller's stall guard.
 */
export function makeNoteSegmenter(opts) {
  const o = opts || {};
  // Seeded from the written tempo, then overtaken by what the singer does.
  //
  // Pace is measured between note *starts*, not from how long notes sound.
  // Sounding length confuses articulation with tempo: sing the same phrase
  // staccato and every note is short while the tempo has not changed at all.
  // Taking durations for tempo made a detached phrase look twice as fast as it
  // was, which shrank every threshold that scales with pace and left short
  // notes failing the test for being notes at all.
  let pace = segClamp(o.paceMs || 450, SEG_PACE_MIN_MS, SEG_PACE_MAX_MS);
  // The tempo the exercise asked for, which the measured one is only allowed
  // to bend.
  //
  // Every threshold here scales with pace, and pace is measured from the notes
  // those thresholds found — so it is a loop, and it runs away in both
  // directions.  Downwards: a note wrongly cut in three reports three short
  // durations, the thresholds shrink, and more notes are cut (on a real
  // recording a written 310 ms wound down to 180 inside one bar).  Upwards:
  // two notes wrongly merged report one long duration, the thresholds grow,
  // and more notes are merged (a written 220 ms wound up to 317).  From the
  // singer's side both are the exercise becoming unpredictable — the same
  // singing read differently depending on what it read a moment ago.
  //
  // A singer may honestly take a bar at half the written speed or at twice it;
  // this recording's are around 1.8 times.  Further than that is not the
  // singer, it is the loop, so the estimate is held inside a band around what
  // was actually asked for.
  const written = pace;
  const paceFrom = (measured) => segClamp(measured,
    Math.max(SEG_PACE_MIN_MS, written * SEG_PACE_BAND_LO),
    Math.min(SEG_PACE_MAX_MS, written * SEG_PACE_BAND_HI));
  // The singer's own measurements from the soundcheck, when there are any.
  // Both are advisory: absent, the defaults below apply and everything works.
  const profileVibratoCents = Math.max(0, o.vibratoCents || 0);
  const profileOnsetFloor = Math.max(0, o.onsetFloor || 0);
  const intervals = [];      // note-start to note-start
  const durations = [];      // fallback until two notes have been sung
  let lastNote = null;       // { startT, confident } of the note before this one

  let startT = null;
  let samples = [];          // { t, midi } after the attack window
  let centre = null;         // the locked pitch
  let locked = false;
  let lockedAt = 0;
  let settledAt = null;      // when the note became an answer rather than a search
  // Why the note now open began: "silence" is the singer starting to sing,
  // which is deliberate beyond argument, and "boundary" is everything else —
  // a boundary the evidence carried, which is as true of a new note as it is
  // of a pause on the way to one.  For those, the level decides (below).
  //
  // "release" is the singer having let the last note go before starting this
  // one, and "boundary" is the voice having moved somewhere else without
  // letting go — a legato interval.  Both are notes; only the first is
  // *articulated*, and the difference matters to the exercise, which will
  // believe a note the singer began without waiting to see it held.
  let openReason = "silence";

  // The last few hundred milliseconds, kept across note boundaries — which is
  // the point, since both questions below are about what the voice did on the
  // way *into* the note now being considered.
  const recent = [];         // { t, midi, attack }
  let releasedAt = null;     // when the voice last let go of whatever it was on

  /**
   * Did the singer let go of the note, near enough to now to explain a new one?
   *
   * A frame the tracker could not pitch at all counts: the voice stopping
   * outright is the deepest release there is, and this singer's gaps between
   * plainly detached notes ran 50-80 ms — far under any silence threshold, and
   * invisible without this.
   */
  const released = (t) => releasedAt != null && t - releasedAt <= SEG_RELEASE_LOOK_MS;

  /** Did the voice actually travel, or has it only wandered? */
  const moved = (t) => {
    for (let i = recent.length - 1; i >= 0; i--) {
      const a = recent[i];
      if (a.t < t - SEG_MOVE_LOOK_MS) break;
      if (a.midi == null) continue;
      for (let j = i - 1; j >= 0; j--) {
        const b = recent[j];
        if (a.t - b.t > SEG_MOVE_SLOPE_MS) break;
        if (b.midi == null) continue;
        const span = a.t - b.t;
        if (span < 20) continue;
        if ((Math.abs(a.midi - b.midi) * 100) / (span / 1000) >= SEG_MOVE_RATE_CPS) return true;
      }
    }
    return false;
  };
  let onsetEvidence = 0;     // decaying sum of articulation strength
  let departureMs = 0;       // time spent beyond what vibrato explains
  let awayMs = 0;            // ...uninterrupted, which is the slow half of `moved`
  let silentMs = 0;
  let lastVoicedT = null;
  let arrivedAt = null;      // when the voice last stopped travelling
  let rough = null;          // best pitch estimate even before the note locks
  let vib = { present: false, halfWidth: 0, rateHz: 0 };

  // --- timings, all derived from the singer's own pace ---------------------
  const attackSkipMs = () => segClamp(0.12 * pace, 45, 120);
  /**
   * How much of the start of this note to ignore when measuring its pitch.
   *
   * Bounded by a fraction of the note *so far*, not just by the pace.  A fixed
   * 60 ms skip is nothing in a held note and most of a staccato one: at 140 ms
   * it left 67 ms of body, three milliseconds under the threshold for counting
   * as a note at all — so the first note of a detached phrase was silently
   * dropped and every slot after it was scored against the wrong reference.
   * A singer articulating a short note does not spend as long arriving at it.
   */
  const skipMs = (t) => Math.min(attackSkipMs(), SEG_ATTACK_SKIP_FRACTION * Math.max(0, t - startT));
  /** The note's samples, with its attack excluded. */
  const body = (t) => {
    const from = startT + skipMs(t);
    const b = samples.filter((x) => x.t >= from);
    return b.length >= 3 ? b : samples;
  };
  const settleWindowMs = () => segClamp(0.5 * pace, 180, 420);
  const arriveWindowMs = () => segClamp(SEG_ARRIVE_FRACTION * pace, 60, SEG_ARRIVE_WINDOW_MS);
  // Locking says the pitch estimate can be trusted.  It is not permission to
  // move the marker on: that waits for the note to end — see `settleMs`, and
  // the slot policy in `_makeLiveCapture`.
  const lockMs = () => segClamp(0.32 * pace, 110, 400);
  // Anti-double-trigger only — deliberately capped well below a note length.
  // Its job is to stop a cluster of onsets, or a glide's worth of them, from
  // splitting one note; it is the *evidence* requirement that decides whether a
  // boundary is real.  Scaling it up with pace made the exercise sluggish
  // exactly when a singer changed tempo: after one slow note, a boundary could
  // not even be considered for 450 ms, so two quick notes went by before the
  // marker noticed the first had ended.
  const minSegmentMs = () => segClamp(0.35 * pace, 150, 320);
  const confirmMs = () => segClamp(0.26 * pace, 100, 240);
  // How much silence ends a note.  Generous, because it is not the only way a
  // note can end: a re-articulated repeat is caught by its onset, so the gap
  // does not have to be tight enough to catch one on its own.  What it does
  // have to survive is the voice: an unvoiced consonant, a quick breath, a
  // frame or two the tracker loses on a vowel change.  At the old 110 ms floor
  // any of those cut the note in half, which the exercise then read as the
  // singer having moved on.  A breath is around a tenth of a second, and by
  // the time it has been through a 2048-sample window it looks like rather
  // more, so the floor has to sit well clear of it.
  const gapMs = () => segClamp(0.35 * pace, 240, 400);
  /** How long a note must be held before it counts as an answer. */
  const settleMs = () =>
    segClamp(SEG_SETTLE_FRACTION * pace, SEG_SETTLE_MIN_MS, SEG_SETTLE_MAX_MS);

  /** Vibrato over the tail of the open note: how wide, and how fast. */
  const estimateVibrato = (t) => {
    const win = body(t).filter((x) => x.t >= t - SEG_VIB_WINDOW_MS);
    if (win.length < 6) return { present: false, halfWidth: 0, rateHz: 0 };
    const spanMs = win[win.length - 1].t - win[0].t;
    if (spanMs < 120) return { present: false, halfWidth: 0, rateHz: 0 };
    const mid = medianOf(win.map((x) => x.midi));
    const devs = win.map((x) => (x.midi - mid) * 100);
    const sorted = devs.slice().sort((a, b) => a - b);
    const halfWidth = (percentileOf(sorted, 0.9) - percentileOf(sorted, 0.1)) / 2;
    // Rate from sign changes, with a deadband so noise around the centre does
    // not read as a very fast wobble.
    let crossings = 0, last = 0;
    for (const d of devs) {
      const sign = d > SEG_VIB_DEADBAND_CENTS ? 1 : d < -SEG_VIB_DEADBAND_CENTS ? -1 : 0;
      if (sign !== 0) { if (last !== 0 && sign !== last) crossings++; last = sign; }
    }
    const rateHz = (crossings / 2) / (spanMs / 1000);
    const present = rateHz >= SEG_VIB_MIN_HZ && rateHz <= SEG_VIB_MAX_HZ &&
                    halfWidth >= SEG_VIB_MIN_CENTS && halfWidth <= SEG_VIB_MAX_CENTS;
    return { present, halfWidth, rateHz };
  };

  /** How far the voice may sit from the locked pitch and still be this note. */
  const tolerance = () => {
    // The floor is this singer's measured vibrato, so the first note of a bar
    // is judged by their voice rather than by an average of everyone's.  The
    // live estimate needs the better part of a note before it means anything,
    // and the first note is exactly where too tight a tolerance does its
    // damage — one wobble reads as a move, and the bar starts out misaligned.
    const base = profileVibratoCents > 0
      ? Math.min(SEG_TOL_MAX_CENTS, Math.max(SEG_TOL_BASE_CENTS, profileVibratoCents * 1.35 + SEG_TOL_VIB_MARGIN))
      : SEG_TOL_BASE_CENTS;
    if (!vib.present) return base;
    return Math.min(SEG_TOL_MAX_CENTS, Math.max(base, vib.halfWidth * 1.35 + SEG_TOL_VIB_MARGIN));
  };

  /** 0..1 — how much this note has earned the benefit of the doubt. */
  const lockConfidence = (t) => {
    if (!locked) return 0;
    return segClamp((t - lockedAt) / (2 * lockMs()), 0, 1);
  };

  /**
   * The note's pitch: the median of the part where the voice was actually on
   * the note.
   *
   * Trimming a fixed number of milliseconds off each end is not enough — a
   * legato slide into a note can run 120 ms, and whatever of it survives the
   * trim drags the median toward the note before.  So once the note has a
   * locked centre, the body is the samples sitting within tolerance of it: the
   * slide in and the slide out exclude themselves, at whatever speed the singer
   * took them.  A singer is scored on the note they sang, not on the way into
   * or out of it.
   */
  const bodyPitch = () => {
    if (!samples.length) return centre;
    const all = body(lastVoicedT != null ? lastVoicedT : samples[samples.length - 1].t);
    const last = all[all.length - 1].t;
    let use = all.filter((x) => x.t <= last - SEG_RELEASE_TRIM_MS);
    if (use.length < 3) use = all;
    if (centre != null) {
      const tol = tolerance();
      const onNote = use.filter((x) => Math.abs(x.midi - centre) * 100 <= tol);
      if (onNote.length >= 3) use = onNote;
    }
    return medianOf(use.map((x) => x.midi));
  };

  /**
   * Was that a sung note, or a glance across a pitch on the way somewhere else?
   *
   * Steadiness, not length.  Tying this to a duration threshold rejected
   * staccato outright — a deliberate short note is every bit as much a note as
   * a held one, and a singer detaching their notes was left with nothing
   * scored at all.  A hunting stab is unsteady, which is the thing worth
   * testing, and it stays unsteady however long it lasts.
   */
  const wasSung = () => {
    if (locked) return true;
    const b = body(lastVoicedT != null ? lastVoicedT : 0);
    if (b.length < 3) return false;
    const span = b[b.length - 1].t - b[0].t;
    if (span < SEG_NOTE_MIN_SPAN_MS) return false;
    const med = medianOf(b.map((x) => x.midi));
    const spread = medianOf(b.map((x) => Math.abs(x.midi - med) * 100));
    return spread <= tolerance();
  };

  const close = (t, cutAt) => {
    if (startT == null) return null;
    const wasLocked = locked;
    const wasSettled = settledAt != null;
    const confident = wasSung();
    const noteStart = startT;
    const midi = bodyPitch();
    const endAt = cutAt != null && cutAt > startT ? cutAt
                : (lastVoicedT != null ? lastVoicedT : t);
    const durMs = endAt - startT;
    const reason = openReason;
    startT = null; samples = []; centre = null; locked = false; rough = null;
    settledAt = null;
    onsetEvidence = 0; departureMs = 0; awayMs = 0;
    vib = { present: false, halfWidth: 0, rateHz: 0 };
    // A fragment that was never steady enough to be a note is not one: the
    // tail of a release, a click, half a frame of something.  Reporting it as
    // an ended note leaves every caller to re-derive whether to believe it.
    if (midi == null || !confident) return null;
    // Only a note the singer *meant* teaches us about their pace: one they
    // held, or one they began.  Every threshold here scales with pace, so
    // letting a fragment lower it is a feedback loop — shorter pace, shorter
    // thresholds, more fragments — and the exercise winds itself up until it
    // is racing.  A pause on the way to a note is the clearest case: it is
    // short by definition, and letting it set the tempo made the exercise
    // impatient with the very hunting it is supposed to wait through.
    if (confident && (wasSettled || reason === "silence" || reason === "release")) {
      lastNote = { startT: noteStart, confident: true };
      durations.push(durMs);
      if (durations.length > 4) durations.shift();
      // Until two notes have been sung there is no interval to measure, so the
      // first note's own length stands in — better than the written tempo, and
      // replaced by a real interval as soon as there is one.
      if (!intervals.length) {
        pace = paceFrom(medianOf(durations));
      }
    }
    // `settled` is what the exercise reads: this was a note the singer held,
    // not one they passed through on the way to it.  Only a settled note moves
    // the marker on — see `_makeLiveCapture`.
    return {
      midi, durMs, startT: noteStart, locked: wasLocked, confident,
      settled: wasSettled,
      // Deliberate: the singer began this note, rather than the segmenter
      // finding them somewhere new.  Starting to sing is beyond argument, and
      // so is a note the singer released the last one in order to start.  A
      // boundary carried by pitch alone is a legato interval — a real note,
      // but one the exercise is entitled to want held before it believes it.
      articulated: reason === "silence" || reason === "release",
    };
  };

  /**
   * Begin a note.
   *
   * `startAt` is when the singer began it, which is not the same as when we
   * became sure they had.  Deciding a pitch boundary takes the length of the
   * crossing plus the confirmation after it — well over a tenth of a second —
   * and charging all of that to the new note is not a rounding error: at a
   * quick tempo it is most of a note.  Worse, it is charged twice, because the
   * note before keeps that time as well, so its length is overstated, the pace
   * estimate rises, every threshold that scales with pace grows, and the next
   * boundary is later still.  A phrase of four notes came back as two that
   * way.  So the note starts where the voice stopped moving, and the frames
   * since then are its own.
   */
  const open = (t, reason, startAt) => {
    openReason = reason || "pitch";
    releasedAt = null;
    // The interval since the previous note began: this is the tempo, and it is
    // known here — at the new note's start — rather than at its end, so the
    // note being opened is already judged at the right pace.
    const from = startAt != null && startAt <= t ? startAt : t;
    if (lastNote && lastNote.confident) {
      const ioi = from - lastNote.startT;
      if (ioi > 0) {
        intervals.push(segClamp(ioi, SEG_PACE_MIN_MS, SEG_PACE_MAX_MS));
        if (intervals.length > 4) intervals.shift();
        pace = paceFrom(medianOf(intervals));
      }
    }
    startT = from; centre = null; locked = false; rough = null;
    // The frames since the singer began it belong to it.
    samples = recent.filter((x) => x.midi != null && x.t >= from)
                    .map((x) => ({ t: x.t, midi: x.midi }));
    settledAt = null;
    onsetEvidence = 0; departureMs = 0; awayMs = 0;
    vib = { present: false, halfWidth: 0, rateHz: 0 };
  };

  return {
    pitch: () => centre,
    paceMs: () => pace,
    settleMs,
    reset: () => {
      startT = null; samples = []; centre = null; locked = false; settledAt = null;
      onsetEvidence = 0; departureMs = 0; silentMs = 0; lastVoicedT = null;
      durations.length = 0;
    },

    feed(f) {
      const t = f.t;
      const dt = f.dt > 0 && f.dt < 500 ? f.dt : 0;
      const midi = f.midi;
      const strength = f.onsetStrength || 0;
      const out = {
        ended: null, started: false, pitch: centre, rough: null, open: startT != null,
        articulated: false, locked: false, settled: false, stable: false,
        heldMs: 0, vibrato: vib.present,
      };

      // Both boundary questions look backwards, so the history is kept for
      // every frame — including the ones with no pitch at all, which are the
      // clearest releases of the lot.
      const attackDb = f.onsetAttack || 0;
      recent.push({ t, midi, attack: attackDb });
      while (recent.length && recent[0].t < t - SEG_RECENT_MS) recent.shift();
      if (midi == null || attackDb <= SEG_RELEASE_DB) releasedAt = t;

      if (midi == null) {
        silentMs += dt;
        if (silentMs >= gapMs() && startT != null) out.ended = close(t);
        out.pitch = centre;
        out.open = startT != null;
        return out;
      }
      silentMs = 0;
      lastVoicedT = t;

      // --- accumulate the evidence for ending the open note ----------------
      // Sound after silence needs no argument: the singer has started.
      let begin = startT == null;
      let beginReason = "silence";
      if (!begin && released(t) && attackDb >= SEG_RESTART_DB &&
          t - startT >= minSegmentMs()) {
        // The singer let go and is singing again.  This is a boundary in its
        // own right, and not merely permission for one, because when a note is
        // repeated at its own pitch it is the *only* evidence there is: nothing
        // moves, and the spectrum of the same vowel on the same note barely
        // changes, so neither the pitch nor the flux has anything to report.
        // Waiting for the level to come back up is what separates the release
        // from the end of the phrase, where it never does.
        begin = true;
        beginReason = "release";
      }
      if (!begin) {
        const age = t - startT;
        const tol = tolerance();

        // Has the voice arrived, or is it still travelling?
        //
        // A voice in transit is far from the note it left and far from the one
        // it is going to, and for the whole of that journey it is also
        // *incoherent* — spread across the ground it is covering.  Both halves
        // of the evidence below depend on knowing which of the two it is
        // doing, so it is asked once, first.
        // Measured as the window's whole spread, not as a median deviation
        // from its middle.  Half the frames of a *steady climb* sit close to
        // its midpoint, so the median deviation of a ramp is about a quarter
        // of the ground it covers — a voice travelling four times faster than
        // the tolerance allows still read as having stopped.  That is how the
        // top of a swoop came to be missed: the exercise had already decided
        // the singer had landed, three times, on the way up.
        const arrWin = samples.filter((x) => x.t >= t - arriveWindowMs());
        let arrived = false;
        if (arrWin.length >= SEG_ARRIVE_MIN_FRAMES) {
          let lo = Infinity, hi = -Infinity;
          for (const x of arrWin) { if (x.midi < lo) lo = x.midi; if (x.midi > hi) hi = x.midi; }
          const first = arrWin[0], last = arrWin[arrWin.length - 1];
          const span = last.t - first.t;
          const rate = span > 0 ? (Math.abs(last.midi - first.midi) * 100) / (span / 1000) : 0;
          // Two questions, because neither alone is enough over a window this
          // short.  Spread alone lets a steady climb through — over fifty
          // milliseconds a voice crossing a note a second covers less ground
          // than a note in vibrato does standing still.  Rate alone lets a
          // wobble through: a voice that goes up and comes back ends where it
          // started, so its net rate is nothing at all.
          arrived = (hi - lo) * 100 <= tol * SEG_ARRIVE_SPREAD && rate <= SEG_ARRIVE_RATE_CPS;
        }
        // When the voice stopped, so that a boundary can be put where the note
        // began rather than where the evidence for it finished arriving.
        if (arrived) {
          if (arrivedAt == null) arrivedAt = Math.max(arrWin[0].t, t - SEG_BACKDATE_MS);
        } else arrivedAt = null;

        // Articulation evidence decays, so a burst smeared across two or three
        // frames adds up to one onset while two unrelated flickers a beat apart
        // do not.
        //
        onsetEvidence *= Math.exp(-(dt || 0) / SEG_ONSET_DECAY_MS);
        if (age >= minSegmentMs()) onsetEvidence += strength;

        // Pitch evidence: distance beyond what this note's own vibrato explains.
        //
        // The reference falls back to the running median, not to this frame's
        // own pitch.  Comparing the pitch against itself can never register a
        // move, so a note that never locked — a fast one, where there is barely
        // time to — could be left open indefinitely while the singer moved on
        // through two more.
        const ref = centre != null ? centre : (rough != null ? rough : midi);
        const away = Math.abs(midi - ref) * 100 - tol;
        // Distance only counts once the voice has stopped travelling: the
        // moment a singer lands, the window collapses and the boundary follows
        // within a frame or two, while mid-slide nothing accrues at all.
        // Away, *stopped*, and away from something that was really there.
        //
        // All three, and each rules out a different impostor.  A singer hunting
        // upwards is away from the note they started on for the whole climb,
        // but they are never anywhere — each plateau on the way resets this,
        // and only the pitch they finally stay on accumulates any of it.  And
        // a note the singer has not yet settled on cannot be left, because
        // there is nothing yet to leave: a voice scooping into a note is a
        // hundred cents from its own centre for a couple of hundred
        // milliseconds, which is indistinguishable from a step to the note next
        // door except in this — the step is taken from a note that was
        // established, and the scoop is the singer still arriving at one.
        // ...and far enough away to be somewhere else.  `away` is already the
        // distance beyond tolerance, so a single cent of it means the voice is
        // a hair outside its own wobble — which is a wobble, not an interval.
        // Twice the tolerance is the bar, because that is the smallest thing a
        // singer can mean: a semitone clears it, and a voice tiring off its
        // note by a third of one does not.
        // Measured from the note as a whole, not from the centre — which
        // follows.  The follow is there so that a scooped attack does not drag
        // the note's pitch, and it is bounded, but a voice drifting slowly
        // through a note pulls the centre along with it, and then the drift
        // coming *home* reads as a departure from where the voice has just
        // been.  A wander of a hundred and twenty cents was enough: half of it
        // moved the centre, and the other half then looked like leaving.  The
        // question is whether the singer has left the note they have been
        // singing, so it is asked of the whole of it.
        const held = samples.length >= 3 ? medianOf(samples.map((x) => x.midi)) : ref;
        const strayed = Math.abs(midi - held) * 100 - tol;
        if (strayed >= tol && arrived && settledAt != null) awayMs += dt || 0;
        else awayMs = 0;
        if (away > 0 && arrived) {
          // A bigger move is worth more per unit time than a marginal one.
          departureMs += (dt || 0) * segClamp(away / tol, 0.5, 2.5);
        } else if (away <= 0) {
          departureMs = Math.max(0, departureMs - (dt || 0) * 2);
        }

        const evidence = onsetEvidence + departureMs / confirmMs();
        // A firmly locked note demands more before it will be broken, and a
        // voice in vibrato more again.
        // ...plus whatever this voice and room throw off while merely holding a
        // note.  Measured in the soundcheck: a breathy voice or a live room
        // produces articulation-like evidence continuously, and asking for a
        // fixed amount above zero means asking too little of one singer and too
        // much of another.
        const needed = 1
          + SEG_LOCK_RESISTANCE * lockConfidence(t)
          + (settledAt != null ? SEG_SETTLED_RESISTANCE : 0)
          + (vib.present ? SEG_VIB_RESISTANCE : 0)
          + Math.min(SEG_PROFILE_FLOOR_MAX, profileOnsetFloor * SEG_PROFILE_FLOOR_WEIGHT);
        // ...and the evidence, however much of it there is, has to be
        // *explained*.  Flux and distance both accumulate through things that
        // are not boundaries at all — a vowel changing, a voice sagging off a
        // note and catching it again, a scoop cresting — and on a real singer
        // they accumulate constantly.  So the last question asked is the one
        // a listener would ask first: did the singer let go of this note, or
        // did they move off it?  If neither, they are still singing it, and
        // no amount of evidence that something happened makes it a new note.
        // A release is deliberately *not* one of the explanations here.  It has
        // its own boundary above, which waits for the level to come back up,
        // and that wait is the whole point: a note ends by decaying, so a
        // release is true throughout the decay, and letting it carry a
        // boundary here opened a new note inside the old one's dying away —
        // a phantom two hundred milliseconds long, made of a tail, a breath
        // and the first frames of whatever came next.
        if (evidence >= needed && age >= minSegmentMs() &&
            (moved(t) || awayMs >= SEG_AWAY_MS)) {
          begin = true;
          // Which cue carried it — because the exercise treats a note the
          // singer *began* differently from one the segmenter merely found
          // them at.  A legato slide sweeps every harmonic across the spectrum
          // and reads as strongly as a consonant does, so asking only whether
          // the articulation evidence cleared 1.0 called every slide
          // deliberate.  The release is what tells them apart.
          beginReason = "boundary";
        }
      }

      if (begin) {
        // The new note starts where the voice stopped, and the old one ends
        // there too — the crossing between them belongs to neither, and giving
        // it to both is what made every note read long.
        const from = beginReason === "boundary" && arrivedAt != null ? arrivedAt : t;
        out.ended = close(t, from);
        open(t, beginReason, from);
        out.started = true;
        arrivedAt = null;
      }

      samples.push({ t, midi });
      const winStart = t - settleWindowMs();
      const win = body(t).filter((x) => x.t >= winStart);
      if (win.length >= 3) {
        const span = win[win.length - 1].t - win[0].t;
        const med = medianOf(win.map((x) => x.midi));
        out.rough = med;
        rough = med;
        vib = estimateVibrato(t);
        const spread = medianOf(win.map((x) => Math.abs(x.midi - med) * 100));
        const tol = tolerance();
        if (span >= lockMs() && spread <= tol) {
          out.stable = true;
          if (!locked) { locked = true; lockedAt = t; centre = med; }
          else {
            // Bounded follow, and it tightens as the note establishes itself.
            // It has to follow at first — a scooped attack means the pitch at
            // the start of a note is not the note.  But a note the singer has
            // settled on is the one thing here we are sure of, and letting its
            // centre keep wandering blurs both the pitch it is finally scored
            // at and the question of whether the voice has left it.  So the
            // allowance shrinks to a quarter once the note is settled: enough
            // for drift, not enough to walk.
            const settledNow = settledAt != null;
            const lim = (SEG_FOLLOW_LIMIT_CENTS / 100) * (settledNow ? 0.25 : 1);
            const delta = segClamp(med - centre, -lim, lim);
            centre += delta * Math.min(1, (dt || 16) / (settledNow ? 420 : 260));
          }
          // Held, steadily, for long enough to be a decision rather than a
          // place the voice went past.  Both halves matter: the lock says the
          // pitch is steady, the elapsed time says it was held.  Measuring the
          // hold from the note's start rather than from the lock keeps this
          // reachable at speed — at a fast pace a note is barely longer than
          // the lock takes, and requiring a further hold on top of it would
          // mean nothing ever settled and the exercise never moved.
          if (settledAt == null && locked && t - startT >= settleMs()) settledAt = t;
        }
      }

      out.pitch = centre;
      out.open = startT != null;
      out.articulated = openReason === "silence" || openReason === "release";
      out.locked = locked;
      out.settled = settledAt != null;
      out.vibrato = vib.present;
      out.heldMs = t - startT;
      return out;
    },
  };
}

/** Median written duration of a bar's pitched notes, in ms — "how long is a
 *  note in this exercise", used to scale the capture's timing to the tempo.
 *  Median rather than mean so one long final note doesn't skew a bar of
 *  eighths. */
function medianNoteDurationMs(barSteps) {
  const d = ((barSteps && barSteps.steps) || [])
    .filter((s) => !s.isRest && s.midi != null)
    .map((s) => s.durationMs)
    .sort((a, b) => a - b);
  return d.length ? d[(d.length - 1) >> 1] : 0;
}

/**
 * Score one sung pitch against one reference pitch, on the shared 0-100 note
 * scale used everywhere in the app.
 *
 * `sungMidi` is the *fractional* tracked pitch, so the cents deviation is
 * real rather than quantised to a semitone.  An octave error is treated
 * leniently (it is the right pitch class in the wrong register), matching the
 * bar scorer in practiceScore.js — by how much is the student's difficulty
 * setting, as is the window the cents are judged in.
 */
function noteScoreFor(sungMidi, refMidi) {
  if (sungMidi == null || refMidi == null) return 0;
  const diff = sungMidi - refMidi;
  let score = centsToScore(diff * 100);
  if (Math.abs(diff) > 2) {
    // Fold to the nearest octave and score the residual, then discount it —
    // an exact octave lands on 70, the same as the bar scorer gives.
    const mod = Math.abs(diff) % 12;
    const folded = Math.min(mod, 12 - mod);
    const octave = tuning().octaveScore / 100;
    score = Math.max(score, Math.round(octave * centsToScore(folded * 100)));
  }
  return Math.max(0, Math.min(100, score));
}

/** One sung/reference chip for the per-note feedback rows. */
function noteCellHTML(p) {
  const cls = p.score >= 70 ? "good" : p.score >= 40 ? "ok" : "weak";
  const sung = p.sung != null ? midiToName(Math.round(p.sung)) : "—";
  const ref = p.ref != null ? midiToName(p.ref) : "—";
  return "<span class='sn-cell " + cls + "'>" + sung + "/" + ref + " <b>" + p.score + "</b></span>";
}

