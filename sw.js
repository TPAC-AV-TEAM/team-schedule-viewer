// TPAC 班表系統 — Service Worker V22.26 (函式庫獨立快取版：升版不再丟掉已下載的 React / Babel / Firebase / Tailwind)
//
// 兩個快取分工：
//   CACHE_NAME  App 本體（index.html、manifest、圖示）。每次發版遞增，舊的會在 activate 時刪除。
//   LIB_CACHE   版本固定的函式庫與字型。只有「函式庫網址或版本變動」（例如 React 升版）時才遞增；
//               一般發版不動它，所以升版時不會因為訊號差而少掉函式庫。
// 讀取端一律用 caches.match()（跨快取搜尋），所以資源放在哪個快取對讀取沒有影響。
const CACHE_NAME = 'tpac-v22-26';
const LIB_CACHE  = 'tpac-libs-1';
const BASE = '/team-schedule-viewer/';
// 本機 Tailwind：檔名含版本號、內容永不變動，採 Cache-First
const TAILWIND_LOCAL = BASE + 'tailwind-3_4_16.js';

// 本地頁面的網路等待上限：訊號半通不通時，超過此時間就先用快取回應，
// 網路請求仍會在背景完成並更新快取（下次開啟即為新版）。首次使用（無快取）則繼續等網路。
const NETWORK_TIMEOUT_MS = 4000;

// App 本體：每次發版都重新下載最新版
const SHELL_RESOURCES = [
    BASE,
    BASE + 'index.html',
    BASE + 'manifest.json',
    BASE + 'icon-192.png',
    BASE + 'icon-512.png'
];

// 版本固定的函式庫：內容不變，優先沿用已下載的
const LIB_RESOURCES = [
    TAILWIND_LOCAL,
    'https://unpkg.com/react@18.3.1/umd/react.production.min.js',
    'https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js',
    'https://unpkg.com/@babel/standalone@7.27.1/babel.min.js',
    // Firebase SDK（版本須與 index.html 100% 一致；V22.19 起前端不再使用 Auth 模組，已移除）
    'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js',
    'https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js'
];

// 把一個資源放進指定快取（已有就略過）。
//  preferExisting = true（函式庫）：先從任何現有快取（含即將被刪除的舊版快取）複製，沒有才下載。
//  preferExisting = false（App 本體）：先下載最新版；下載失敗才退而複製現有的，
//    避免「訊號差時升版，舊的完整快取被刪、新的卻沒抓全」。
//  兩條路都失敗才丟出錯誤，由呼叫端記錄（單一資源失敗不影響其他資源）。
async function addResource(cache, url, preferExisting) {
    if (await cache.match(url)) return;
    const copyExisting = async () => {
        const hit = await caches.match(url);
        if (!hit) return false;
        await cache.put(url, hit);
        return true;
    };
    if (preferExisting && await copyExisting()) return;
    try {
        await cache.add(url);
    } catch (err) {
        if (!preferExisting && await copyExisting()) return;
        throw err;
    }
}

// 逐一預快取：單一資源失敗只略過該項，不影響其他資源（避免 addAll 全有全無）。
// install 與 BACKFILL_PRECACHE 共用：已有的不重抓，只補缺的。
async function precacheAll() {
    const shell = await caches.open(CACHE_NAME);
    const lib   = await caches.open(LIB_CACHE);
    const warn  = url => err => console.warn('[SW] Pre-cache fail:', url, err);
    await Promise.allSettled([
        ...SHELL_RESOURCES.map(url => addResource(shell, url, false).catch(warn(url))),
        ...LIB_RESOURCES.map(url => addResource(lib, url, true).catch(warn(url)))
    ]);
}

self.addEventListener('install', event => {
    event.waitUntil(precacheAll());
    self.skipWaiting();
});

// 補抓預快取中缺漏的項目。
// 安裝當下訊號不佳時，失敗的項目會被略過；而外部腳本是 no-cors 請求，執行期快取收不到，
// 缺漏便永遠補不上。因此由頁面載入完成後發訊息觸發，只抓缺的，已有的不重抓。
async function backfillPrecache() {
    try { await precacheAll(); }
    catch (err) { console.warn('[SW] Backfill error:', err); }
}

self.addEventListener('message', event => {
    if (event.data && event.data.type === 'BACKFILL_PRECACHE') {
        event.waitUntil(backfillPrecache());
    }
});

