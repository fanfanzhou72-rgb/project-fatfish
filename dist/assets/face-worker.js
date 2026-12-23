// 面捕 Web Worker：MediaPipe FaceLandmarker 跑在主线程之外（不阻塞 Live2D 渲染）
let ft = null;
self.onmessage = async (ev) => {
  const m = ev.data || {};
  try {
    if (m.type === "init") {
      const mod = await import("./tracking-Ef97zzWQ.js");
      ft = new mod.FaceTracker();
      await ft.init();
      self.postMessage({ type: "ready", delegate: ft.delegate || "", error: ft.error || "" });
    } else if (m.type === "frame") {
      const bmp = m.bitmap;
      let r = null;
      const t0 = performance.now();
      try { r = ft.landmarker.detectForVideo(bmp, m.ts); } catch (e) {}
      const cost = Math.round(performance.now() - t0);
      try { bmp.close(); } catch (e) {}
      self.postMessage({ type: "result", seq: m.seq, ts: m.ts, r: r, cost: cost });
    } else if (m.type === "calibrate") {
      if (ft) { ft.startCalibration(m.n || 100); self.postMessage({ type: "calib", ok: true }); }
    }
  } catch (e) {
    self.postMessage({ type: "error", error: String((e && e.message) || e) });
  }
};
