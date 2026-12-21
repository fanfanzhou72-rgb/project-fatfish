// Project Fatfish · 自动更新（自更新：官网 latest.json → 下载 setup → /S 静默安装 → 重启）
// 更新源：官网 dl/latest.json
//   { "version": "0.5.4", "url": "http://…/dl/project-fatfish-0.5.4-setup.exe", "size": 359000000, "sha256": "…", "notes": "…" }
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export const MANIFEST_URL = "http://8.213.129.132/dl/latest.json";

export function cmpVer(a, b) {
  const pa = String(a || "").split(/[.\-+]/).map(function (x) { return parseInt(x, 10) || 0; });
  const pb = String(b || "").split(/[.\-+]/).map(function (x) { return parseInt(x, 10) || 0; });
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y ? 1 : -1; }
  return 0;
}

export async function checkUpdate(currentVersion) {
  const url = MANIFEST_URL + (MANIFEST_URL.indexOf("?") >= 0 ? "&" : "?") + "t=" + Date.now();
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "cache-control": "no-cache", pragma: "no-cache" } });
  if (!r.ok) throw new Error("更新源返回 HTTP " + r.status);
  const m = await r.json();
  const latest = String(m.version || "");
  if (!latest) throw new Error("更新源格式不对（没有 version）");
  return {
    hasUpdate: cmpVer(latest, currentVersion) > 0,
    latest: latest,
    current: String(currentVersion || ""),
    url: String(m.url || ""),
    size: Number(m.size || 0) || 0,
    sha256: String(m.sha256 || "").toLowerCase(),
    notes: String(m.notes || ""),
  };
}

export async function downloadUpdate(info, destDir, onProgress) {
  if (!info || !info.url) throw new Error("更新包地址为空");
  fs.mkdirSync(destDir, { recursive: true });
  let name = "update-setup.exe";
  try { name = decodeURIComponent(new URL(info.url).pathname.split("/").pop() || name) || name; } catch (e) {}
  const dest = path.join(destDir, name);
  const res = await fetch(info.url, { signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!res.ok) throw new Error("下载失败 HTTP " + res.status);
  const total = Number(res.headers.get("content-length")) || info.size || 0;
  const hash = crypto.createHash("sha256");
  let done = 0, lastAt = 0;
  const out = fs.createWriteStream(dest);
  try {
    for await (const chunk of res.body) {
      out.write(chunk);
      hash.update(chunk);
      done += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastAt > 300 || done === total)) { lastAt = now; try { onProgress(done, total); } catch (e) {} }
    }
    await new Promise(function (resolve, reject) { out.end(function () { resolve(); }); out.on("error", reject); });
  } catch (e) { try { out.destroy(); } catch (x) {} throw e; }
  if (info.sha256) {
    const got = hash.digest("hex").toLowerCase();
    if (got !== info.sha256) { try { fs.unlinkSync(dest); } catch (e) {} throw new Error("sha256 不符（可能下载损坏），已删除临时包"); }
  }
  return dest;
}

export function runInstaller(exePath) {
  return new Promise(function (resolve, reject) {
    try {
      const child = spawn(exePath, ["/S"], { detached: false, stdio: "ignore" });
      child.on("exit", function (code) { resolve(code); });
      child.on("error", reject);
    } catch (e) { reject(e); }
  });
}
