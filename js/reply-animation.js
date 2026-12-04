/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    reply-animation.js
    Paces streaming text updates and limits Markdown redraws.
*/

const PAINT_INTERVAL_MS = 32;
const CATCH_UP_MS = 150;
const FINISH_MS = 180;

/*
    animateReply: Reveal buffered text in small batches with a bounded final catch-up.
*/
export function animateReply(turn, paint) {
  const reduced_motion = matchMedia("(prefers-reduced-motion: reduce)");
  let frame;
  let last_paint = -Infinity;
  let deadline;
  let finish_timer;
  let resolve_finish;

  function redraw() {
    frame ??= requestAnimationFrame(step);
  }

  function step(now) {
    frame = undefined;
    const elapsed = now - last_paint;
    if (elapsed < PAINT_INTERVAL_MS && (deadline === undefined || now < deadline)) {
      redraw();
      return;
    }
    const time = Number.isFinite(elapsed) ? Math.min(PAINT_INTERVAL_MS * 2, elapsed) : PAINT_INTERVAL_MS;
    const text = turn.text;
    if (!text.startsWith(turn.display_text)) turn.display_text = "";
    const shown = turn.display_text.length;
    const window_ms = deadline === undefined ? CATCH_UP_MS : Math.max(1, deadline - now);
    const paced = Math.ceil((text.length - shown) * time / window_ms);
    const count = Math.max(1, deadline === undefined ? Math.min(64, paced) : paced);
    let end = reduced_motion.matches ? text.length : Math.min(text.length, shown + count);
    // Keep a UTF-16 surrogate pair together across reveal frames.
    const last_char = text.charCodeAt(end - 1);
    if (end < text.length && last_char >= 0xd800 && last_char <= 0xdbff) end++;
    turn.display_text = text.slice(0, end);
    last_paint = now;
    paint();
    if (turn.display_text !== text) redraw();
    else if (resolve_finish) complete();
  }

  function complete() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(finish_timer);
    frame = undefined;
    if (turn.display_text !== turn.text) {
      turn.display_text = turn.text;
      paint();
    }
    const finished = resolve_finish;
    resolve_finish = undefined;
    finished?.();
  }

  function finish() {
    if (turn.display_text === turn.text) {
      complete();
      return Promise.resolve();
    }
    deadline = performance.now() + FINISH_MS;
    return new Promise((resolve) => {
      resolve_finish = resolve;
      finish_timer = setTimeout(complete, FINISH_MS);
      redraw();
    });
  }

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(finish_timer);
    frame = undefined;
  }

  return { redraw, finish, cancel };
}
