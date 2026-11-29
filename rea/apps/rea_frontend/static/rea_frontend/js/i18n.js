/**
 * i18n.js — the interface in the student's language.
 *
 * REA is written in English, and its text is spread over every module that
 * draws something: a button label here, a feedback sentence there.  Threading
 * a `t()` call through all of them would touch every line that says anything,
 * and every new line would have to remember it.  So translation happens where
 * the text arrives instead: the page is watched, and every piece of interface
 * text — a text node, a `title`, a `placeholder`, an `aria-label` — that is a
 * known English string is replaced by its translation as it appears.  Code
 * keeps writing English; the student reads Croatian, German, Spanish or
 * French.
 *
 * What is never touched: music (anything inside an `<svg>`), what a person
 * typed (inputs, text areas, editable text), and anything marked
 * `.notranslate` — titles and descriptions a teacher wrote.
 *
 * Note names stay C D E F G A B in every language: one set of names
 * everywhere, with no national convention (no H, no Do-Re-Mi).
 *
 * The dictionaries are in `i18n/strings.js`: exact strings, and a few
 * patterns for sentences built around a number or a name.
 */

import { LANGUAGES, STRINGS, PATTERNS } from "./i18n/strings.js?v=185";

const KEY = "rea.lang";
const ATTRS = ["title", "placeholder", "aria-label"];
const SKIP = "script, style, textarea, input, svg, [contenteditable=''], [contenteditable='true'], .notranslate, [data-no-i18n]";
const INDEX = { hr: 0, de: 1, es: 2, fr: 3 };

let lang = "en";
const original = new WeakMap();      // text node -> the English it was given
const produced = new WeakMap();      // text node -> what we last wrote into it

export function getLang() { return lang; }

function pick() {
  try {
    const saved = window.localStorage.getItem(KEY);
    if (saved && (saved === "en" || saved in INDEX)) return saved;
  } catch (e) { /* private browsing */ }
  const nav = ((navigator.languages && navigator.languages[0]) || navigator.language || "en").slice(0, 2).toLowerCase();
  return nav in INDEX ? nav : "en";
}

/** The translation of one English string, or null when there is none. */
export function translate(text) {
  if (lang === "en" || !text) return null;
  const i = INDEX[lang];
  const exact = STRINGS[text];
  if (exact && exact[i]) return exact[i];
  // The same string with its punctuation, or an ellipsis, said apart.
  const m = /^(.*?)([.…:!?]+)$/.exec(text);
  if (m) {
    const core = STRINGS[m[1]];
    if (core && core[i]) return core[i] + m[2];
  }
  // A numbered title ("3. Guessing") is its number and its name.
  const numbered = /^(\d+\.\s+)(.+)$/.exec(text);
  if (numbered) {
    const name = translate(numbered[2]);
    if (name != null) return numbered[1] + name;
  }
  // A label of parts ("Octave · Diatonic"): each part on its own, numbers
  // and names left as they are.
  if (text.includes(" · ")) {
    let any = false;
    const parts = text.split(" · ").map((part) => {
      const done = translate(part);
      if (done != null) { any = true; return done; }
      return part;
    });
    if (any) return parts.join(" · ");
  }
  for (const [re, forms] of PATTERNS) {
    const hit = re.exec(text);
    if (hit && forms[i]) {
      return forms[i].replace(/\$(\d)/g, (_, n) => {
        const part = hit[Number(n)] || "";
        // A captured word may itself be translatable ("Major", "Thirds").
        const inner = STRINGS[part];
        return inner && inner[i] ? inner[i] : part;
      });
    }
  }
  // Several sentences: each on its own, so a message made of a fixed part
  // and a changing one is still translated where it can be.
  const sentences = text.split(/(?<=[.?!])\s+(?=[A-Z<])/);
  if (sentences.length > 1) {
    let any = false;
    const out = sentences.map((part) => {
      const done = translate(part);
      if (done != null) { any = true; return done; }
      return part;
    });
    if (any) return out.join(" ");
  }
  return null;
}

/** `t("Start")` for code that wants a translation in hand. */
export function t(text) {
  return translate(text) || text;
}

function skipped(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  return !el || !!el.closest(SKIP);
}

function doText(node) {
  if (skipped(node)) return;
  const value = node.nodeValue;
  if (produced.get(node) === value) return;          // our own write
  original.set(node, value);
  if (lang === "en") return;
  const lead = value.match(/^\s*/)[0];
  const trail = value.match(/\s*$/)[0];
  const core = value.trim();
  if (!core || !/[A-Za-z]/.test(core)) return;
  // A word that means two things ("Perfect": a verdict, an interval) is
  // told apart by the element it sits in: `data-i18n-ctx="verdict"`.
  const holder = node.parentElement && node.parentElement.closest("[data-i18n-ctx]");
  const done = (holder && translate(holder.dataset.i18nCtx + ":" + core)) || translate(core);
  if (done == null) return;
  const next = lead + done + trail;
  produced.set(node, next);
  node.nodeValue = next;
}

