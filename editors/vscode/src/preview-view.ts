/**
 * The preview page's zoom, pan and key logic as plain JavaScript text. The page embeds this source, and the
 * unit tests evaluate the same text in Node, so what is tested is what ships. Nothing here touches the DOM.
 */
export const VIEW_JS = `
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;
const ZOOM_STEP = 1.25;
const KEY_SCROLL = 48;
const KEY_SCROLL_FAST = 192;

function clampZoom(z) {
  if (typeof z !== "number" || isNaN(z)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

function stepZoom(z, dir) {
  const next = dir > 0 ? z * ZOOM_STEP : z / ZOOM_STEP;
  return clampZoom(Math.round(next * 1000) / 1000);
}

function wheelZoom(z, deltaY) {
  return clampZoom(z * Math.exp(-deltaY * 0.002));
}

function fitZoom(viewW, viewH, w, h, margin) {
  if (!(w > 0 && h > 0)) return 1;
  const availW = Math.max(1, viewW - 2 * margin);
  const availH = Math.max(1, viewH - 2 * margin);
  return clampZoom(Math.min(availW / w, availH / h));
}

function anchoredScroll(scroll, pointer, oldZoom, newZoom) {
  return Math.max(0, Math.round((scroll + pointer) * (newZoom / oldZoom) - pointer));
}

function keyAction(e) {
  if (e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (mod) {
    if (e.key === "+" || e.key === "=") return { type: "zoom", dir: 1 };
    if (e.key === "-" || e.key === "_") return { type: "zoom", dir: -1 };
    if (e.key === "0") return { type: "actual" };
    return null;
  }
  if (e.key === "f" || e.key === "F") return { type: "fit" };
  const step = e.shiftKey ? KEY_SCROLL_FAST : KEY_SCROLL;
  if (e.key === "ArrowLeft") return { type: "scroll", dx: -step, dy: 0 };
  if (e.key === "ArrowRight") return { type: "scroll", dx: step, dy: 0 };
  if (e.key === "ArrowUp") return { type: "scroll", dx: 0, dy: -step };
  if (e.key === "ArrowDown") return { type: "scroll", dx: 0, dy: step };
  return null;
}

function sameAction(a, b) {
  return !!a && !!b && a.type === b.type && a.dir === b.dir;
}

function formatZoom(z) {
  return Math.round(z * 100) + "%";
}

function cleanView(v) {
  if (!v || typeof v !== "object") return null;
  const mode = v.mode === "manual" ? "manual" : "fit";
  const num = (n) => (typeof n === "number" && isFinite(n) ? n : 0);
  return { mode, zoom: clampZoom(num(v.zoom) || 1), x: Math.max(0, num(v.x)), y: Math.max(0, num(v.y)) };
}
`;

/** The names the page and the tests take from VIEW_JS. */
export const VIEW_EXPORTS = "{ ZOOM_MIN, ZOOM_MAX, clampZoom, stepZoom, wheelZoom, fitZoom, anchoredScroll, keyAction, sameAction, formatZoom, cleanView }";
