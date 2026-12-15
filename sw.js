const SHELL='op26-shell-41', TILES='op26-tiles';
const FILES = ['worker.js','store.js','geo.js','homography.js','osm.js','costs.js','raster.js','route.js','optimizer.js','gpx.js','elev.js','forbid.js','controls.js','autofit.js','leaflet.js','leaflet.css','index.html','app.js','app.css','version.json','icon.svg','manifest.webmanifest'];
self.addEventListener('install',e=>e.waitUntil(caches.open(SHELL).then(c=>c.addAll(FILES.map(f=>new Request(f,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{
 const q=e.request,u=new URL(q.url);
 if(q.method!=='GET')return;
 if(q.url.startsWith(self.registration.scope)){
 const n=u.pathname.split('/').pop()||'index.html';
 if(FILES.includes(n)&&!u.search)e.respondWith(caches.open(SHELL).then(async c=>await c.match(n)||fetch(q)));
 }else if(u.hostname==='data.geopf.fr'||u.hostname==='tile.openstreetmap.org'||u.pathname.startsWith('/elevation-tiles-prod/')){
 e.respondWith(caches.open(TILES).then(async c=>{const hit=await c.match(q);if(hit)return hit;const r=await fetch(q);if(r.ok&&u.hostname!=='tile.openstreetmap.org')await c.put(q,r.clone()).catch(()=>{});return r}))
 }
});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window'}).then(cs=>cs.find(c=>c.url.startsWith(self.registration.scope))?.focus()||clients.openWindow('./')))})
