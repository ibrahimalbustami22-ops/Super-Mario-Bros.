'use strict';
// Cache only public emulator engine assets from the pinned release.
// Do not intercept ROM blobs, save states, Firebase, Railway, or page navigation.
const ENGINE_BASE='https://cdn.emulatorjs.org/4.2.3/data/';
const ENGINE_CACHE='ds-library-engine-v8-4.2.3';
const WARM_ASSETS=['loader.js','emulator.min.js','emulator.min.css','cores/desmume-wasm.data','compression/extractzip.js'];
function isEngineRequest(request){
 if(request.method!=='GET'||request.headers.has('range')||request.mode==='navigate')return false;
 const url=new URL(request.url);
 if(url.origin!=='https://cdn.emulatorjs.org'||!url.pathname.startsWith('/4.2.3/data/')||url.username||url.password)return false;
 const relative=url.pathname.slice('/4.2.3/data/'.length);
 return /\.(js|css|json|wasm|data|zip)$/i.test(relative);
}
async function openEngineCache(){try{return await caches.open(ENGINE_CACHE);}catch{return null;}}
async function engineResponse(request,keepAlive){
 const cache=await openEngineCache();
 if(cache){
  try{const hit=await cache.match(request.url);if(hit&&hit.ok)return hit;}catch{}
 }
 let response;
 // A CORS-readable copy can serve both an engine fetch and a script request.
 // If the CDN doesn't provide CORS for an individual script, use its normal request.
 try{response=await fetch(request.url,{mode:'cors',credentials:'omit'});}
 catch(error){if(request.mode==='no-cors')response=await fetch(request);else throw error;}
 const type=response.headers.get('content-type')||'';
 if(cache&&response.ok&&response.type!=='opaque'&&!/text\/html/i.test(type)){
  const copy=response.clone();
  const write=cache.put(request.url,copy).catch(()=>{});
  if(keepAlive)keepAlive(write);else await write;
 }
 return response;
}
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
 if(!isEngineRequest(event.request))return;
 event.respondWith(engineResponse(event.request,write=>event.waitUntil(write)));
});
let warming=null;
self.addEventListener('message',event=>{
 if(event.data?.type!=='warm-engine')return;
 // Cache misses only, bounded to this small list, with no ROM or user data.
 if(!warming){
  warming=Promise.allSettled(WARM_ASSETS.map(asset=>{
   const req=new Request(ENGINE_BASE+asset,{mode:'cors',credentials:'omit'});
   return engineResponse(req).then(response=>response.body?.cancel().catch(()=>{}));
  })).finally(()=>{warming=null;});
 }
 event.waitUntil(warming);
});
