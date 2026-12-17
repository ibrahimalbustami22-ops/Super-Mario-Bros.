'use strict';
const $=id=>document.getElementById(id);let config,rom,db,loading=false;
// The same release served by EmulatorJS stable at the time of this update.
const ENGINE_CDN='https://cdn.emulatorjs.org/4.2.3/data/';
const RETRY_KEY='ds-library-v8:retry';
// Snapshot of the existing config.json, so the local library can open without a network request.
const ORIGINAL_CONFIG=Object.freeze({
 name:'New Super Mario Bros',sha256:'dd2e519a9e46134e213e6e63dd2b478d9a258627769b777baddb2316dc21b81d',
 size:33554432,color:'#575cdb',core:'desmume',appId:'new-super-mario-bros-dd2e519a9e46134e',gameId:1563316634
});
let engineWorker=null,retrySlot=null;
function queueIdle(fn){if(typeof requestIdleCallback==='function')requestIdleCallback(fn,{timeout:1200});else setTimeout(fn,90);}
function prepareEngineCache(){
 if(!('serviceWorker' in navigator))return;
 try{
 // Fail open: private browsing or a denied worker does not prevent launching games.
 navigator.serviceWorker.register('./ds-engine-cache-v8.js',{scope:'./'}).then(async registration=>{
  const reg=registration.active?registration:await navigator.serviceWorker.ready;
  engineWorker=reg.active;
  queueIdle(()=>{if(!loading&&navigator.onLine&&engineWorker?.scriptURL.endsWith('/ds-engine-cache-v8.js'))engineWorker.postMessage({type:'warm-engine'});});
 }).catch(e=>console.warn('Engine cache not available:',e));
 }catch(e){console.warn('Engine cache not available:',e);}
}

const status=t=>{const el=$('status');el.textContent=t;el.hidden=['Choose a game to play or view its saves.','Import your first .nds game from Files.','Ready to play.'].includes(t);};
function openDB(){return new Promise((resolve,reject)=>{const req=indexedDB.open('ds-app-studio-v1',1);req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains('roms'))req.result.createObjectStore('roms');};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Game storage is busy. Close other DS Library tabs and reload.'));});}
function operation(mode,fn){return new Promise((resolve,reject)=>{const tx=db.transaction('roms',mode);const req=fn(tx.objectStore('roms'));tx.oncomplete=()=>resolve(req.result);tx.onerror=()=>reject(tx.error||req.error);tx.onabort=()=>reject(tx.error||Error('Storage operation aborted'));});}
function network(){ $('connection').textContent=navigator.onLine?'ONLINE':'OFFLINE'; }
window.addEventListener('online',network);window.addEventListener('offline',network);network();
// DS App Studio 5.1: clean library. Original IndexedDB and state keys are unchanged.
const LIBRARY_KEY='ds-library-v4:catalog';
const slots=['quick','auto','slot1','slot2','slot3','slot4','slot5'];
const slotName=s=>s==='quick'?'Quick save':s==='auto'?'Autosave':'Save slot '+s.slice(4);
let originalConfig, games=[], activeId=null, selectionVersion=0;
const defaultPrefs=()=>({layout:'A',performance:'balanced',auto:true,size:100,buttonSize:100,compact:false,offset:0});
function libraryWrite(file,meta,next){return new Promise((resolve,reject)=>{const tx=db.transaction('roms','readwrite'), store=tx.objectStore('roms');store.put(file,meta.sha256);store.put(next,LIBRARY_KEY);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('Import aborted'));});}
async function init(){try{
 originalConfig={...ORIGINAL_CONFIG};config=originalConfig;
 document.documentElement.style.setProperty('--accent',config.color);if(!crypto.subtle)throw Error('Open over HTTPS or localhost.');
 db=await openDB();const stored=await operation('readonly',s=>s.get(LIBRARY_KEY));games=Array.isArray(stored)?stored.filter(g=>g&&typeof g.sha256==='string'&&typeof g.name==='string'):[];
 // Migrate only catalog metadata, never overwrite the original ROM or saves.
 const old=await operation('readonly',s=>s.getKey(originalConfig.sha256));
 if(old!==undefined&&!games.some(g=>g.sha256===originalConfig.sha256)){games.push({...originalConfig,added:Date.now()});await operation('readwrite',s=>s.put(games,LIBRARY_KEY));}
 renderLibrary();pad();status(games.length?'Choose a game to play or view its saves.':'Import your first .nds game from Files.');
 prepareEngineCache();
 // Restore the selected game after a clean retry; never delete its data.
 let retry=null;try{retry=JSON.parse(sessionStorage.getItem(RETRY_KEY)||'null');sessionStorage.removeItem(RETRY_KEY);}catch{}
 if(retry&&games.some(g=>g.sha256===retry.id)){await selectGame(retry.id);if(rom&&activeId===retry.id){retrySlot=slots.includes(retry.slot)?retry.slot:null;status(retrySlot?'Ready to retry '+slotName(retrySlot)+'. Tap Play game.':'Ready to retry. Tap Play game.');}}

 }catch(e){status('Library unavailable: '+(e.message||String(e)));$('lib-import').disabled=true;}}
