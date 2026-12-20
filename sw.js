// Service Worker - PWA 真正离线优先
// 说明：用户数据保存在本机 localStorage / IndexedDB（连接管家服务器后由页面自己同步），Service Worker 从不触碰用户数据。
// 这里只缓存程序文件（HTML/CSS/JS/图标）。
// 策略：缓存优先 —— 启动时直接从本地缓存加载，完全不等待网络；
// 有网时在后台静默检查新版本，下次打开时生效；没网时也完全不影响使用。
const CACHE_NAME = 'flow-anchor-v4';
const urlsToCache = [
    './',
    './index.html',
    './style.css',
    './script.js',
    './xzy-sync.js',
    './server-sync.js',
    './manifest.json',
    './icon-192.svg',
    './icon-512.svg'
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(urlsToCache.map(u => new Request(u, { cache: 'reload' }))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(names => Promise.all(
            names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n))
        )).then(() => self.clients.claim())
    );
});

// 后台更新缓存（失败静默忽略）
function refresh(request, cacheKey) {
    return fetch(request).then(response => {
        if (response && response.ok && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(cacheKey || request, clone));
        }
        return response;
    }).catch(() => null);
}

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    // 页面导航（启动 App）：永远返回缓存里的 index.html
    if (req.mode === 'navigate') {
        event.respondWith(
            caches.match('./index.html').then(cached => {
                const update = refresh('./index.html', './index.html');
                if (cached) {
                    event.waitUntil(update);
                    return cached;
                }
                return update.then(r => r || Response.error());
            })
        );
        return;
    }

    // 其他静态资源：缓存优先，后台更新
    event.respondWith(
        caches.match(req, { ignoreSearch: true }).then(cached => {
            const update = refresh(req);
            if (cached) {
                event.waitUntil(update);
                return cached;
            }
            return update.then(r => r || Response.error());
        })
    );
});
