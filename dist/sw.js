// Project Fatfish · Service Worker（PWA 缓存）
//
// 目的：第一次加载慢（服务器带宽只有 250Kbps），但模型文件不会变 ——
// 用 cache-first 缓存住，第二次打开几乎瞬开。
//
// 缓存策略：
//   模型 / 贴图 / wasm   cache-first（永不变，命中就不再请求）
//   index.html / bundle   network-first（更新后要能拿到新版）
//   其他                 stale-while-revalidate

const VERSION = "pet-v1";
const CORE = [
  "./",
  "./index.html",
  "./boot.html",
  "./live2dcubismcore.min.js",
  "./manifest.json",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(VERSION).then((c) => c.addAll(CORE).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.origin !== location.origin) return;

  // 模型 / 贴图 / wasm：cache-first
  if (/\.(moc3|model3\.json|physics3\.json|cdi3\.json|exp3\.json|motion3\.json|png|webp|wasm|task)$/i.test(url.pathname)) {
    e.respondWith(
      caches.open(VERSION).then((c) =>
        c.match(e.request).then((hit) => {
          if (hit) return hit;
          return fetch(e.request).then((res) => {
            if (res && res.status === 200) c.put(e.request, res.clone());
            return res;
          });
        })
      )
    );
    return;
  }

  // HTML / bundle：network-first，失败回落缓存
  if (/\.(html|js)$/i.test(url.pathname) || url.pathname.endsWith("/")) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(e.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(e.request).then((hit) => hit || caches.match("./index.html")))
    );
    return;
  }
});
