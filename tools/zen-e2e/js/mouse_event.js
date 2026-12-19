// Error fallback for pointer positioning when WebDriver:PerformActions fails.
// Coordinates are relative to the top-level chrome window.
const [x, y] = arguments;
const utils = window.windowUtils;
if (!utils || !utils.sendMouseEvent) {
  return { ok: false, error: "windowUtils.sendMouseEvent unavailable" };
}
utils.sendMouseEvent("mousemove", x, y, 0, 0, 0, false, 0, 0);
return { ok: true };
