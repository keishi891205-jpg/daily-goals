/*
 * 目標達成記録 Service Worker
 *
 * アプリのファイル（index.html, app.js など）を変更して公開するときは、
 * 必ず下の CACHE_VERSION の数字を1つ上げてください（例: "v2" → "v3"）。
 * 上げ忘れると、iPhoneに古いファイルが残ったままになります。
 *
 * このファイルが扱うのは「アプリのファイルのキャッシュ」だけです。
 * 記録（localStorage）には一切触れません。
 */
var CACHE_VERSION = "v2";

// 同じドメイン（username.github.io）の別プロジェクトと名前がぶつからないよう、
// 公開場所（scope）をキャッシュ名に含めます。
var CACHE_PREFIX = "goal-records:" + self.registration.scope + ":";
var CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// オフラインで必要なファイル（sw.js からの相対パス）
var PRECACHE_FILES = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png"
];

function absolute(path) {
  return new URL(path, self.registration.scope).href;
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // cache: "reload" で、ブラウザのHTTPキャッシュではなくサーバーから取り直す
      return cache.addAll(PRECACHE_FILES.map(function (p) {
        return new Request(absolute(p), { cache: "reload" });
      }));
    }).then(function () {
      return caches.keys();
    }).then(function (keys) {
      // このアプリの古いキャッシュがない＝初回インストール（旧版アプリからの置き換えを含む）
      // → 待たずに有効化する。
      // このアプリの更新時は待機し、画面の「更新を適用」ボタンで有効化する。
      var older = keys.filter(function (k) { return k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE_NAME; });
      if (older.length === 0) return self.skipWaiting();
      return null;
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        // このアプリ・この公開場所の古いキャッシュだけを削除する（他アプリのキャッシュは消さない）
        if (key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME) return caches.delete(key);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("message", function (event) {
  var data = event.data || {};
  if (data.type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (data.type === "CHECK_CACHE") {
    var port = event.ports && event.ports[0];
    if (!port) return;
    // 確認が終わるまで Service Worker が止められないように waitUntil で待つ
    event.waitUntil(caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(PRECACHE_FILES.map(function (p) {
        return cache.match(absolute(p)).then(function (res) { return res && res.ok ? null : p; });
      }));
    }).then(function (results) {
      var missing = results.filter(Boolean);
      port.postMessage({ ok: missing.length === 0, missing: missing, version: CACHE_VERSION });
    }).catch(function (err) {
      port.postMessage({ ok: false, missing: ["（確認エラー: " + String(err) + "）"], version: CACHE_VERSION });
    }));
  }
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  // 自分の公開場所の中のリクエストだけを扱う
  if (url.origin !== self.location.origin || req.url.indexOf(self.registration.scope) !== 0) return;

  if (req.mode === "navigate") {
    // ページを開くとき：キャッシュの index.html を返す（オフラインでも起動できる）
    event.respondWith(
      caches.open(CACHE_NAME).then(function (cache) {
        return cache.match(absolute("./index.html")).then(function (cached) {
          return cached || fetch(req);
        });
      })
    );
    return;
  }

  // それ以外：キャッシュにあればキャッシュ、なければネットワーク
  event.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (cached) {
        return cached || fetch(req);
      });
    })
  );
});
