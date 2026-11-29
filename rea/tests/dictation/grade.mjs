/**
 * Marking a student's dictation.
 *
 *   node rea/tests/dictation/grade.mjs
 *
 * Right pitch and rhythm is a whole mark, the right pitch held for the wrong
 * length half of one, a wrong or missing note nothing; a note the teacher did
 * not write counts against the answer.  Pitches are compared as they sound.
 */
import assert from "node:assert";

const S = await import("../../apps/rea_frontend/static/rea_frontend/js/dictation/score.js");
const G = await import("../../apps/rea_frontend/static/rea_frontend/js/dictation/grade.js");

let failures = 0;
function test(name, fn) {
  try { fn(); console.log("  ok   " + name); }
  catch (e) { failures += 1; console.log("  FAIL " + name + " — " + e.message); }
}

const p = (step, octave, alter = 0) => ({ step, octave, alter });
const key = (score) => S.staves(score)[0].key;
/** A one-staff score in 4/4 with these [pitch, dur] notes from the start. */
function melody(notes) {
  const score = S.newScore({ instruments: ["treble"], measures: 2, time: [4, 4] });
  let tick = 0;
  let mi = 0;
  notes.forEach(([pitch, dur]) => {
    S.writeNote(score, { mi, staffKey: key(score), voice: 0, tick }, { pitches: pitch ? [pitch] : null, dur });
    tick += S.eventTicks({ dur });
    if (tick >= 1920) { tick -= 1920; mi += 1; }
  });
  return score;
}

console.log("Dictation grading");

const TUNE = [[p("C", 4), "q"], [p("E", 4), "q"], [p("G", 4), "h"], [p("F", 4), "w"]];

test("the teacher's own score is all right", () => {
  const g = G.gradeDictation(melody(TUNE), melody(TUNE));
  assert.strictEqual(g.score, 100);
  assert.strictEqual(g.right, 4);
});

test("a wrong pitch scores nothing, a wrong length half", () => {
  const answer = melody([[p("C", 4), "q"], [p("D", 4), "q"], [p("G", 4), "q"], [null, "q"], [p("F", 4), "w"]]);
  const g = G.gradeDictation(melody(TUNE), answer);
  assert.deepStrictEqual([g.right, g.half, g.wrong, g.extra], [2, 1, 1, 0]);
  assert.strictEqual(g.score, Math.round((2.5 / 4) * 100));
});

test("an enharmonic spelling is the same answer", () => {
  const sharp = melody([[p("A", 4, 1), "w"]]);
  const flat = melody([[p("B", 4, -1), "w"]]);
  assert.strictEqual(G.gradeDictation(sharp, flat).score, 100);
});

test("notes the teacher did not write count against the answer", () => {
  const key1 = melody([[p("C", 4), "w"]]);
  const busy = melody([[p("C", 4), "h"], [p("D", 4), "h"]]);
  const g = G.gradeDictation(key1, busy);
  assert.deepStrictEqual([g.half, g.extra], [1, 1]);
  assert.strictEqual(g.score, 25);   // half a mark out of two
});

test("a tied note is one note, as long as its tie", () => {
  const score = S.newScore({ instruments: ["treble"], measures: 2, time: [4, 4] });
  // A breve's worth: written past the barline it is tied into measure 2.
  S.writeNote(score, { mi: 0, staffKey: key(score), voice: 0, tick: 960 }, { pitches: [p("G", 4)], dur: "w" });
  const notes = G.soundingNotes(score);
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].ticks, 1920);
});

test("the answer sheet keeps the music's frame and gives the first note", () => {
  const tune = melody(TUNE);
  S.setPickup(tune, 480);
  const sheet = G.answerSheet(tune);
  assert.strictEqual(sheet.measures.length, tune.measures.length);
  assert.strictEqual(S.measureTicks(sheet, 0), 480);
  const notes = G.soundingNotes(sheet);
  assert.strictEqual(notes.length, 1);
  assert.deepStrictEqual(notes[0].midis, [60]);
});

test("the note handed out on the sheet is not marked", () => {
  const tune = melody(TUNE);
  const g = G.gradeDictation(tune, G.answerSheet(tune), { given: G.answerSheet(tune) });
  assert.deepStrictEqual([g.total, g.right, g.missing], [3, 0, 3]);
});

console.log(failures ? `\n${failures} dictation grading test(s) FAILED` : "\nall dictation grading tests pass");
process.exitCode = failures ? 1 : 0;