async function importGames(files){if(!db||loading||!originalConfig)return;loading=true;$('lib-import').disabled=true;let added=0,duplicates=0;const errors=[];
 try{for(const f of files){try{if(!/\.nds$/i.test(f.name)||f.size<512||f.size>1024*1024*1024)throw Error('Not a supported .nds file');status('Importing '+f.name+'…');
 const digest=await crypto.subtle.digest('SHA-256',await f.arrayBuffer());const hash=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
 if(games.some(g=>g.sha256===hash)){const exists=await operation('readonly',s=>s.getKey(hash));if(exists!==undefined){duplicates++;continue;}}
 const name=f.name.replace(/\.nds$/i,'').replace(/_/g,' ').trim()||'Nintendo DS game';
 const meta=hash===originalConfig.sha256?{...originalConfig,added:Date.now()}:{name,sha256:hash,size:f.size,color:originalConfig.color,core:originalConfig.core,appId:'ds-'+hash.slice(0,16),gameId:(parseInt(hash.slice(0,8),16)&0x7fffffff)||1,added:Date.now()};
 const next=[...games.filter(g=>g.sha256!==hash),meta];await libraryWrite(f,meta,next);games=next;added++;
 }catch(e){errors.push(f.name+': '+(e.message||String(e)));}}renderLibrary();status(`${added} imported · ${duplicates} already in library${errors.length?' · '+errors.join(' / '):''}`);}
 finally{loading=false;$('lib-import').disabled=false;$('rom').value='';}}
async function selectGame(id){if(loading)return;const g=games.find(x=>x.sha256===id);if(!g)return;const turn=++selectionVersion;retrySlot=null;activeId=id;config=g;rom=null;ready=false;overlayHidden=false;prefs=defaultPrefs();savedInfo={};$('lib-list-view').hidden=true;$('lib-detail').hidden=false;$('lib-game-title').textContent=g.name;$('player-title').textContent=g.name;$('lib-save-list').replaceChildren();$('play').disabled=true;$('ds-continue').hidden=true;status('Opening '+g.name+'…');
 try{const f=await operation('readonly',s=>s.get(id));if(turn!==selectionVersion)return;if(!f||f.size!==g.size)throw Error('Game file missing. Re-import the same .nds file.');rom=f;$('play').disabled=false;readPrefs();syncSettings();
 if(turn===selectionVersion){status('Ready to play.');queueIdle(()=>{if(turn===selectionVersion&&!loading)void refreshSaveInfo();});}}catch(e){if(turn===selectionVersion)status(e.message||String(e));}}
