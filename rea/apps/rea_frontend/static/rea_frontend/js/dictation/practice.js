/**
 * practice.js — a dictation, given to a student.
 *
 * How a classical dictation goes: the teacher gives the key, plays the piece
 * through once, then plays it phrase by phrase, each a few times, while the
 * students write; at the end the score is shown and they check their work.
 * This view is that, with the student at the controls: the key chord and the
 * opening notes, the whole piece, each phrase as often as they like (the
 * count is kept, because how many hearings it took is part of the
 * exercise), a speed control, and the score — hidden until they ask for it.
 *
 * The student writes their answer here too, on screen: an answer sheet with
 * the dictation's measures, keys and time signatures and its first note
 * given, written in with the same score editor the teacher used.  Checking
 * it marks every note right, half right (the right pitch held for the wrong
 * length), wrong or extra, and gives the answer a score — see `grade.js`.
 * The answer is kept in the browser, so leaving the page does not lose it.
 */

import * as S from "./score.js?v=185";
import { renderScore } from "./layout.js?v=185";
import { schedule } from "./playback.js?v=185";
import { DictationEditor } from "./editor.js?v=185";
import { answerSheet, gradeDictation } from "./grade.js?v=185";

const ANSWER_KEY = "rea.dictation.answer.";

const API = "/api/dictation-scores/";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export class DictationPractice {
  /**
   * @param {HTMLElement} host
   * @param {object} opts  { player: AudioPlayer, setStatus(msg) }
   */
  constructor(host, { player, setStatus = () => {} }) {
    this.host = host;
    this.player = player;
    this.setStatus = setStatus;
    this.data = null;
    this.score = null;
    this.plays = new Map();
    this.revealed = false;
    this.tempoScale = 1;
    this.current = null;
    this.playingPhrase = null;
  }

  async open(id) {
    this.stop();
    this.host.innerHTML = '<div class="dzp"><p class="dzp-loading">Loading the dictation…</p></div>';
    const res = await fetch(`${API}${id}/`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(res.status === 404 ? "This dictation is not available." : `The server said ${res.status}.`);
    this.data = await res.json();
    this.score = S.normalise(this.data.score && this.data.score.measures ? this.data.score : S.newScore());
    this.plays = new Map();
    this.revealed = false;
    this.current = null;
    this.result = null;
    this.mount();
    this.render();
    this.setStatus(this.data.title);
  }

  /**
   * The parts of the view that live as long as the dictation is open: the
   * controls above (redrawn as phrases are played), the answer sheet (an
   * editor, which must not be rebuilt under the student's cursor), and the
   * teacher's score below it.
   */
  mount() {
    this.host.innerHTML = "";
    const root = el("div", "dzp");
    this.top = el("div", "dzp-top");
    root.appendChild(this.top);

    const sheet = el("section", "dzp-answer");
    const head = el("div", "dzp-answer-head");
    head.appendChild(el("h3", "dzp-answer-title", "Your answer"));
    head.appendChild(el("p", "dzp-hint", "Press Write notes (or N), then type A–G or click the staff. 1–7 choose the note value, ↑ ↓ move a note."));
    sheet.appendChild(head);
    const toolbar = el("div", "ed-toolbar dz-toolbar");
    const body = el("div", "dzp-answer-body");
    const palette = el("div", "ed-panel dz-palette dzp-palette");
    const canvas = el("div", "dz-canvas dzp-canvas");
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "Your answer: the score you are writing");
    body.appendChild(palette);
    body.appendChild(canvas);
    const status = el("p", "ed-status dzp-status");
    sheet.appendChild(toolbar);
    sheet.appendChild(body);
    sheet.appendChild(status);
    const actions = el("div", "dzp-bar dzp-check");
    actions.appendChild(this.btn("Check my answer", "Mark what you have written against the dictation", () => this.check(), "dzp-primary"));
    actions.appendChild(this.btn("Start over", "Clear your answer and begin again", () => this.startOver(), "dzp-quiet"));
    sheet.appendChild(actions);
    this.resultHost = el("div", "dzp-result");
    sheet.appendChild(this.resultHost);
    root.appendChild(sheet);

    this.revealHost = el("div", "dzp-reveal");
    root.appendChild(this.revealHost);
    this.scoreHost = el("div", "dzp-score");
    this.scoreHost.hidden = true;
    root.appendChild(this.scoreHost);
    this.host.appendChild(root);

    // A fresh editor for each dictation: it listens on its own canvas, and an
    // old one whose canvas has left the page ignores the keyboard.
    if (this.editor) this.editor.stop();
    this.editor = new DictationEditor({
      mode: "student",
      dom: { palette, toolbar, canvas, status },
      player: this.player,
      onChange: (score) => this.keep(score),
    });
    if (this._resize) this._resize.disconnect();
    this._resize = new ResizeObserver(() => { if (canvas.isConnected) this.editor.renderScoreView(); });
    this._resize.observe(canvas);
    this.editor.loadAnswer(this.savedAnswer() || answerSheet(this.score));
    this.editor.status("Your answer is kept in this browser as you write.");
  }

  /** The answer this student was writing, if it still fits this dictation. */
  savedAnswer() {
    try {
      const raw = window.localStorage.getItem(ANSWER_KEY + this.data.id);
      if (!raw) return null;
      const saved = JSON.parse(raw);
      const fits = saved && saved.measures && saved.measures.length === this.score.measures.length
        && S.staves(saved).length === S.staves(this.score).length;
      return fits ? S.normalise(saved) : null;
    } catch (e) { return null; }
  }

  keep(score) {
    try { window.localStorage.setItem(ANSWER_KEY + this.data.id, JSON.stringify(score)); } catch (e) { /* private browsing */ }
    if (this.result) { this.result = null; this.renderResult(); }
  }

  startOver() {
    if (!window.confirm("Clear your answer and start again?")) return;
    try { window.localStorage.removeItem(ANSWER_KEY + this.data.id); } catch (e) { /* nothing kept */ }
    this.result = null;
    this.editor.loadAnswer(answerSheet(this.score));
    this.renderResult();
  }

  /** Mark the answer, show the marks on it, and open the score beside it. */
  check() {
    this.result = gradeDictation(this.score, this.editor.doc.score, { given: answerSheet(this.score) });
    this.editor.showMarks(this.result.marks);
    this.revealed = true;
    this.renderResult();
    this.render();
    this.setStatus(`Your dictation: ${this.result.score}%.`);
  }

  renderResult() {
    const host = this.resultHost;
    if (!host) return;
    host.innerHTML = "";
    const g = this.result;
    if (!g) return;
    const card = el("div", `dzp-result-card ${g.score >= 80 ? "is-good" : g.score >= 50 ? "is-ok" : "is-weak"}`);
    card.appendChild(el("div", "dzp-result-score", `${g.score}%`));
    const lines = el("div", "dzp-result-lines");
    lines.appendChild(el("div", "dzp-result-head", g.score >= 95 ? "Every note in place." : g.score >= 80 ? "Very close." : g.score >= 50 ? "A good part of it is right." : "Keep listening — play the phrases again."));
    const parts = [
      `${g.right} of ${g.total} notes right`,
      g.half ? `${g.half} with the right pitch but the wrong length` : "",
      g.wrong ? `${g.wrong} wrong pitch${g.wrong === 1 ? "" : "es"}` : "",
      g.missing ? `${g.missing} missing` : "",
      g.extra ? `${g.extra} extra` : "",
    ].filter(Boolean);
    // One span a part, so each is its own sentence to translate.
    const detail = el("div", "dzp-result-detail");
    parts.forEach((part, i) => {
      if (i) detail.appendChild(document.createTextNode(" · "));
      detail.appendChild(el("span", null, part));
    });
    lines.appendChild(detail);
    const legend = el("div", "dzp-legend");
    [["right", "right"], ["half", "right pitch, wrong length"], ["wrong", "wrong pitch"], ["extra", "not in the dictation"]]
      .forEach(([kind, text]) => {
        const item = el("span", `dzp-legend-item dzp-legend-${kind}`);
        item.appendChild(el("i"));
        item.appendChild(document.createTextNode(text));
        legend.appendChild(item);
      });
    lines.appendChild(legend);
    card.appendChild(lines);
    host.appendChild(card);
  }

  phrases() {
    return (this.data.phrases || []).filter((p) => S.phraseSpan(this.score, p));
  }

  render() {
    const d = this.data;
    const root = el("div", "dzp-top");
    const head = el("div", "dzp-head");
    const titles = el("div", "dzp-titles");
    titles.appendChild(el("h2", "dzp-title notranslate", d.title));
    const by = [d.composer, d.owner_name ? `set by ${d.owner_name}` : ""].filter(Boolean).join(" · ");
    if (by) titles.appendChild(el("p", "dzp-by", by));
    head.appendChild(titles);
    const [num, den] = S.timeAt(this.score, 0);
    head.appendChild(el("div", "dzp-meta", `${S.keyName(S.keyAt(this.score, 0))} · ${num}/${den} · ${this.score.parts.map((p) => p.name).join(", ")}`));
    root.appendChild(head);
    if (d.description) root.appendChild(el("p", "dzp-desc notranslate", d.description));

    // The orientation a teacher gives before a dictation.
    const before = el("div", "dzp-bar");
    before.appendChild(this.btn("Key chord", "The tonic chord of the key, to set the ear", () => this.playKeyChord()));
    before.appendChild(this.btn("First notes", "The opening notes of every part, together", () => this.playOpening()));
    before.appendChild(this.btn("Whole piece", "Play it all through, with its repeats", () => this.playAll(), "dzp-primary"));
    const speed = el("label", "dzp-speed");
    speed.appendChild(el("span", null, "Speed"));
    const slider = el("input");
    slider.type = "range";
    slider.min = 40;
    slider.max = 120;
    slider.step = 5;
    slider.value = String(Math.round(this.tempoScale * 100));
    const readout = el("span", "dzp-speed-val", `${slider.value}%`);
    slider.addEventListener("input", () => { this.tempoScale = Number(slider.value) / 100; readout.textContent = `${slider.value}%`; });
    speed.appendChild(slider);
    speed.appendChild(readout);
    before.appendChild(speed);
    before.appendChild(this.btn("Stop", "Stop playing", () => this.stop(), "dzp-quiet"));
    root.appendChild(before);

    const phrases = this.phrases();
    const list = el("ol", "dzp-phrases");
    if (!phrases.length) {
      root.appendChild(el("p", "dzp-hint", "This dictation has not been cut into phrases yet — play the whole piece."));
    }
    phrases.forEach((phrase, i) => {
      const span = S.phraseSpan(this.score, phrase);
      const item = el("li", `dzp-phrase${this.current === phrase.id ? " is-current" : ""}${this.playingPhrase === phrase.id ? " is-playing" : ""}`);
      const label = el("div", "dzp-phrase-label");
      label.appendChild(el("span", "dzp-phrase-num", String(i + 1)));
      label.appendChild(el("span", "dzp-phrase-name", phrase.name || `Phrase ${i + 1}`));
      if (this.revealed) label.appendChild(el("span", "dzp-phrase-where", `measures ${span.fromMeasure + 1}–${span.toMeasure + 1}`));
      item.appendChild(label);
      const count = this.plays.get(phrase.id) || 0;
      item.appendChild(el("span", "dzp-count", count ? `heard ${count}×` : "not heard yet"));
      item.appendChild(this.btn("Play", `Play phrase ${i + 1}`, () => this.playPhrase(phrase.id)));
      list.appendChild(item);
    });
    root.appendChild(list);
    if (phrases.length) {
      const next = el("div", "dzp-bar");
      next.appendChild(this.btn(this.current ? "Next phrase" : "First phrase", "Move on to the next phrase and play it", () => this.playNext(), "dzp-primary"));
      if (this.current) next.appendChild(this.btn("Again", "Play the current phrase again", () => this.playPhrase(this.current)));
      root.appendChild(next);
    }

    this.top.replaceWith(root);
    this.top = root;

    const reveal = this.revealHost;
    reveal.innerHTML = "";
    reveal.appendChild(this.btn(this.revealed ? "Hide the score" : "Show the score", this.revealed
      ? "Hide the score and keep listening" : "See the dictation as it is written",
    () => { this.revealed = !this.revealed; this.render(); }, this.revealed ? "" : "dzp-reveal-btn"));
    const scoreHost = this.scoreHost;
    scoreHost.hidden = !this.revealed;
    scoreHost.innerHTML = "";
    if (this.revealed) {
      // The box's inner width: clientWidth counts its padding.
      const width = Math.max(480, (scoreHost.clientWidth || this.host.clientWidth - 40) - 16);
      renderScore(scoreHost, this.score, {
        width,
        phrases: phrases.map((p, i) => Object.assign({ number: i + 1, selected: p.id === this.current }, p)),
      });
    }
  }

  btn(label, title, action, className = "") {
    const b = el("button", `btn dzp-btn ${className}`.trim(), label);
    b.type = "button";
    b.title = title;
    b.addEventListener("click", action);
    return b;
  }

  play(steps, onDone) {
    if (!steps.length) { this.setStatus("Nothing to play."); return; }
    this.player.play(steps, { onStep: (i) => { if (i < 0 && onDone) onDone(); } });
  }

  stop() {
    if (this.player) this.player.stop();
    this.playingPhrase = null;
  }

  playAll() {
    this.playingPhrase = null;
    this.play(schedule(this.score, { tempoScale: this.tempoScale }).steps);
    this.setStatus("The whole piece.");
  }

  playPhrase(id) {
    const phrase = this.phrases().find((p) => p.id === id);
    if (!phrase) return;
    const span = S.phraseSpan(this.score, phrase);
    this.current = id;
    this.playingPhrase = id;
    this.plays.set(id, (this.plays.get(id) || 0) + 1);
    this.render();
    this.play(schedule(this.score, { span, tempoScale: this.tempoScale }).steps, () => {
      this.playingPhrase = null;
      this.render();
    });
    const index = this.phrases().indexOf(phrase) + 1;
    this.setStatus(`Phrase ${index} of ${this.phrases().length}${this.plays.get(id) > 1 ? ` — ${this.plays.get(id)} times` : ""}.`);
  }

  playNext() {
    const phrases = this.phrases();
    if (!phrases.length) return;
    const at = phrases.findIndex((p) => p.id === this.current);
    const next = phrases[Math.min(phrases.length - 1, at + 1)];
    this.playPhrase(next.id);
  }

  /** The tonic triad of the opening key, in a middle register. */
  playKeyChord() {
    const fifths = S.keyAt(this.score, 0);
    const tonicPc = ((fifths * 7) % 12 + 12) % 12;
    const root = 60 + (tonicPc > 6 ? tonicPc - 12 : tonicPc);
    const steps = [0, 4, 7, 12].map((iv) => ({ midi: root + iv, startMs: 0, durationMs: 1400, volume: 70, isRest: false }));
    this.play(steps);
    this.setStatus(`${S.keyName(fifths)}.`);
  }

  /** The first sounding notes of every part, held together. */
  playOpening() {
    const first = new Map();
    S.allEvents(this.score).forEach((item) => {
      if (item.event.rest) return;
      const known = first.get(item.staffKey);
      if (!known || item.abs < known.abs) first.set(item.staffKey, item);
    });
    const steps = [];
    first.forEach((item) => item.event.pitches.forEach((p) => {
      steps.push({ midi: S.pitchMidi(p), startMs: 0, durationMs: 1400, volume: 74, isRest: false });
    }));
    this.play(steps);
    this.setStatus("The opening notes.");
  }
}
