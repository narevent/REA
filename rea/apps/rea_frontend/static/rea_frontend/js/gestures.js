/**
 * gestures.js — panels that move under a finger.
 *
 * On a phone or a tablet a panel that can only be opened and closed with a
 * button feels like a page of a document; one that follows the finger and
 * settles where it is let go feels like an object.  Two gestures cover what
 * this app needs:
 *
 *   dragToDismiss(panel, …)  a sheet that is pulled away (down, or up for a
 *                            drawer at the top) and springs back if it was
 *                            not pulled far enough
 *   swipe(area, …)           a horizontal flick, for moving between things
 *
 * Both listen to touch and pen only: a mouse already has buttons and a
 * scroll wheel, and a click-drag on a desktop is usually a text selection.
 */

const INTERACTIVE = "input, select, textarea, button, a, [contenteditable], .notation svg, .instrument-panel, .answer-staff, .dz-canvas, .acc-hint";

function isFinger(e) {
  return e.pointerType === "touch" || e.pointerType === "pen";
}

/**
 * Let `panel` be dragged away to close it.
 *
 * @param {HTMLElement} panel   what moves
 * @param {object} opts
 * @param {function} opts.onClose     called when it was pulled far enough
 * @param {"down"|"up"} [opts.direction="down"]
 * @param {HTMLElement} [opts.handle] where a drag may start (default: the
 *   panel, but only while its own scroll is at the top, so a list inside can
 *   still be scrolled)
 * @param {HTMLElement} [opts.scroller] the scrolling element inside the panel
 */
export function dragToDismiss(panel, { onClose, direction = "down", handle = null, scroller = null } = {}) {
  const sign = direction === "down" ? 1 : -1;
  let start = null;
  const begin = (e) => {
    if (!isFinger(e)) return;
    const fromHandle = handle && handle.contains(e.target);
    if (!fromHandle) {
      if (handle && !panel.contains(e.target)) return;
      if (e.target.closest && e.target.closest("input, select, textarea")) return;
      const box = scroller || panel;
      if (sign > 0 && box.scrollTop > 0) return;
    }
    start = { y: e.clientY, t: performance.now(), moved: 0, id: e.pointerId };
  };
  const move = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dy = (e.clientY - start.y) * sign;
    if (dy <= 0) { panel.style.transform = ""; start.moved = 0; return; }
    start.moved = dy;
    panel.style.transition = "none";
    // A little resistance, so it reads as being pulled.
    panel.style.transform = `translateY(${sign * dy * 0.9}px)`;
  };
  const end = (e) => {
    if (!start || (e && e.pointerId !== start.id)) return;
    const { moved, t } = start;
    start = null;
    const fast = moved > 30 && moved / Math.max(1, performance.now() - t) > 0.6;
    panel.style.transition = "";
    if (moved > Math.min(140, panel.offsetHeight * 0.3) || fast) {
      panel.style.transform = `translateY(${sign * Math.max(panel.offsetHeight, 200)}px)`;
      setTimeout(() => { panel.style.transform = ""; onClose(); }, 180);
    } else {
      panel.style.transform = "";
    }
  };
  panel.addEventListener("pointerdown", begin);
  window.addEventListener("pointermove", move, { passive: true });
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

/**
 * A horizontal flick across `area`: `onLeft` when the finger travels left
 * (show what comes next), `onRight` when it travels right.  A gesture that is
 * mostly vertical is a scroll and is left alone, as is one that starts on a
 * control or on the music, which have their own uses for a finger.
 */
export function swipe(area, { onLeft = null, onRight = null, threshold = 70 } = {}) {
  let start = null;
  area.addEventListener("pointerdown", (e) => {
    if (!isFinger(e)) return;
    if (e.target.closest && e.target.closest(INTERACTIVE)) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    start = null;
    if (Math.abs(dx) < threshold || Math.abs(dy) > Math.abs(dx) * 0.6) return;
    if (dx < 0 && onLeft) onLeft();
    if (dx > 0 && onRight) onRight();
  };
  area.addEventListener("pointerup", end);
  area.addEventListener("pointercancel", () => { start = null; });
}
