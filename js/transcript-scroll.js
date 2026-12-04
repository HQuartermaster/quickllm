/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    transcript-scroll.js
    Tracks the conversation bottom with frame-timed, fractional scrolling.
*/

const SCROLL_TIME_MS = 72;
const RESUME_DISTANCE = 48;

/*
    animateTranscript: Follow growing content while allowing the reader to scroll away.
*/
export function animateTranscript(viewport, content) {
  const reduced_motion = matchMedia("(prefers-reduced-motion: reduce)");
  let following = true;
  let position = viewport.scrollTop;
  let written = position;
  let frame;
  let previous_time;

  function bottom() {
    return Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  }

  function write() {
    viewport.scrollTop = Math.floor(position);
    written = viewport.scrollTop;
    // Scroll offsets can round to a pixel. Move only the fractional remainder in the compositor.
    const fraction = Math.max(0, position - written);
    content.style.transform = fraction ? "translate3d(0," + -fraction + "px,0)" : "";
  }

  function resetFrame() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = previous_time = undefined;
    content.style.transform = "";
  }

  function follow() {
    if (following && viewport.clientHeight) frame ??= requestAnimationFrame(step);
  }

  function step(now) {
    frame = undefined;
    syncScroll();
    if (!following || !viewport.clientHeight) return;
    const target = bottom();
    if (reduced_motion.matches || Math.abs(target - position) < .5 || position > target) {
      position = target;
      previous_time = undefined;
      write();
      return;
    }
    const elapsed = previous_time === undefined ? 16 : Math.min(now - previous_time, 48);
    previous_time = now;
    position += (target - position) * (1 - Math.exp(-elapsed / SCROLL_TIME_MS));
    write();
    follow();
  }

  function syncScroll() {
    const actual = viewport.scrollTop;
    if (!viewport.clientHeight || actual === written) return;
    const moving_down = actual > written;
    const clamped = following && written > bottom() && actual === bottom();
    position = written = actual;
    following = clamped || (moving_down && bottom() - actual < RESUME_DISTANCE);
    resetFrame();
  }

  viewport.addEventListener("scroll", () => {
    if (viewport.scrollTop === written) return;
    syncScroll();
    follow();
  }, { passive: true });

  function jumpToEnd() {
    resetFrame();
    following = true;
    position = bottom();
    write();
  }

  function resume() {
    resetFrame();
    following = true;
    position = written = viewport.scrollTop;
    follow();
  }

  return { follow, jumpToEnd, resume };
}
