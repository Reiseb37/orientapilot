const bucket='op-night-502'
self.addEventListener('install',event=>event.waitUntil((async()=>{let c=await caches.open(bucket);await c.add(new Request('./index.html',{cache:'reload'}));await self.skipWaiting()})()))
self.addEventListener('activate',event=>event.waitUntil(clients.claim()))
self.addEventListener('fetch',event=>{const url=new URL(event.request.url),base=new URL(self.registration.scope)
 if(url.origin===base.origin&&(url.pathname===base.pathname||url.pathname===base.pathname+'index.html'))event.respondWith(caches.open(bucket).then(async c=>await c.match('./index.html')||fetch(event.request)))
 if(url.hostname==='data.geopf.fr')event.respondWith(caches.open('op-night-ign').then(async c=>{let hit=await c.match(event.request);if(hit)return hit;const r=await fetch(event.request);if(r.ok||r.type==='opaque')await c.put(event.request,r.clone()).catch(()=>{});return r}))
})