function showLibrary(){selectionVersion++;retrySlot=null;activeId=null;rom=null;config=originalConfig; savedInfo={};$('lib-detail').hidden=true;$('lib-list-view').hidden=false;renderLibrary();status(games.length?'Choose a game to play or view its saves.':'Import your first .nds game from Files.');}
// V5.1: render original library rows once; never hide or clone game buttons.
const libraryCleanStyle=document.createElement('style');
libraryCleanStyle.textContent=`#home>.top,#lib-list-view>#lib-count,#lib-list-view>.lib-caption,#home>details,#home>footer{display:none!important}#home .lib-header{margin:12px 0 16px}#lib-games{margin:0 0 20px}#lib-games .lib-game{min-height:74px}#lib-games .lib-art{background:#29364f}#lib-games .lib-art img{object-fit:contain;image-rendering:pixelated}#lib-games .lib-empty{margin:12px 0;color:#aebbd4}#home #status:not([hidden]){margin:10px 0}`;
document.head.append(libraryCleanStyle);
const gameIconCache=new Map();
async function decodeDSIcon(file){
 if(!file||file.size<0x6c)return null;
 const header=new DataView(await file.slice(0x68,0x6c).arrayBuffer());
 const offset=header.getUint32(0,true);
 if(!offset||offset+0x240>file.size)return null;
 // The banner can be far beyond the ROM header; read its actual location.
 const bytes=new Uint8Array(await file.slice(offset,offset+0x240).arrayBuffer());
 if(bytes.length!==0x240)return null;
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;
 const ctx=canvas.getContext('2d');if(!ctx)return null;
 const pixels=ctx.createImageData(32,32);
 for(let y=0;y<32;y++)for(let x=0;x<32;x++){
  const tile=(y>>3)*4+(x>>3);
  const byte=bytes[0x20+tile*32+(y&7)*4+((x&7)>>1)];
  const index=(byte>>((x&1)*4))&15;if(!index)continue;
  const color=view.getUint16(0x220+index*2,true),p=(y*32+x)*4;
  pixels.data[p]=Math.round((color&31)*255/31);
  pixels.data[p+1]=Math.round(((color>>5)&31)*255/31);
  pixels.data[p+2]=Math.round(((color>>10)&31)*255/31);
  pixels.data[p+3]=255;
 }
 ctx.putImageData(pixels,0,0);return canvas.toDataURL('image/png');
}
let iconQueue=[],iconRunning=false;
const iconKey=id=>'ds-icon-v8:'+id;
function libraryIcon(g,art){
 const cached=gameIconCache.get(g.sha256);
 if(cached!==undefined){paintLibraryIcon(cached,art);return;}
 iconQueue.push({g,art});
 if(!iconRunning){iconRunning=true;queueIdle(processIconQueue);}
}
function paintLibraryIcon(icon,art){
 if(!icon||!art.isConnected)return;
 const img=document.createElement('img');img.src=icon;img.alt='';art.replaceChildren(img);
}
async function processIconQueue(){
 try{
  if(loading||activeId){iconQueue=[];return;}
  let next=iconQueue.shift();
  while(next&&!next.art.isConnected)next=iconQueue.shift();
  if(!next)return;
  const {g,art}=next;
  let icon=gameIconCache.get(g.sha256);
  if(icon===undefined){
   try{
    const saved=await operation('readonly',s=>s.get(iconKey(g.sha256)));
    if(typeof saved==='string'&&saved.startsWith('data:image/png;base64,'))icon=saved;
    else if(saved===null)icon=null;
    else if(!loading&&!activeId&&art.isConnected){
     icon=await decodeDSIcon(await operation('readonly',s=>s.get(g.sha256)));
     if(!loading&&!activeId)void operation('readwrite',s=>s.put(icon??null,iconKey(g.sha256))).catch(()=>{});
    }
    if(icon!==undefined)gameIconCache.set(g.sha256,icon);
   }catch(e){console.warn('Game icon unavailable',e);}
  }
  if(!loading&&!activeId)paintLibraryIcon(icon,art);
 }finally{
  if(iconQueue.length&&!loading&&!activeId)queueIdle(processIconQueue);
  else {iconQueue=[];iconRunning=false;}
 }
}
function renderLibrary(){
 const list=$('lib-games');list.replaceChildren();$('lib-count').textContent=`${games.length} ${games.length===1?'game':'games'}`;
 if(!games.length){const p=document.createElement('p');p.className='lib-empty';p.textContent='No games yet.';list.append(p);return;}
 for(const g of [...games].sort((a,b)=>a.name.localeCompare(b.name))){
  const row=document.createElement('button');row.type='button';row.className='lib-game';
  const art=document.createElement('span');art.className='lib-art';art.textContent='DS';
  if(g.sha256===originalConfig?.sha256){const img=document.createElement('img');img.src='icon-192.png';img.alt='';art.replaceChildren(img);}
  const text=document.createElement('span');const name=document.createElement('strong');name.textContent=g.name;text.append(name);
  const arrow=document.createElement('span');arrow.textContent='›';arrow.setAttribute('aria-hidden','true');
  row.append(art,text,arrow);row.onclick=()=>selectGame(g.sha256);list.append(row);void libraryIcon(g,art);
 }
}
function exportRecord(record,slot){const url=URL.createObjectURL(new Blob([record.data],{type:'application/octet-stream'}));const a=document.createElement('a');a.href=url;a.download=`${config.appId}-${slot}.state`;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}
function renderSaveList(){if(!activeId)return;const list=$('lib-save-list');list.replaceChildren();for(const slot of slots){const record=savedInfo[slot];const row=document.createElement('div');row.className='lib-save';const text=document.createElement('div');const name=document.createElement('strong');name.textContent=slotName(slot);const time=document.createElement('small');time.textContent=record?new Date(record.time).toLocaleString():'Empty';text.append(name,time);row.append(text);if(record){const play=document.createElement('button');play.textContent='Load';play.disabled=!rom;play.onclick=()=>start(slot);const exp=document.createElement('button');exp.textContent='Export';exp.onclick=async()=>{try{const r=await operation('readonly',s=>s.get(saveKey(slot,config.core)));if(!r?.data)throw Error('Save unavailable');exportRecord(r,slot);}catch(e){status(e.message);}};row.append(play,exp);}list.append(row);}}
async function importLibraryState(file){if(!file||!activeId||!db||loading)return;const g=config,slot=$('lib-import-slot').value;if(!slots.includes(slot)||slot==='auto')return;if(!confirm('Import a state for '+g.name+' into '+slotName(slot)+'? This replaces that slot. Only import a state from this exact game and emulator core.'))return;loading=true;try{if(!file.size||file.size>128*1024*1024)throw Error('Invalid state size');const bytes=new Uint8Array(await file.arrayBuffer());await operation('readwrite',s=>s.put({data:bytes,time:Date.now(),core:g.core},`ds-state-v2:${g.sha256}:${g.core}:${slot}`));await refreshSaveInfo();status('Save imported into '+slotName(slot)+'.');}catch(e){status('Import failed: '+e.message);}finally{loading=false;$('lib-state-file').value='';}}
$('rom').addEventListener('change',e=>importGames(Array.from(e.target.files)));
$('lib-import').onclick=()=>$('rom').click();$('lib-back').onclick=()=>{if(!loading)showLibrary();};$('lib-state-import').onclick=()=>$('lib-state-file').click();$('lib-state-file').onchange=e=>importLibraryState(e.target.files[0]);

