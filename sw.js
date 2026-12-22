/*
 * 독서기록 휴대폰 앱: 인터넷이 없어도 앱이 열리도록 화면 파일과 바코드/글자 인식 라이브러리를 휴대폰에 저장해 둡니다.
 * 먼저 저장본으로 바로 열고, 뒤에서 새 파일을 받아 다음에 열 때 씁니다. 시트와 주고받는 요청(script.google.com)은 저장하지 않습니다.
 * 앱 파일을 바꿔 올릴 때는 VERSION을 바꿉니다(build.ps1이 자동으로 바꿈).
 */
const VERSION = 'rlog-20261222184352';
const SHELL = ['./', './index.html', './local.js', './manifest.json', './icon-180.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('rlog-') && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (/(^|\.)google(usercontent)?\.com$/.test(url.hostname)) return; // 시트 연결은 늘 인터넷으로
  const key = url.origin === location.origin ? new Request(url.origin + url.pathname) : req; // 주소 # ? 는 빼고 저장
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(key);
    const fresh = fetch(req).then(res => {
      if (res && (res.ok || res.type === 'opaque')) cache.put(key, res.clone());
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(fresh); return hit; }
    const res = await fresh;
    return res || (req.mode === 'navigate' ? cache.match('./index.html') : Response.error());
  }));
});
