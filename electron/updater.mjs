// Project Fatfish · 自动更新（自更新：官网 latest.json → 下载 setup → /S 静默安装 → 重启）
// 更新源：官网 dl/latest.json
//   { "version": "0.5.4", "url": "http://…/dl/project-fatfish-0.5.4-setup.exe", "size": 359000000, "sha256": "…", "notes": "…" }
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

export const MANIFEST_URL = "http://8.213.129.132/dl/latest.json";

function version(s) {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(s).trim());
  if (!m) throw new Error("版本号格式不正确");
  return { core:m.slice(1,4).map(BigInt), pre:m[4]?.split(".") || [] };
}
export function cmpVer(a,b) {
  const x = version(a), y = version(b);
  for (let i=0;i<3;i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i] ? 1 : -1;
  if (!x.pre.length || !y.pre.length) return Math.sign(y.pre.length - x.pre.length);
  for (let i=0;i<Math.min(x.pre.length,y.pre.length);i++) {
    let l=x.pre[i], r=y.pre[i];
    if (l===r) continue;
    const n=/^\d+$/.test(l), m=/^\d+$/.test(r);
    if (n!==m) return n ? -1 : 1;
    if (n) { l=BigInt(l); r=BigInt(r); }
    if (l!==r) return l>r ? 1 : -1;
  }
  return Math.sign(x.pre.length-y.pre.length);
}

// 官网只用于发现版本。新版的长度、摘要、下载地址和说明从项目的 HTTPS 发布记录取得。
async function releaseRecord(latest) {
  const url = "https://api.github.com/repos/fanfanzhou72-rgb/project-fatfish/contents/updates/" + encodeURIComponent(latest) + ".json?ref=main";
  const r = await fetch(url, {signal:AbortSignal.timeout(15000),redirect:"error",headers:{Accept:"application/vnd.github.raw+json"}});
  if (!r.ok) throw Error("无法核对项目发布记录，已停止更新（HTTP " + r.status + "）");
  const item = await r.json();
  if (item.version !== latest || !validInfo(item)) throw Error("发布记录不完整，已停止更新");
  return item;
}

function validInfo(info) {
  return Number.isSafeInteger(info?.size) && info.size > 0 && /^[0-9a-f]{64}$/i.test(info.sha256 || "");
}

export async function checkUpdate(currentVersion) {
  const url = MANIFEST_URL + (MANIFEST_URL.indexOf("?") >= 0 ? "&" : "?") + "t=" + Date.now();
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "cache-control": "no-cache", pragma: "no-cache" } });
  if (!r.ok) throw new Error("更新源返回 HTTP " + r.status);
  let m = await r.json();
  const latest = String(m.version || "");
  if (!latest) throw new Error("更新源格式不对（没有 version）");
  const hasUpdate = cmpVer(latest,currentVersion)>0;
  if (hasUpdate) m = await releaseRecord(latest);
  return {
    hasUpdate,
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
  if (!validInfo(info)) throw Error("必须提供安装包大小和 SHA-256");
  const url = new URL(info.url);
  if (!["http:","https:"].includes(url.protocol)) throw Error("下载地址无效");
  fs.mkdirSync(destDir,{recursive:true});
  const dest = path.join(destDir,"fatfish-" + crypto.randomUUID() + ".exe");
  const temp = dest + ".part";
  const res = await fetch(url,{signal:AbortSignal.timeout(30*60*1000)});
  if (!res.ok || !res.body) throw Error("下载失败 HTTP " + res.status);
  let done=0, last=0;
  const hash=crypto.createHash("sha256");
  try {
    await pipeline(res.body, async function* (source) {
      for await (const chunk of source) {
        done += chunk.length;
        if (done>info.size) throw Error("安装包超出声明长度");
        hash.update(chunk);
        yield chunk;
        if (Date.now()-last>300 || done===info.size) {
          last=Date.now();
          try { onProgress?.(done,info.size); } catch {}
        }
      }
    },fs.createWriteStream(temp,{flags:"wx"}));
    if (done!==info.size) throw Error("更新包下载不完整");
    if (hash.digest("hex")!==info.sha256.toLowerCase()) throw Error("更新包 SHA-256 校验失败");
    fs.renameSync(temp,dest);
    return dest;
  } finally { try { fs.unlinkSync(temp); } catch {} }
}

export function runInstaller(exePath) {
  return new Promise(function (resolve, reject) {
    try {
      const child = spawn(exePath, ["/S"], { detached: false, stdio: "ignore" });
      child.on("exit", function (code) { if (code === 0) resolve(code); else reject(Error("安装未成功，退出码 " + code)); });
      child.on("error", reject);
    } catch (e) { reject(e); }
  });
}