const INLINE = new Set(["B", "STRONG", "EM", "I", "KBD"]);
const rich = new WeakMap();          // element -> { src, out } for whole-sentence swaps

/**
 * A sentence with a bold word in it ("Press <b>Start</b> for the whole
 * set…") is several text nodes, and its pieces translated one by one would
 * not make a sentence in any language.  So an element holding only text and
 * inline emphasis is looked up whole, markup included, and replaced whole.
 */
function doRich(el) {
  if (!el.firstElementChild || el.closest(SKIP)) return false;
  for (const child of el.children) {
    if (!INLINE.has(child.tagName) || child.firstElementChild || child.attributes.length) return false;
  }
  const html = el.innerHTML;
  const known = rich.get(el);
  if (known && known.out === html) return true;      // our own write
  if (lang === "en") { rich.delete(el); return false; }
  const done = translate(html.replace(/\s+/g, " ").trim());
  if (done == null) return false;
  rich.set(el, { src: html, out: done });
  el.innerHTML = done;
  rich.get(el).out = el.innerHTML;
  // The pieces are already in the new language; leave them be.
  const it = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let n = it.nextNode();
  while (n) { produced.set(n, n.nodeValue); original.set(n, null); n = it.nextNode(); }
  return true;
}

function doAttrs(el) {
  if (el.closest(SKIP) && !el.matches("input, textarea")) return;
  ATTRS.forEach((name) => {
    if (!el.hasAttribute(name)) return;
    const value = el.getAttribute(name);
    const mine = el.dataset[`i18nOut${name.replace("-", "")}`];
    if (mine === value) return;
    el.dataset[`i18nSrc${name.replace("-", "")}`] = value;
    if (lang === "en") return;
    const done = translate(value.trim());
    if (done == null) return;
    el.dataset[`i18nOut${name.replace("-", "")}`] = done;
    el.setAttribute(name, done);
  });
}

function walk(root) {
  if (!root) return;
  if (root.nodeType === 3) { doText(root); return; }
  if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
  if (root.nodeType === 1) {
    if (root.matches("svg, script, style")) return;
    doAttrs(root);
    doRich(root);
  }
  const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n.nodeType === 1 && n.matches("svg, script, style") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let n = it.nextNode();
  while (n) {
    if (n.nodeType === 3) doText(n); else { doAttrs(n); doRich(n); }
    n = it.nextNode();
  }
}

/** Put every translated string back to the English it came from. */
function restore() {
  const it = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let n = it.nextNode();
  while (n) {
    if (n.nodeType === 1 && rich.has(n)) {
      const r = rich.get(n);
      rich.delete(n);
      if (n.innerHTML === r.out) n.innerHTML = r.src;
    }
    if (n.nodeType === 3) {
      const src = original.get(n);
      if (src != null && n.nodeValue === produced.get(n)) { produced.delete(n); n.nodeValue = src; }
    } else {
      ATTRS.forEach((name) => {
        const k = name.replace("-", "");
        const src = n.dataset && n.dataset[`i18nSrc${k}`];
        if (src != null && n.getAttribute(name) === n.dataset[`i18nOut${k}`]) {
          n.setAttribute(name, src);
          delete n.dataset[`i18nOut${k}`];
        }
      });
    }
    n = it.nextNode();
  }
}

/** Switch language: everything on the page now, and everything from now on. */
export function setLang(next) {
  if (next !== "en" && !(next in INDEX)) return;
  try { window.localStorage.setItem(KEY, next); } catch (e) { /* not kept */ }
  restore();
  lang = next;
  document.documentElement.lang = next;
  walk(document.body);
  document.title = translate(englishTitle) || englishTitle;
  document.querySelectorAll(".lang-select").forEach((s) => { s.value = next; });
  window.dispatchEvent(new CustomEvent("rea:lang", { detail: next }));
}

/** The language picker, wherever a page leaves a `.lang-slot` for one. */
function mountPickers() {
  document.querySelectorAll(".lang-slot").forEach((slot) => {
    if (slot.querySelector("select")) return;
    const select = document.createElement("select");
    select.className = "lang-select notranslate";
    select.setAttribute("aria-label", "Language");
    LANGUAGES.forEach(([code, name]) => {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = name;
      select.appendChild(option);
    });
    select.value = lang;
    select.addEventListener("change", () => setLang(select.value));
    slot.appendChild(select);
  });
}

let englishTitle = "";

function start() {
  englishTitle = document.title;
  lang = pick();
  document.documentElement.lang = lang;
  mountPickers();
  walk(document.body);
  if (lang !== "en") document.title = translate(document.title) || document.title;
  new MutationObserver((records) => {
    records.forEach((r) => {
      if (r.type === "characterData") doText(r.target);
      else if (r.type === "attributes") doAttrs(r.target);
      else {
        if (r.target.nodeType === 1 && doRich(r.target)) return;
        r.addedNodes.forEach((n) => walk(n));
      }
    });
    mountPickers();
  }).observe(document.body, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ATTRS,
  });
}

if (document.body) start();
else document.addEventListener("DOMContentLoaded", start);