self.addEventListener('activate', event => {
    const KEEP = [CACHE_NAME, LIB_CACHE];
    event.waitUntil(
        caches.keys().then(keys =>
            Promise.all(keys.filter(k => !KEEP.includes(k)).map(k => caches.delete(k)))
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;

    const url = new URL(event.request.url);

    // 1. Firebase 即時 API 與 Firestore 通訊：必須走網路，不快取
    const isFirebaseAPI = (
        url.hostname.includes('firestore.googleapis.com') ||
        url.hostname.includes('identitytoolkit.googleapis.com') ||
        url.hostname.includes('securetoken.googleapis.com')
    );
    if (isFirebaseAPI) {
        event.respondWith(fetch(event.request));
        return;
    }

    // 2. 外部靜態資源（React, Babel, Fonts, Firebase SDK）：Cache-First 策略，執行期補進函式庫快取
    //    （cdn.tailwindcss 判斷保留僅為相容尚未更新的舊版頁面，新版頁面已不使用）
    const isExternalStatic = (
        url.hostname.includes('unpkg.com') ||
        url.hostname.includes('cdn.tailwindcss') ||
        url.hostname.includes('fonts.googleapis.com') ||
        url.hostname.includes('fonts.gstatic.com') ||
        url.hostname.includes('gstatic.com')
    );

    if (isExternalStatic) {
        event.respondWith(
            caches.match(event.request).then(cached => {
                if (cached) return cached;
                return fetch(event.request).then(response => {
                    if (response && response.status === 200) {
                        const cloned = response.clone();
                        caches.open(LIB_CACHE).then(cache => cache.put(event.request, cloned));
                    }
                    return response;
                });
            })
        );
        return;
    }

    // 2b. 本機 Tailwind：Cache-First（它是 <head> 內阻塞渲染的腳本，訊號差時不能卡在網路等待）
    if (url.origin === self.location.origin && url.pathname === TAILWIND_LOCAL) {
        event.respondWith(
            caches.match(TAILWIND_LOCAL).then(cached => {
                if (cached) return cached;
                return fetch(event.request).then(response => {
                    if (response && response.status === 200) {
                        const cloned = response.clone();
                        caches.open(LIB_CACHE).then(cache => cache.put(TAILWIND_LOCAL, cloned));
                    }
                    return response;
                });
            })
        );
        return;
    }

    // 2c. 本地靜態資源（manifest、icon）：Cache-First（內容不變，不需等網路）
    //     放在 App 本體快取：每次發版隨快取更新一次，改了圖示或 manifest 才會生效。
    const LOCAL_STATIC = [
        BASE + 'manifest.json',
        BASE + 'icon-192.png', BASE + 'icon-512.png',
        BASE + 'icon-maskable-192.png', BASE + 'icon-maskable-512.png'
    ];
    if (url.origin === self.location.origin && LOCAL_STATIC.includes(url.pathname)) {
        event.respondWith(
            caches.match(event.request).then(cached => {
                if (cached) return cached;
                return fetch(event.request).then(response => {
                    if (response && response.status === 200) {
                        const cloned = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(event.request, cloned));
                    }
                    return response;
                });
            })
        );
        return;
    }

    // 3. 本地 App 核心頁面資源：Network-First（含逾時保護），斷網或逾時時回退到本地快取
    //    ignoreSearch：index.html?v=時間戳 離線時也能命中快取
    //    V22.20：網路雖有回應但是 5xx（例如 GitHub Pages 暫時故障）時，視同網路失敗，優先使用快取；
    //    若完全沒有快取，才把這個 5xx 回應原樣交給瀏覽器（不吞掉錯誤）。
    let timer = null;
    let badResponse = null;
    const networkPromise = fetch(event.request).then(response => {
        if (response && response.status >= 500) {
            badResponse = response;
            throw new Error('HTTP ' + response.status);
        }
        if (response && response.status === 200) {
            const cloned = response.clone();
            // 以不含查詢字串的網址存放，避免 ?v=... 讓快取無限增長
            const reqUrl = new URL(event.request.url);
            reqUrl.search = '';
            caches.open(CACHE_NAME).then(cache => cache.put(reqUrl.toString(), cloned));
        }
        return response;
    });

    // 逾時：有快取就先回快取；沒快取（首次使用）就繼續等網路
    const timeoutPromise = new Promise(resolve => { timer = setTimeout(resolve, NETWORK_TIMEOUT_MS); })
        .then(() => caches.match(event.request, { ignoreSearch: true }))
        .then(cached => cached || networkPromise);

    // 讓 SW 活到背景更新完成（即使已先回了快取）；吞掉背景失敗，並清除計時器
    event.waitUntil(networkPromise.catch(() => {}).then(() => clearTimeout(timer)));

    event.respondWith(
        Promise.race([networkPromise, timeoutPromise]).catch(() => {
            return caches.match(event.request, { ignoreSearch: true }).then(cached => {
                if (cached) return cached;
                if (badResponse) return badResponse;
                return caches.match(BASE + 'index.html');
            });
        })
    );
});
