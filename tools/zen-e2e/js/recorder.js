// Embedded single-flight drawSnapshot recorder for Marionette chrome context.
// Invoked with action:
//   - "start" (async): [action, { selector, framesDir, bgColor }, resolve]
//   - "mark"  (sync):  [action, phase]
//   - "stop"  (async): [action, null, resolve]
const action = arguments[0];
const arg = arguments[1];
const resolve = arguments[2];

if (action === "mark") {
  if (window.__zenE2ERecorder) {
    window.__zenE2ERecorder.phase = String(arg || "");
    return true;
  }
  return false;
}

if (action === "stop") {
  (async () => {
    try {
      if (!window.__zenE2ERecorder) {
        resolve({ ok: false, error: "recorder not started", frames: [] });
        return;
      }
      const res = await window.__zenE2ERecorder.stop();
      delete window.__zenE2ERecorder;
      resolve({
        ok: !res.captureError,
        error: res.captureError || "",
        frames: res.frames || [],
      });
    } catch (err) {
      resolve({
        ok: false,
        error: String(err && err.stack ? err.stack : err),
        frames: [],
      });
    }
  })();
  return;
}

if (action === "start") {
  const { selector, framesDir, bgColor } = arg;
  (async () => {
    try {
      if (window.__zenE2ERecorder && !window.__zenE2ERecorder.stopped) {
        await window.__zenE2ERecorder.stop();
      }
      await IOUtils.makeDirectory(framesDir, { createAncestors: true });

      const startTime = performance.now();
      const state = {
        selector,
        framesDir,
        bgColor: bgColor || "rgba(0,0,0,0)",
        phase: "init",
        stopped: false,
        rafId: null,
        inflight: null,
        index: 0,
        frames: [],
        pendingWrites: [],
        captureError: null,
      };

      const captureOnce = async () => {
        if (state.stopped) return;
        const el = document.querySelector(state.selector);
        if (!el) {
          state.captureError = "target element disappeared: " + state.selector;
          state.stopped = true;
          return;
        }
        const rect = el.getBoundingClientRect();
        const scale = window.devicePixelRatio || 1;
        if (!(rect.width > 0 && rect.height > 0 && Number.isFinite(scale) && scale > 0)) {
          return;
        }
        const wg = window.browsingContext && window.browsingContext.currentWindowGlobal;
        if (!wg || !wg.drawSnapshot) {
          throw new Error("browsingContext.currentWindowGlobal.drawSnapshot unavailable");
        }

        const domRect = new DOMRect(rect.x, rect.y, rect.width, rect.height);
        const tMs = Math.round(performance.now() - startTime);
        const phase = state.phase;
        const bitmap = await wg.drawSnapshot(domRect, scale, state.bgColor);
        try {
          if (state.stopped) return;
          const w = Math.max(1, bitmap.width);
          const h = Math.max(1, bitmap.height);
          const canvas = new OffscreenCanvas(w, h);
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("OffscreenCanvas 2d context unavailable");
          ctx.drawImage(bitmap, 0, 0);
          const blob = await canvas.convertToBlob({ type: "image/png" });
          if (state.stopped) return;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (state.stopped) return;
          const fileName = "frame-" + String(state.index++).padStart(4, "0") + ".png";
          const filePath = PathUtils.join(state.framesDir, fileName);
          const writePromise = IOUtils.write(filePath, bytes);
          state.pendingWrites.push(writePromise);
          state.frames.push({ file: filePath, tMs, phase });
          await writePromise;
        } finally {
          if (bitmap && bitmap.close) {
            bitmap.close();
          }
        }
      };

      const runCapture = () => {
        const p = captureOnce();
        state.inflight = p;
        p.catch(() => {}).finally(() => {
          if (state.inflight === p) {
            state.inflight = null;
          }
        });
        return p;
      };

      const tick = async () => {
        if (state.stopped) return;
        try {
          await runCapture();
        } catch (err) {
          state.captureError = String(err && err.stack ? err.stack : err);
          state.stopped = true;
          return;
        }
        if (!state.stopped) {
          state.rafId = window.requestAnimationFrame(tick);
        }
      };

      state.stop = async () => {
        state.stopped = true;
        if (state.rafId !== null) {
          window.cancelAnimationFrame(state.rafId);
          state.rafId = null;
        }
        if (state.inflight) {
          await state.inflight.catch(() => {});
        }
        await Promise.allSettled(state.pendingWrites);
        return {
          frames: state.frames,
          captureError: state.captureError,
        };
      };

      window.__zenE2ERecorder = state;
      // Capture one initial frame synchronously so short phases are never empty.
      await runCapture();
      if (!state.stopped) {
        state.rafId = window.requestAnimationFrame(tick);
      }
      resolve({ ok: true, error: state.captureError });
    } catch (err) {
      resolve({ ok: false, error: String(err && err.stack ? err.stack : err) });
    }
  })();
  return;
}

if (resolve) {
  resolve({ ok: false, error: "unknown recorder action: " + String(action) });
  return;
}
throw new Error("unknown recorder action: " + String(action));
