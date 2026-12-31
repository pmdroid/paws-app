const motion = matchMedia("(prefers-reduced-motion: no-preference)");
const poster = document.querySelector<HTMLElement>(".hero")!;
const strip = document.querySelector<HTMLElement>(".tools")!;
const accents = document.querySelectorAll<HTMLElement>("h2, .step, .sticker");
let frame = 0;

function progress(element: HTMLElement, amount: number) {
  const value = Math.min(1, Math.max(0, amount)).toFixed(3);
  if (element.style.getPropertyValue("--progress") !== value) {
    element.style.setProperty("--progress", value);
  }
}

function paint() {
  frame = 0;
  const height = window.innerHeight;
  const travel = Math.min(360, height * 0.42);
  const distance = poster.offsetHeight;
  const stripTop = strip.offsetTop;
  const positions = Array.from(accents, (element) => element.getBoundingClientRect().top);
  progress(poster, window.scrollY / distance);
  progress(strip, window.scrollY / stripTop);
  accents.forEach((element, i) => progress(element, (height - positions[i]) / travel));
}

function requestPaint() {
  if (!frame) frame = requestAnimationFrame(paint);
}

const resize = new ResizeObserver(requestPaint);
function syncMotion() {
  if (motion.matches) {
    window.addEventListener("scroll", requestPaint, { passive: true });
    window.addEventListener("resize", requestPaint);
    resize.observe(document.body);
    requestPaint();
  } else {
    window.removeEventListener("scroll", requestPaint);
    window.removeEventListener("resize", requestPaint);
    resize.disconnect();
    cancelAnimationFrame(frame);
    frame = 0;
    for (const element of [poster, strip, ...accents]) element.style.removeProperty("--progress");
  }
}

motion.addEventListener("change", syncMotion);
syncMotion();