// DS App Studio 4.0 — library with V3 gameplay retained.
let ready=false, busy=false, controllerConnected=false, overlayHidden=false, resumeSlot=null, lastLoad=0;
let prefs=defaultPrefs();
const gm=()=>window.EJS_emulator?.gameManager;
const actualCore=()=>window.EJS_emulator?.getCore?.()||config.core;
const saveKey=(slot,core=actualCore())=>`ds-state-v2:${config.sha256}:${core}:${slot}`;
const prefKey=()=>`ds-prefs-v2:${config.sha256}`;
const toast=t=>{ $('ds-feedback').textContent=t; $('ds-feedback').hidden=false; clearTimeout(toast.timer); toast.timer=setTimeout(()=>{$('ds-feedback').hidden=true;},4500); };
const css=document.createElement('style');css.textContent=`
#player.ds-v2{overflow:hidden;position:relative;box-sizing:border-box}
#player.ds-v2 .playerbar{gap:5px;justify-content:space-between;flex-wrap:nowrap;padding:3px 6px;min-height:40px}
#player.ds-v2 .playerbar button,.ds-v2 #ds-menu button,#ds-continue{font:600 13px system-ui;border:1px solid #3c4558;border-radius:8px;background:#202a3d;color:white;padding:8px 10px;margin:0;cursor:pointer;touch-action:manipulation}
#player.ds-v2 .playerbar #player-title{flex:1;min-width:0}#player.ds-v2.ds-compact #player-title{display:none}
#player.ds-v2 #ds-stage{flex:1;min-height:0;position:relative;display:flex;justify-content:center;align-items:stretch;overflow:hidden}
#player.ds-v2 #game{flex:none;width:var(--ds-screen,100%);height:100%;min-width:0;touch-action:none;}
#player.ds-v2 #game .ejs_virtualGamepad_parent{display:none!important;pointer-events:none!important}
#player.ds-v2 #game canvas{touch-action:none!important;pointer-events:auto!important}
#ds-controls{flex:none;position:relative;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:4px;padding:3px 8px 5px;user-select:none;-webkit-user-select:none;touch-action:none;--ds-button:clamp(27px,calc(10vw * var(--ds-scale,1)),46px);background:#111722;z-index:5}
#ds-controls .ds-left,#ds-controls .ds-right{display:grid;grid-template-columns:repeat(3,var(--ds-button));grid-template-rows:repeat(3,var(--ds-button));gap:2px;justify-content:center;align-content:center}
#ds-controls .ds-mid{display:flex;flex-direction:column;gap:4px;align-items:stretch}
#ds-controls button{touch-action:none;user-select:none;-webkit-user-select:none;pointer-events:auto;color:#f8f9ff;background:#303c52;border:1px solid #67748b;border-radius:9px;font:bold 14px system-ui;padding:0;min-width:0;min-height:0;box-shadow:none}
#ds-controls .ds-right button{border-radius:50%}#ds-controls .ds-mid button{min-height:25px;padding:3px 7px;font-size:10px}#ds-controls button.ds-down{background:#6f83cb;transform:scale(.95)}
#ds-controls .ds-up,#ds-controls .ds-x{grid-area:1/2}#ds-controls .ds-leftbtn,#ds-controls .ds-y{grid-area:2/1}#ds-controls .ds-rightbtn,#ds-controls .ds-a{grid-area:2/3}#ds-controls .ds-downbtn,#ds-controls .ds-b{grid-area:3/2}
#player.ds-overlay #ds-controls{position:absolute;left:0;right:0;bottom:calc(36px + var(--ds-offset,0px));background:transparent;pointer-events:none;opacity:.75}
#player.ds-overlay #ds-controls>*{pointer-events:none}
#player.ds-overlay #ds-controls button{background:#26334ed0}
#player.ds-v2 #ds-feedback{position:absolute;top:45px;left:50%;transform:translateX(-50%);width:max-content;max-width:90%;padding:7px 12px;z-index:10000;background:#25344a;color:#fff;font:13px system-ui;border-radius:9px;text-align:center;pointer-events:none}
#player.ds-v2 #ds-menu{position:absolute;z-index:9999;inset:45px 8px auto;max-height:calc(100% - 55px);overflow:auto;overscroll-behavior:contain;padding:14px;border:1px solid #43516b;border-radius:14px;background:#151d2b;color:#f5f7ff;box-shadow:0 12px 30px #0008;font:14px system-ui;touch-action:pan-y}
#ds-menu h2{margin:0 0 8px;font-size:17px}#ds-menu p{margin:6px 0;color:#b9c6df;font-size:12px}#ds-menu .ds-row{display:flex;flex-wrap:wrap;gap:7px;margin:8px 0;align-items:center}#ds-menu label{display:flex;align-items:center;gap:8px;margin:10px 0}#ds-menu select{background:#252e42;color:white;border:1px solid #52617c;border-radius:6px;padding:6px;max-width:65%}#ds-menu input[type=range]{min-width:70px;flex:1}#ds-menu button:disabled{opacity:.45}#ds-menu hr{border:0;border-top:1px solid #354158;margin:12px 0}#ds-menu #ds-close{float:right}#ds-continue{width:100%;margin:8px 0!important}
@media(orientation:landscape){#ds-controls{--ds-button:clamp(23px,calc(5.5vh * var(--ds-scale,1)),36px);padding:2px 10px}#player.ds-v2 .playerbar{min-height:34px}#player.ds-v2 .playerbar button{padding:5px 8px}#player.ds-v2 #ds-menu{inset:36px 8px auto;max-height:calc(100% - 44px)}}

/* V3: full-width display, native aspect ratio, controls stay in the allotted space. */
#player.ds-v2{background:#000}
#player.ds-v2 .playerbar{background:#080a10;position:relative;z-index:10}
#player.ds-v2 #ds-stage{align-items:center;container-type:size;background:#000}
#player.ds-v2 #game{width:min(var(--ds-screen,100%),calc(100cqh * 2 / 3));height:auto;aspect-ratio:2/3;max-height:100%;max-width:100%}
#player.ds-v2.ds-compact #game{--ds-screen:100%}
#player.ds-v2.ds-compact{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)}
#player.ds-v2.ds-compact #ds-controls{background:#000}
#player.ds-v2 #ds-controls{--ds-button:min(calc(10vw * var(--ds-scale,1)),calc((100vw - env(safe-area-inset-left) - env(safe-area-inset-right) - 100px)/6),calc(13dvh));flex-shrink:0}
#player.ds-v2 #ds-controls .ds-mid{display:grid;grid-template-columns:repeat(2,minmax(30px,1fr));gap:3px}
#player.ds-v2 #ds-controls .ds-mid button{font-size:clamp(10px,calc(11px * var(--ds-scale,1)),20px);min-height:clamp(22px,calc(25px * var(--ds-scale,1)),54px);padding:2px 4px}
#player.ds-v2 #ds-controls .ds-mid button:last-child{grid-column:1/-1}
#player.ds-v2 #ds-controls button{font-size:clamp(10px,calc(14px * var(--ds-scale,1)),27px)}
#player.ds-v2.ds-overlay #ds-controls{background:transparent;bottom:calc(env(safe-area-inset-bottom) + var(--ds-offset,0px));}
#player.ds-v2.ds-compact.ds-overlay #ds-controls{background:transparent}
@media(orientation:landscape){
 #player.ds-v2 #game{width:min(var(--ds-screen,100%),calc(100cqh * 8 / 3));aspect-ratio:8/3;}
 #player.ds-v2 #ds-controls{--ds-button:min(calc(7dvh * var(--ds-scale,1)),calc(14dvh),calc((100vw - 120px)/6));grid-template-columns:1fr auto 1fr;}
 #player.ds-v2 #ds-controls .ds-mid{display:flex;flex-direction:row;flex-wrap:wrap;justify-content:center;max-width:38vw;}
 #player.ds-v2 #ds-controls .ds-mid button{min-width:32px;}
 #player.ds-v2.ds-overlay #ds-controls{bottom:calc(env(safe-area-inset-bottom) + var(--ds-offset,0px));}
}
`;document.head.append(css);
const player=$('player');player.classList.add('ds-v2');
const stage=document.createElement('div');stage.id='ds-stage';$('game').before(stage);stage.append($('game'));
const controls=document.createElement('div');controls.id='ds-controls';controls.hidden=true;controls.innerHTML=`<div class="ds-left"><button class="ds-up" data-input="4" aria-label="Up">▲</button><button class="ds-leftbtn" data-input="6" aria-label="Left">◀</button><button class="ds-rightbtn" data-input="7" aria-label="Right">▶</button><button class="ds-downbtn" data-input="5" aria-label="Down">▼</button></div><div class="ds-mid"><button data-input="10">L</button><button data-input="11">R</button><button data-input="2">SELECT</button><button data-input="3">START</button><button data-input="14">MIC</button></div><div class="ds-right"><button class="ds-x" data-input="9">X</button><button class="ds-y" data-input="1">Y</button><button class="ds-a" data-input="8">A</button><button class="ds-b" data-input="0">B</button></div>`;stage.after(controls);
const bar=player.querySelector('.playerbar');const menuButton=document.createElement('button');menuButton.id='ds-open';menuButton.textContent='Menu';menuButton.hidden=true;bar.append(menuButton);
const hideButton=document.createElement('button');hideButton.id='ds-toggle';hideButton.textContent='Hide';hideButton.hidden=true;bar.insertBefore(hideButton,menuButton);
const feedback=document.createElement('div');feedback.id='ds-feedback';feedback.setAttribute('role','status');feedback.hidden=true;player.append(feedback);
const menu=document.createElement('section');menu.id='ds-menu';menu.hidden=true;menu.innerHTML=`<button id="ds-close">Close</button><h2>Game menu</h2><p id="ds-save-info">No internal save yet.</p><div class="ds-row"><button id="ds-save">Quick save</button><button id="ds-load">Quick load</button><button id="ds-auto-load">Load autosave</button></div><div class="ds-row"><button id="ds-export">Export quick save</button><button id="ds-import">Import old state</button><input id="ds-import-file" type="file" accept=".state,.savestate,.bin,application/octet-stream" hidden></div><hr><h2>Manual save slots</h2><label>Slot <select id="ds-slot"><option value="slot1">Slot 1</option><option value="slot2">Slot 2</option><option value="slot3">Slot 3</option><option value="slot4">Slot 4</option><option value="slot5">Slot 5</option></select></label><p id="ds-slot-info">Empty slot</p><div class="ds-row"><button id="ds-slot-save">Save to slot</button><button id="ds-slot-load">Load slot</button></div><label><input id="ds-auto" type="checkbox"> Auto-save every 60 seconds</label><hr><h2>Controls &amp; display</h2><label>Layout <select id="ds-layout"><option value="A">A · Below screens</option><option value="B">B · Overlay / hide</option></select></label><p id="ds-pad-info">Controller mode is automatic.</p><label>Screen width <input type="range" min="65" max="100" step="5" id="ds-size"></label><label>Button size <output id="ds-button-percent">100%</output> <input type="range" min="50" max="250" step="5" id="ds-button-size"></label><label>Overlay height <input type="range" min="0" max="85" step="5" id="ds-offset"></label><label><input id="ds-compact" type="checkbox"> Clean fullscreen-style view (keep Home &amp; Menu)</label><hr><h2>Xbox controller</h2><p>Left stick: movement · LT: L · RT: R · Menu (three lines): Start · View (two boxes): Select. Face buttons keep their existing mapping.</p><button id="ds-reset-pad">Apply Xbox mapping again</button><hr><h2>Performance</h2><label>Mode <select id="ds-performance"><option value="smooth">Smooth · no frame skip</option><option value="balanced">Balanced · skip 1</option><option value="fast">Low lag · skip 2</option></select></label><p>Native DS resolution. Frame skipping may make animation less smooth. Rotate your phone for side-by-side DS screens.</p>`;player.append(menu);
const continueButton=document.createElement('button');continueButton.id='ds-continue';continueButton.textContent='Continue playing';continueButton.hidden=true;$('play').after(continueButton);
let savedInfo={};
function readPrefs(){try{const p=JSON.parse(localStorage.getItem(prefKey())||'{}');if(['A','B'].includes(p.layout))prefs.layout=p.layout;if(['smooth','balanced','fast'].includes(p.performance))prefs.performance=p.performance;for(const k of ['auto','compact'])if(typeof p[k]==='boolean')prefs[k]=p[k];for(const [k,min,max] of [['size',65,100],['buttonSize',50,250],['offset',0,85]])if(Number.isFinite(p[k]))prefs[k]=Math.max(min,Math.min(max,p[k]));}catch{}}
function writePrefs(){try{localStorage.setItem(prefKey(),JSON.stringify(prefs));}catch{}}
function syncSettings(){for(const [id,key] of [['ds-layout','layout'],['ds-performance','performance'],['ds-size','size'],['ds-button-size','buttonSize'],['ds-offset','offset']])$(id).value=prefs[key];$('ds-auto').checked=prefs.auto;$('ds-compact').checked=prefs.compact;}
function currentSlot(){return slots.filter(slot=>savedInfo[slot]).sort((a,b)=>savedInfo[b].time-savedInfo[a].time)[0]||null;}
async function refreshSaveInfo(){if(!config||!db||!activeId)return;const turn=selectionVersion,id=config.sha256,core=ready?actualCore():config.core;try{const info={};for(const slot of slots){if(turn!==selectionVersion||activeId!==id||(loading&&!ready))return;const r=await operation('readonly',s=>s.get(`ds-state-v2:${id}:${core}:${slot}`));if(r?.data?.length)info[slot]={time:r.time,core:r.core};}if(turn!==selectionVersion||activeId!==id||(loading&&!ready))return;savedInfo=info;const fmt=r=>r?new Date(r.time).toLocaleString():'none';$('ds-save-info').textContent=`Quick: ${fmt(info.quick)} · Auto: ${fmt(info.auto)}`;$('ds-load').disabled=!info.quick;$('ds-auto-load').disabled=!info.auto;$('ds-export').disabled=!info.quick;continueButton.hidden=!rom||!currentSlot();if(!ready)renderSaveList();updateSlotMenu();}catch(e){console.warn('Save lookup failed',e);}}
function updateSlotMenu(){const v=$('ds-slot').value;const r=savedInfo[v];$('ds-slot-info').textContent=r?'Saved '+new Date(r.time).toLocaleString():'Empty slot';$('ds-slot-load').disabled=!r;}
async function saveState(slot,quiet=false){if(!ready||busy||!db||!gm()?.getState){if(!quiet)toast('Local saving unavailable. Use the emulator export option.');return false;}busy=true;try{const raw=await gm().getState();const bytes=raw instanceof ArrayBuffer?new Uint8Array(raw):ArrayBuffer.isView(raw)?new Uint8Array(raw.buffer,raw.byteOffset,raw.byteLength):null;if(!bytes?.length)throw Error('Empty state');const record={data:bytes.slice(),time:Date.now(),core:actualCore()};await operation('readwrite',s=>s.put(record,saveKey(slot)));savedInfo[slot]=record;await refreshSaveInfo();if(!quiet)toast('Saved on this device');return true;}catch(e){console.warn(e);if(!quiet)toast('Save failed. Existing saves were not removed.');return false;}finally{busy=false;}}
async function loadState(slot,ask=true){if(!ready||busy||!db||!gm()?.loadState)return false;if(ask&&!confirm('Load this save? Unsaved progress will be lost.'))return false;busy=true;try{const state=await operation('readonly',s=>s.get(saveKey(slot)));if(!state?.data?.length)throw Error('No matching save');await gm().loadState(new Uint8Array(state.data));lastLoad=Date.now();updateScreenMode(true);fitGame();toast('Save restored');menu.hidden=true;return true;}catch(e){console.warn(e);toast('Could not load that state.');return false;}finally{busy=false;}}
const held=new Map();const counts=new Map();
function release(id){const b=held.get(id);if(!b)return;held.delete(id);const n=Number(b.dataset.input),left=(counts.get(n)||1)-1;if(left<=0){counts.delete(n);b.classList.remove('ds-down');try{gm()?.simulateInput(0,n,0);}catch{}}else counts.set(n,left);}
function releaseAll(){for(const id of [...held.keys()])release(id);}
function press(id,b){if(!ready||!gm()?.simulateInput||!b)return;if(held.get(id)===b)return;release(id);const n=Number(b.dataset.input);held.set(id,b);const count=(counts.get(n)||0)+1;counts.set(n,count);b.classList.add('ds-down');if(count===1)gm().simulateInput(0,n,1);}
controls.addEventListener('pointerdown',e=>{const b=e.target.closest('button[data-input]');if(!b)return;e.preventDefault();try{b.setPointerCapture(e.pointerId);}catch{}press(e.pointerId,b);});
controls.addEventListener('pointermove',e=>{if(!held.has(e.pointerId))return;const current=held.get(e.pointerId);if(!current.closest('.ds-left'))return;const b=document.elementFromPoint(e.clientX,e.clientY)?.closest('.ds-left button');if(b&&b!==current)press(e.pointerId,b);});
for(const ev of ['pointerup','pointercancel','lostpointercapture'])window.addEventListener(ev,e=>release(e.pointerId),true);
window.addEventListener('blur',releaseAll);document.addEventListener('visibilitychange',()=>{if(document.hidden)releaseAll();});
const landscape=()=>window.matchMedia('(orientation: landscape)').matches;
const screenMode=()=>landscape()?'left/right':'top/bottom';
let appliedScreenMode=null;
function updateScreenMode(force=false){
 if(!ready||(!force&&appliedScreenMode===screenMode()))return;
 try{const m=gm();if(typeof m?.setVariable!=='function')return;m.setVariable('desmume_screens_layout',screenMode());appliedScreenMode=screenMode();}catch(e){console.warn('Screen layout unavailable',e);}
}
function fitGame(){
 const w=stage.clientWidth,h=stage.clientHeight;if(!w||!h)return;
 const ratio=landscape()?8/3:2/3,limit=prefs.compact?1:prefs.size/100;
 const width=Math.floor(Math.min(w*limit,h*ratio));
 const ww=width+'px',hh=Math.floor(width/ratio)+'px';if($('game').style.width!==ww)$('game').style.width=ww;if($('game').style.height!==hh)$('game').style.height=hh;
}
let rotationTimer;
function viewportChanged(){clearTimeout(rotationTimer);rotationTimer=setTimeout(()=>{updateScreenMode();fitGame();},80);}
window.addEventListener('resize',viewportChanged);window.addEventListener('orientationchange',viewportChanged);
if(typeof ResizeObserver!=='undefined')new ResizeObserver(()=>fitGame()).observe(stage);
// Set the native EmulatorJS mapping, rather than introducing a second input polling loop.
const requestedPad={2:'SELECT',3:'START',4:'LEFT_STICK_Y:-1',5:'LEFT_STICK_Y:+1',6:'LEFT_STICK_X:-1',7:'LEFT_STICK_X:+1',10:'LEFT_BOTTOM_SHOULDER',11:'RIGHT_BOTTOM_SHOULDER'};
function defaultXboxControls(){
 const keys={0:'x',1:'s',2:'v',3:'enter',4:'up arrow',5:'down arrow',6:'left arrow',7:'right arrow',8:'z',9:'a',10:'q',11:'e',12:'tab',13:'r',16:'h',17:'f',18:'g',19:'t',20:'l',21:'j',22:'k',23:'i',24:'1',25:'2',26:'3',27:'add',28:'space',29:'subtract'};
 const defaults={0:'BUTTON_2',1:'BUTTON_4',8:'BUTTON_1',9:'BUTTON_3',...requestedPad};
 const p={};for(const [i,k] of Object.entries(keys))p[i]={value:k};for(const [i,v] of Object.entries(defaults)){p[i]??={};p[i].value2=v;}return {0:p,1:{},2:{},3:{}};
}
function applyXboxMapping(){
 const e=window.EJS_emulator, p=e?.controls?.[0];if(!p)return false;
 // Remove duplicate triggers and analog actions, preserving the face buttons and keyboard mappings.
 const labels=new Set(Object.values(requestedPad));
 for(let i=0;i<30;i++){if(!p[i])continue;const v=p[i].value2;if(labels.has(v)|| (i>=16&&i<=19) || v===6||v===7||v===8||v===9)delete p[i].value2;}
 for(const [i,v] of Object.entries(requestedPad)){p[i]??={};p[i].value2=v;}
 // Remove mappings that could turn left-stick directions into analog/stylus input.
 try{e.saveSettings?.();e.frontend?.checkGamepadInputs?.();}catch(err){console.warn('Mapping persistence',err);}
 return true;
}
$('ds-reset-pad').onclick=()=>toast(applyXboxMapping()?'Xbox mapping applied':'Controller mapping unavailable in this engine');
function applyLayout(){releaseAll();const show=ready&&!controllerConnected&&(prefs.layout==='A'||!overlayHidden);controls.hidden=!show;hideButton.hidden=!ready||controllerConnected||prefs.layout!=='B';hideButton.textContent=overlayHidden?'Show':'Hide';player.classList.toggle('ds-overlay',prefs.layout==='B'&&!controllerConnected);player.classList.toggle('ds-compact',prefs.compact);player.style.setProperty('--ds-screen',prefs.size+'%');player.style.setProperty('--ds-scale',prefs.buttonSize/100);player.style.setProperty('--ds-offset',prefs.offset+'px');$('ds-pad-info').textContent=controllerConnected?'Controller connected: on-screen controls automatically hidden.':'No controller detected. A/B layout active.';$('ds-button-percent').textContent=prefs.buttonSize+'%';updateScreenMode();requestAnimationFrame(()=>{fitGame();window.dispatchEvent(new Event('resize'));});}
function pad(){try{const p=Array.from(navigator.getGamepads?.()||[]).find(x=>x?.connected!==false&&x);const next=!!p;$('controller').textContent=next?'Controller detected: '+p.id:'Connect a compatible controller in Bluetooth, then press a controller button.';if(next!==controllerConnected){controllerConnected=next;applyLayout();if(ready)toast(next?'Controller mode · touch buttons hidden':'Touch controls restored');}}catch{}}
window.addEventListener('gamepadconnected',pad);window.addEventListener('gamepaddisconnected',pad);setInterval(()=>{if(!document.hidden)pad();},1000);
function performanceOptions(){return {desmume_screens_layout:screenMode(),desmume_internal_resolution:'256x192',desmume_frameskip:({smooth:'0',balanced:'1',fast:'2'})[prefs.performance],desmume_pointer_mouse:'enabled',desmume_pointer_type:'touch',lockMouse:'disabled','save-state-location':'browser','virtual-gamepad':'disabled'};}
function applyPerformance(){try{const e=window.EJS_emulator;const m=gm();if(!m)return;const opt=performanceOptions();for(const k of ['desmume_pointer_mouse','desmume_pointer_type','desmume_frameskip'])m.setVariable?.(k,opt[k]);e.enableMouseLock=false;}catch(err){console.warn('Performance/touch option error',err);}}
for(const [id,key] of [['ds-layout','layout'],['ds-performance','performance'],['ds-size','size'],['ds-button-size','buttonSize'],['ds-offset','offset']])$(id).addEventListener('change',e=>{prefs[key]=e.target.type==='range'?Number(e.target.value):e.target.value;if(key==='layout')overlayHidden=false;writePrefs();if(key==='performance'){applyPerformance();toast('Performance mode changed');}else applyLayout();});
$('ds-auto').addEventListener('change',e=>{prefs.auto=e.target.checked;writePrefs();});$('ds-compact').addEventListener('change',e=>{prefs.compact=e.target.checked;writePrefs();applyLayout();});
hideButton.onclick=()=>{overlayHidden=!overlayHidden;applyLayout();};menuButton.onclick=()=>{releaseAll();menu.hidden=!menu.hidden;refreshSaveInfo();};$('ds-close').onclick=()=>{menu.hidden=true;};
$('ds-slot').onchange=updateSlotMenu;$('ds-slot-save').onclick=()=>{const slot=$('ds-slot').value;if(!savedInfo[slot]||confirm('Replace this save slot?'))saveState(slot);};$('ds-slot-load').onclick=()=>loadState($('ds-slot').value);
$('ds-save').onclick=()=>saveState('quick');$('ds-load').onclick=()=>loadState('quick');$('ds-auto-load').onclick=()=>loadState('auto');
$('ds-export').onclick=async()=>{try{const state=await operation('readonly',s=>s.get(saveKey('quick')));if(!state?.data)throw Error('No save');const url=URL.createObjectURL(new Blob([state.data],{type:'application/octet-stream'}));const a=document.createElement('a');a.href=url;a.download=`${config.appId}-quick.state`;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}catch{toast('No quick save to export');}};
$('ds-import').onclick=()=>$('ds-import-file').click();$('ds-import-file').onchange=async e=>{const f=e.target.files[0];e.target.value='';if(!f||!ready||busy)return;if(!confirm('Load this existing state? Unsaved progress will be lost. Only use a state from this same game and emulator core.'))return;busy=true;try{if(f.size>128*1024*1024||!f.size)throw Error('Invalid size');const data=new Uint8Array(await f.arrayBuffer());await gm().loadState(data);lastLoad=Date.now();updateScreenMode(true);fitGame();toast('State imported. Use Quick save to keep it internally.');menu.hidden=true;}catch(err){console.warn(err);toast('Could not import this save');}finally{busy=false;}};
setInterval(()=>{if(ready&&prefs.auto&&!document.hidden&&Date.now()-lastLoad>=60000&&!window.EJS_emulator?.paused)saveState('auto',true);},60000);
let bootTimers=[],bootURL=null,bootStatus='idle';
function bootMessage(message,retry=false){if(ready)return;$('engine-status').hidden=false;$('engine-status').textContent=message;$('engine-retry').hidden=!retry;}
function clearBootTimers(){for(const t of bootTimers)clearTimeout(t);bootTimers=[];}
function retryBoot(){
 if(!activeId||ready)return;
 try{sessionStorage.setItem(RETRY_KEY,JSON.stringify({id:activeId,slot:resumeSlot}));}catch{}
 clearBootTimers();location.reload();
}
$('engine-retry').onclick=retryBoot;
function start(slot=null){
 if(!rom||!config||!activeId||loading)return;
 // Do not reject an offline launch: the pinned engine may already be cached.
 resumeSlot=slot;loading=true;ready=false;bootStatus='loading';iconQueue=[];
 $('home').hidden=true;player.hidden=false;
 bootMessage('Starting game…');fitGame();requestAnimationFrame(fitGame);
 const url=URL.createObjectURL(rom);bootURL=url;
 Object.assign(window,{
  EJS_player:'#game',EJS_gameUrl:url,EJS_gameName:config.name+'-'+config.sha256.slice(0,16),
  EJS_gameID:config.gameId,EJS_core:config.core,EJS_controlScheme:'nds',EJS_pathtodata:ENGINE_CDN,
  EJS_color:config.color,EJS_threads:false,EJS_defaultControls:defaultXboxControls(),
  EJS_defaultOptions:performanceOptions(),EJS_startOnLoaded:true,EJS_askBeforeExit:false,
  EJS_ready:()=>{if(!ready&&bootStatus!=='failed'){bootStatus='starting';bootMessage('Engine ready. Starting game… If prompted, tap to start.');}},
  EJS_onGameStart:()=>{
   ready=true;bootStatus='ready';clearBootTimers();lastLoad=Date.now();$('engine-status').hidden=true;
   $('engine-retry').hidden=true;menuButton.hidden=false;
   applyPerformance();updateScreenMode(true);applyXboxMapping();pad();applyLayout();
   // Restore a requested state before scanning the other potentially large save states.
   if(resumeSlot){const chosen=resumeSlot;resumeSlot=null;setTimeout(()=>loadState(chosen,false),350);}
   // Scan additional save states only if the player opens the menu, not during boot.
  },EJS_onExit:()=>location.reload()
 });
 const script=document.createElement('script');script.src=ENGINE_CDN+'loader.js';
 script.onload=()=>{if(bootStatus==='loading')bootMessage('Loading emulator core and game…');};
 script.onerror=()=>{bootStatus='failed';clearBootTimers();bootMessage('Could not download the emulator. Check your connection and retry.',true);};
 bootTimers=[
  setTimeout(()=>{if(!ready&&bootStatus!=='failed')bootMessage('Still loading the game. The first launch may take longer. If prompted, tap to start.',true);},12000),
  setTimeout(()=>{if(!ready&&bootStatus!=='failed')bootMessage('The emulator is taking unusually long. Retry the launch or check your connection.',true);},40000)
 ];
 document.body.appendChild(script);
}
window.addEventListener('pagehide',()=>{if(bootURL){URL.revokeObjectURL(bootURL);bootURL=null;}},{once:true});
$('play').addEventListener('click',()=>start(retrySlot));continueButton.onclick=()=>start(currentSlot());
$('exit').addEventListener('click',async()=>{if(busy){toast('Saving or loading. Try again after it finishes.');return;}if(ready&&!confirm('Return to library? Save your progress first.'))return;releaseAll();location.reload();});
init();
