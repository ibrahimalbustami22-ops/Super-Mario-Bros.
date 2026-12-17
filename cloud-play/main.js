import {initializeApp} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {initializeAuth,inMemoryPersistence,signInAnonymously} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {CLOUD_URL} from './config.js?v=joinfix-1';
const $=id=>document.getElementById(id);
const status=text=>{for(const id of ['status','playInfo','hostHelp'])if($(id).textContent!==text)$(id).textContent=text;};
const config={apiKey:'AIzaSyAjJBrkf-o5lhCZZDRLnLKEVdmDx9N94wo',authDomain:'nintendo-ds-online.firebaseapp.com',databaseURL:'https://nintendo-ds-online-default-rtdb.firebaseio.com',projectId:'nintendo-ds-online',appId:'1:157232469508:web:e4c600db85e7d504254751'};
// Private invite = opaque room ID plus server-generated secret. The server verifies both.
function parseInvite(value){const match=String(value).trim().match(/(?:#room=|^)([a-f0-9]{32})\.([A-Za-z0-9_-]{32})$/i);return match?{code:match[1].toLowerCase(),secret:match[2]}:null;}
const cloud=CLOUD_URL.trim().replace(/\/+$/,'');
let cloudReady=false;
try{const u=new URL(cloud);cloudReady=u.protocol==='https:'&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{}
let authInstance,authPending;let user,library,games=[],file=null,role=null,key='',code='',busy=false,version=0,inputBusy=false,dirty=true,lastInput='',lastFrame=0;
let selection=0;const canvas=$('screen'),ctx=canvas.getContext('2d',{alpha:false});ctx.imageSmoothingEnabled=false;
const backing=document.createElement('canvas');backing.width=256;backing.height=384;
const backingCtx=backing.getContext('2d',{alpha:false});backingCtx.imageSmoothingEnabled=false;
const wideBacking=document.createElement('canvas');wideBacking.width=512;wideBacking.height=192;
const wideCtx=wideBacking.getContext('2d',{alpha:false});wideCtx.imageSmoothingEnabled=false;
let wideLayout=false,immersive=false,nativeFullscreen=false,roomMode='cartridge',roomCapacity=2;
let controllerPresent=false,autoImmersive=false,focusActive=true;
let soundWanted=true,audioCtx=null,audioSocket=null,audioRetry=0,audioReady=false,audioNext=0,audioExpected=null,audioAttempts=0,audioUnavailable=false,audioFormat="s16le-stereo";const audioNodes=new Set();
const SYSTEM_FILES=[['bios7','bios7.bin',[16384]],['bios9','bios9.bin',[4096]],['firmware','firmware.bin',[262144,524288]]];
let lastInputAt=0,inputRetry=0,inputRAF=0,urgentDirty=false,lastHttpEdge=0,lastControlProbe=0;
let inputRevision=0,lastEdgeMask=0,lastEdgeTouch=false;const releaseTimers=new Set();const contacts=new Map(),keysDown=new Set();
let controlSocket=null,controlReady=false,controlLatency=null,inputSequence=0;
const inputTimes=new Map(),pressTimes=new Map();
let lastSentMask=0,lastSentTouch=false,pressFrameMs=null,pressFrameAt=0,coreWaitMs=null,serverFrameMs=null,decodeMs=null;
let keyboard=0,pad=0,pointers=new Map(),touchId=null,x=0,y=0,touch=false;
let streamSocket=null,streamDecoder=null,streamReady=false,streamMode='connecting',streamFrames=0,streamSample=0;
let pendingDisplay=null,displayRAF=0,streamTarget=60,pendingRate=0,rateSentAt=0,streamStarted=0,pingMs=null,videoAverage=null,minimumPing=null,slowSamples=0,goodSamples=0,retried60=false,lastKeyRequest=0,lastRateChange=0,lastVideoAck=null;
let backendReady=null,backendBuild='';
let pacedStream=false,streamGeneration=0,desiredRate=60,desiredQuality='balanced',streamQuality=null,qualitySupported=false,qualityPending=null,qualitySentAt=0,qualityChangedAt=0,liveBaseline=null,liveBehind=null,staleSince=0,lastVideoRepair=0,videoRepairs=0,lastControlRepair=0;
const clock=()=>performance.now();
async function checkBackend(){
  if(!cloudReady)return;
  try{
    const r=await deadline(fetch(cloud+'/',{cache:'no-store',referrerPolicy:'no-referrer'}),5000,'Server check timed out');
    if(!r.ok)return;
    const d=await r.json();backendBuild=typeof d.build==='string'?d.build:'';backendReady=d.audio===true&&d.inputProtocol>=3;
    const msg=$('serverBuild');msg.hidden=backendReady&&d.pacedVideo===1;
    if(!backendReady)msg.textContent='Cloud server update required. Upload both Python files to GitHub’s cloud folder and wait for Railway. The old server has no audio and misses quick taps.';
    else if(d.pacedVideo!==1)msg.textContent='Smooth racing server update is not deployed yet. Upload the two Python files to the cloud folder and wait for Railway.';
    else msg.textContent='';
    if(backendReady&&soundWanted){audioUnavailable=false;audioAttempts=0;if(gameActive()&&audioCtx?.state==='running')openAudio(version);}
    updateSoundUI();
  }catch{}
}
function update(){
  // Keep buttons actionable so missing requirements show an explanation rather than a dead control.
  $('host').disabled=busy||!!role;$('join').disabled=busy||!!role;
  $('game').disabled=busy||!!role;$('file').disabled=busy||!!role;$('joinCode').disabled=busy||!!role;$('playerCount').disabled=busy||!!role;$('playMode').disabled=busy||!!role;$('wfcAccess').disabled=busy||!!role;for(const [id] of SYSTEM_FILES)$(id).disabled=busy||!!role;
}
function deadline(p,ms,message){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms);})]).finally(()=>clearTimeout(timer));}
function rec(k){return deadline(new Promise((resolve,reject)=>{if(!library)return reject(Error('Library unavailable'));const r=library.transaction('roms','readonly').objectStore('roms').get(k);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);}),7000,'Local game library did not respond. Select the .nds file directly.');}
function ensureAuth(){
  if(user)return Promise.resolve(user);
  if(!authPending){
    const pending=Promise.resolve().then(()=>{if(!authInstance){const app=initializeApp(config);authInstance=initializeAuth(app,{persistence:inMemoryPersistence});}return signInAnonymously(authInstance);}).then(result=>{user=result.user;return user;});
    authPending=pending;pending.then(()=>{if(authPending===pending)authPending=null;},()=>{if(authPending===pending)authPending=null;});
  }
  return deadline(authPending,15000,'Firebase sign-in timed out. Check your connection, then try again.');
}
async function readLibrary(){
  try{library=await deadline(new Promise((resolve,reject)=>{const r=indexedDB.open('ds-app-studio-v1',1);r.onupgradeneeded=()=>r.transaction.abort();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);r.onblocked=()=>reject(Error('Local library is blocked'));}),7000,'Local library did not respond');
    const c=await rec('ds-library-v4:catalog');games=Array.isArray(c)?c.filter(g=>typeof g?.name==='string'&&typeof g?.sha256==='string'):[];
    for(const g of games){const o=document.createElement('option');o.value=g.sha256;o.textContent=g.name;$('game').append(o);}
  }catch{}
}
function setPlayMode(mode){
  const wasWfc=!$('wfcSetup').hidden,isWfc=mode==='wfc';
  $('playMode').value=mode;$('downloadFiles').hidden=mode!=='download';$('wfcSetup').hidden=!isWfc;
  const solo=$('playerCount').querySelector('option[value="1"]');solo.disabled=!isWfc;solo.hidden=!isWfc;
  $('countLabel').textContent=isWfc?'Virtual consoles (physical DS players join in game)':'Total players';
  if(isWfc&&!wasWfc)$('playerCount').value='1';else if(!isWfc&&$('playerCount').value==='1')$('playerCount').value='2';
  $('host').textContent=isWfc?'Start WFC session':'Create private room';
}
$('playMode').onchange=()=>setPlayMode($('playMode').value);
async function suggestDownload(game,seq,name=''){
  // Mario Party DS has game code A8T + region. Never switch selection after another file is picked.
  let marioParty=/mario[\s_\-]*party/i.test(name);
  try{const header=new Uint8Array(await game.slice(12,16).arrayBuffer());marioParty ||= String.fromCharCode(...header).startsWith('A8T');}catch{}
  if(seq!==selection||busy||role||!marioParty)return;
  setPlayMode('download');status('Mario Party DS uses Download Play. Select your own three DS system files below.');
}
$('game').onchange=async()=>{const seq=++selection;file=null;$('file').value='';update();try{const k=$('game').value;if(!k)return;const f=await rec(k);if(seq!==selection)return;if(!(f instanceof Blob)||!f.size)throw Error('Game file not found. Select it manually.');file=f;if(user&&cloudReady)status('Game selected.');if($('playMode').value==='download')setPlayMode('cartridge');void suggestDownload(f,seq,games.find(g=>g.sha256===k)?.name||'');}catch(e){status(e.message);}finally{update();}};
$('file').onchange=()=>{selection++;const f=$('file').files[0];file=f&&f.size?f:null;$('game').value='';if(file)status('Game selected: '+f.name+'.');else status('Select your .nds game file.');if($('playMode').value!=='wfc')setPlayMode('cartridge');if(file)void suggestDownload(file,selection,f.name);update();};
for(const [id,name,sizes] of SYSTEM_FILES)$(id).onchange=()=>{const selected=$(id).files[0];if(!selected){status('Select '+name+'.');return;}if(!sizes.includes(selected.size)){status(name+' has '+selected.size.toLocaleString()+' bytes; expected '+sizes.map(n=>n.toLocaleString()).join(' or ')+' bytes.');return;}status(name+' selected ('+selected.size.toLocaleString()+' bytes).');};
async function api(endpoint,opts={},firebase=false){
  if(!cloudReady)throw Error('Cloud service URL has not been configured');
  const token=firebase?await user.getIdToken():key;
  const headers=new Headers(opts.headers||{});headers.set('Authorization','Bearer '+token);
  const r=await fetch(cloud+endpoint,{...opts,headers,cache:'no-store',referrerPolicy:'no-referrer'});
  if(!r.ok){let d;try{d=await r.json();}catch{}const err=Error(typeof d?.detail==='string'?d.detail:'Cloud service error '+r.status);err.status=r.status;throw err;}
  return r;
}
const json=(body)=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const endpoint=(suffix='')=>'/api/rooms/'+code+suffix;
const active=t=>{if(t!==version)throw Error('Room closed');};
function display(){
  $('setup').hidden=true;$('room').hidden=false;$('copy').disabled=true;$('roomLink').value='';
  $('play').hidden=true;$('stats').textContent='Starting cloud emulator…';resetControls();applyLayout();
}
function play(t){
  active(t);busy=false;inputSequence=0;pressTimes.clear();lastSentMask=0;lastSentTouch=false;pressFrameMs=coreWaitMs=serverFrameMs=decodeMs=null;pressFrameAt=0;liveBaseline=liveBehind=null;staleSince=lastVideoRepair=lastControlRepair=videoRepairs=0;desiredRate=$('videoSpeed').value==='30'?30:60;desiredQuality=$('videoSpeed').value==='auto'?'balanced':'high';inputBusy=false;lastInputAt=0;$('play').hidden=false;$('playInvite').hidden=role!=='host'||roomCapacity<2;if(roomCapacity===1)$('room').hidden=true;update();applyLayout();backingCtx.fillStyle='#000';backingCtx.fillRect(0,0,256,384);paintDisplay();lastFrame=0;streamFrames=0;streamSample=Date.now();openControls(t);openStream(t);void checkBackend();audioAttempts=0;audioUnavailable=false;void unlockAudio();poll(t);
}
async function host(){
  if(busy||role)return;
  void unlockAudio();
  if(!cloudReady){status('Cloud server is not configured.');return;}
  // Some mobile pickers restore a FileList without delivering a change event.
  const picked=$('file').files[0];if(picked&&picked.size){if(!/\.nds$/i.test(picked.name)){status('Select a DS game ending in .nds. Selected: '+picked.name);return;}file=picked;}
  if(!file){status('Select your .nds game above, not just the system files.');return;}
  if(file.size<512||file.size>128*1024*1024){status('Choose a DS game file up to 128 MB. Selected file: '+file.size.toLocaleString()+' bytes.');return;}
  const mode=$('playMode').value;
  const wfcCode=mode==='wfc'?$('wfcAccess').value:'';
  if(mode==='wfc'){
    if(wfcCode.length<20){status('Enter the private WFC access code configured in Railway (at least 20 characters).');return;}
    try{const header=new Uint8Array(await file.slice(12,16).arrayBuffer());if(String.fromCharCode(...header).startsWith('A8T')){status('Mario Party DS uses Download Play, not Nintendo WFC. Choose a WFC-enabled game such as Mario Kart DS.');return;}}catch{}
    if(busy||role)return;
  }
  const systemFiles=mode==='download'?SYSTEM_FILES.map(([id,name,sizes])=>({name,sizes,file:$(id).files[0]})):[];
  for(const part of systemFiles){if(!part.file){status('Select '+part.name+' before creating a Download Play room.');return;}if(!part.sizes.includes(part.file.size)){status(part.name+' has '+part.file.size.toLocaleString()+' bytes; expected '+part.sizes.map(n=>n.toLocaleString()).join(' or ')+' bytes. Choose the correct backup.');return;}}
  role='host';roomMode=mode;busy=true;const t=++version;update();display();
  try{
    status('Signing in to Firebase…');await ensureAuth();active(t);
    status('Starting cloud service…');
    const players=Number($('playerCount').value);
    const result=await (await api('/api/rooms',json({size:file.size,players,mode,...(mode==='wfc'?{wfcCode}:{})}),true)).json();
    if(mode==='wfc')$('wfcAccess').value='';
    active(t);code=result.code;key=result.key;
    const capacity=result.capacity||2;roomCapacity=capacity;if(capacity!==players)throw Error('The cloud has not deployed the selected console count. Wait for its deployment.');
    if(mode!=='cartridge'&&result.mode!==mode)throw Error('The cloud server has not deployed '+(mode==='wfc'?'Nintendo WFC':'Download Play')+' yet.');
    for(const part of systemFiles){
      status('Uploading private DS system file: '+part.name);
      await api(endpoint('/system/'+part.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:part.file});active(t);
    }
    const chunk=512*1024;
    for(let offset=0;offset<file.size;offset+=chunk){
      active(t);status('Uploading game to private cloud session: '+Math.round(offset*100/file.size)+'%');
      const blob=file.slice(offset,offset+chunk);
      await api(endpoint('/upload/'+offset),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:blob});
      active(t);
    }
    status('Booting '+capacity+' DS consoles…');await api(endpoint('/start'),{method:'POST'});active(t);
    const link=new URL(location.href);link.hash='room='+code+'.'+result.invite;link.search='';$('roomLink').value=link.href;$('copy').disabled=false;
    status(mode==='wfc'?'WFC console ready. Open Nintendo WFC in your game; use friend codes with the physical DS.':'Private room ready. Share the same invite with up to '+(capacity-1)+' other players.');
    play(t);
  }catch(e){if(t===version)await end('Could not host: '+e.message);}
}
async function join(){
  if(busy||role)return;
  void unlockAudio();
  if(!cloudReady){status('Cloud server is not configured.');return;}
  const invite=parseInvite($('joinCode').value);
  if(!invite){status('Paste the full private invite link from Player 1. Old room codes no longer work.');return;}
  role='guest';busy=true;const t=++version;code=invite.code;update();display();
  try{
    status('Signing in to Firebase…');await ensureAuth();active(t);
    status('Connecting to your private cloud console…');
    const result=await (await api(endpoint('/join'),json({invite:invite.secret}),true)).json();active(t);key=result.key;roomMode=result.mode||'cartridge';roomCapacity=result.capacity||2;
    $('roomLink').value=location.origin+location.pathname+'#room='+code+'.'+invite.secret;
    play(t);
  }catch(e){if(t===version)await end('Could not join: '+e.message);}
}
async function end(message='Left room.'){
  const oldKey=key,oldCode=code;
  resetControls();changed(true);version++;closeControls();closeStream();closeAudio();if(audioCtx?.state==='running')void audioCtx.suspend().catch(()=>{});role=null;key='';code='';busy=false;inputBusy=false;controllerPresent=false;autoImmersive=false;document.body.classList.remove('controller-playing');
  exitFullscreen();resetControls();$('play').hidden=true;applyLayout();roomMode='cartridge';roomCapacity=2;$('room').hidden=true;$('setup').hidden=false;status(message);update();
  if(oldKey&&oldCode){try{await fetch(cloud+'/api/rooms/'+oldCode,{method:'DELETE',headers:{Authorization:'Bearer '+oldKey},cache:'no-store',referrerPolicy:'no-referrer'});}catch{}}
}
$('host').onclick=host;$('join').onclick=join;$('leave').onclick=()=>end();$('playLeave').onclick=()=>end();
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('roomLink').value);status('Invite copied.');}catch{$('roomLink').select();status('Copy the selected invite.');}};
$('playInvite').onclick=()=>$('copy').click();
const landscapeQuery=matchMedia('(orientation: landscape)');
try{const pref=localStorage.getItem('ds-cloud-layout');if(['auto','portrait','landscape'].includes(pref))$('layoutMode').value=pref;
  if(localStorage.getItem('ds-cloud-controller')==='touch')$('controllerMode').value='touch';
  if(localStorage.getItem('ds-cloud-fullsize')==='fill')$('fullSize').value='fill';
  soundWanted=localStorage.getItem('ds-cloud-sound')!=='off';}catch{}
const playEl=$('play'),holder=$('screenHolder');
const getFullscreen=()=>document.fullscreenElement||document.webkitFullscreenElement||null;
function updateFullscreen(){
  document.body.classList.toggle('fullscreen-playing',immersive&&!playEl.hidden);
  document.body.classList.toggle('fill-playing',immersive&&$('fullSize').value==='fill');
  $('fullscreenToggle').textContent=immersive?'Exit fullscreen':'⛶ Fullscreen';
  $('fullscreenToggle').setAttribute('aria-pressed',String(immersive));
  applyLayout();
}
function enterFullscreen(native=true){
  if(playEl.hidden||immersive)return;
  releaseTouches();immersive=true;updateFullscreen();
  // Automatic controller entry must work even without a native fullscreen user gesture.
  if(!native)return;
  const request=playEl.requestFullscreen||playEl.webkitRequestFullscreen;
  if(request){try{Promise.resolve(request.call(playEl)).catch(()=>{});}catch{}}
}
function exitFullscreen(){
  releaseTouches();immersive=false;nativeFullscreen=false;autoImmersive=false;
  if(getFullscreen()===playEl){const exit=document.exitFullscreen||document.webkitExitFullscreen;if(exit){try{Promise.resolve(exit.call(document)).catch(()=>{});}catch{}}}
  updateFullscreen();
}
function fullscreenChanged(){
  const actual=getFullscreen()===playEl;
  if(actual&&playEl.hidden){exitFullscreen();return;}
  if(actual){nativeFullscreen=true;releaseTouches();immersive=true;updateFullscreen();}
  else if(nativeFullscreen){nativeFullscreen=false;immersive=false;autoImmersive=false;updateFullscreen();}
}
$('fullscreenToggle').onclick=()=>immersive?exitFullscreen():enterFullscreen();
$('exitImmersive').onclick=exitFullscreen;
document.addEventListener('fullscreenchange',fullscreenChanged);
document.addEventListener('webkitfullscreenchange',fullscreenChanged);
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&immersive&&!getFullscreen()){e.preventDefault();exitFullscreen();}});
function fitScreen(){
  if(playEl.hidden)return;
  const fixed=wideLayout||immersive;
  if(!fixed){canvas.style.width=canvas.style.height='';return;}
  const w=wideLayout?512:256,h=wideLayout?192:384;
  const scale=Math.min(holder.clientWidth/w,holder.clientHeight/h);
  if(immersive&&$('fullSize').value==='fill'){canvas.style.width=holder.clientWidth+'px';canvas.style.height=holder.clientHeight+'px';return;}
  if(scale>0){const width=Math.floor(w*scale)+'px',height=Math.floor(h*scale)+'px';
    if(canvas.style.width!==width)canvas.style.width=width;if(canvas.style.height!==height)canvas.style.height=height;}
}
let layoutRAF=0;
function applyLayout(){
  const mode=$('layoutMode').value;
  const vv=window.visualViewport;const vw=vv?.width||window.innerWidth,vh=vv?.height||window.innerHeight;
  // The actual visible viewport is more reliable than orientation media queries during iOS fullscreen rotation.
  const wideViewport=Number.isFinite(vw)&&Number.isFinite(vh)&&Math.abs(vw-vh)>8?vw>vh:landscapeQuery.matches;
  const wide=!playEl.hidden&&(mode==='landscape'||(mode==='auto'&&wideViewport));
  if(!playEl.hidden){playEl.style.setProperty?.('--play-width',Math.floor(vw)+'px');playEl.style.setProperty?.('--play-height',Math.floor(vh)+'px');}
  $('layoutOverlay').textContent=mode==='auto'?'Auto '+(wide?'↔':'↕'):mode==='landscape'?'Wide ↔':'Tall ↕';
  $('layoutOverlay').setAttribute('aria-label','Screen layout: '+mode+'. Tap to change.');
  document.body.classList.toggle('landscape-playing',wide);
  document.body.classList.toggle('controller-playing',controllerPresent&&!playEl.hidden);
  if(wide!==wideLayout){
    // A rotated finger must not remain held. Preserve keyboard and controller input.
    releaseTouches();wideLayout=wide;canvas.width=wide?512:256;canvas.height=wide?192:384;
    ctx.imageSmoothingEnabled=false;paintDisplay();
  }
  // Most phones benefit from putting the two pads at opposite ends of a short bottom dock
  // when it gives the screens more space. Wider displays retain the outer-edge side pads.
  const keySize=Math.max(27,Math.min(vw*.058,vh*.13,50));
  const sideWidth=Math.max(0,vw-2*(3*keySize+6)-24);
  const sideScale=Math.min(sideWidth/512,vh/192);
  const dockScale=Math.min((vw-12)/512,Math.max(0,vh-(3*keySize+14)-(immersive?0:80))/192);
  document.body.classList.toggle('bottom-dock',wide&&!controllerPresent&&dockScale>sideScale*1.13);
  fitScreen();if(!layoutRAF)layoutRAF=requestAnimationFrame(()=>{layoutRAF=0;fitScreen();});
}
$('fullSize').onchange=()=>{try{localStorage.setItem('ds-cloud-fullsize',$('fullSize').value);}catch{}updateFullscreen();};
$('layoutMode').onchange=()=>{try{localStorage.setItem('ds-cloud-layout',$('layoutMode').value);}catch{}applyLayout();};
$('layoutOverlay').onclick=()=>{const modes=['auto','landscape','portrait'];const mode=$('layoutMode');mode.value=modes[(modes.indexOf(mode.value)+1)%modes.length];mode.onchange();};
$('controllerMode').onchange=()=>{try{localStorage.setItem('ds-cloud-controller',$('controllerMode').value);}catch{}if($('controllerMode').value==='touch')updateController(false);};
let rotationTimers=[];
function refreshRotation(){
  applyLayout();for(const t of rotationTimers)clearTimeout(t);
  rotationTimers=[setTimeout(applyLayout,80),setTimeout(applyLayout,300)];
}
window.addEventListener('resize',refreshRotation);
window.visualViewport?.addEventListener('resize',refreshRotation);
landscapeQuery.addEventListener?.('change',refreshRotation);
window.screen?.orientation?.addEventListener?.('change',refreshRotation);
if(typeof ResizeObserver==='function')new ResizeObserver(fitScreen).observe(holder);
function paintDisplay(){
  // Compose both halves from the same normalized snapshot, then present once.
  // Some mobile video-frame drawing implementations mishandle source cropping.
  if(wideLayout){
    wideCtx.drawImage(backing,0,0,256,192,0,0,256,192);
    wideCtx.drawImage(backing,0,192,256,192,256,0,256,192);
    ctx.drawImage(wideBacking,0,0,512,192);
  }else ctx.drawImage(backing,0,0,256,384);
}
function drawDSFrame(source){
  // A complete decoded frame is copied before cropping. No extra frame queue.
  // Retain that same snapshot when rotating or switching layouts.
  backingCtx.drawImage(source,0,0,256,384);
  paintDisplay();
}
function updateSoundUI(){
  const unlocked=audioCtx?.state==='running';
  const label=!soundWanted?'Sound off':backendReady===false?'Server update required':audioUnavailable?'Retry sound':!unlocked?'Tap for sound':audioReady?'Sound on':'Sound connecting…';
  $('soundToggle').textContent=label;
  $('soundToggle').setAttribute('aria-pressed',String(soundWanted));
  const icon=$('soundOverlay');icon.textContent=!soundWanted?'🔇':audioReady&&unlocked?'🔊':'🔈';
  icon.title=label;icon.setAttribute('aria-label',label);icon.setAttribute('aria-pressed',String(soundWanted));
  const diagnostic=$('soundDiagnostic');diagnostic.hidden=!soundWanted||(!audioUnavailable&&backendReady!==false&&unlocked&&audioReady);diagnostic.textContent=backendReady===false?'No sound: Railway is running the old Python server.':label;
}
function resetAudioQueue(){
  for(const source of audioNodes){try{source.stop();source.disconnect();}catch{}}
  audioNodes.clear();audioNext=0;audioExpected=null;
}
function closeAudio(){
  clearTimeout(audioRetry);audioRetry=0;
  const ws=audioSocket;audioSocket=null;audioReady=false;resetAudioQueue();
  if(ws){try{ws.close();}catch{}}
  updateSoundUI();
}
function openAudio(t){
  if(!soundWanted||backendReady===false||audioCtx?.state!=='running'||!gameActive()||t!==version||audioSocket||audioRetry||audioUnavailable)return;
  let ws,timer;
  const failed=()=>{
    clearTimeout(timer);if(audioSocket!==ws)return;
    closeAudio();
    if(t===version&&soundWanted&&gameActive()){
      if(++audioAttempts>=4){audioUnavailable=true;updateSoundUI();return;}
      audioRetry=setTimeout(()=>{audioRetry=0;openAudio(t);},Math.min(5000,1000*audioAttempts));
    }
  };
  try{
    const url=new URL(cloud+endpoint('/audio'));url.protocol='wss:';
    ws=new WebSocket(url);audioSocket=ws;ws.binaryType='arraybuffer';
    timer=setTimeout(failed,4500);
    ws.onopen=()=>{if(t===version&&audioSocket===ws)ws.send(JSON.stringify({key,codec:'adpcm'}));};
    ws.onmessage=e=>{
      if(t!==version||audioSocket!==ws||!soundWanted)return;
      if(typeof e.data==='string'){
        try{const msg=JSON.parse(e.data);if(msg.ready&&['s16le-stereo','ima-adpcm-stereo'].includes(msg.format)){audioFormat=msg.format;clearTimeout(timer);audioReady=true;audioAttempts=0;updateSoundUI();}}catch{}
        return;
      }
      if(audioReady&&audioCtx?.state==='running'){try{playAudioPacket(e.data);}catch{resetAudioQueue();}}
    };
    ws.onerror=failed;ws.onclose=failed;
  }catch{audioUnavailable=true;closeAudio();}
}
const imaSteps=[7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const imaIndex=[-1,-1,-1,-1,2,4,6,8];
function decodeADPCM(view,offset,out,predictor,index){
  for(let i=0;i<out.length;i++){
    const byte=view.getUint8(offset+(i>>1)),n=i&1?byte&15:byte>>4,step=imaSteps[index];
    let diff=step>>3;if(n&4)diff+=step;if(n&2)diff+=step>>1;if(n&1)diff+=step>>2;
    predictor=Math.max(-32768,Math.min(32767,predictor+(n&8?-diff:diff)));
    index=Math.max(0,Math.min(88,index+imaIndex[n&7]));out[i]=predictor/32768;
  }
}
function playAudioPacket(data){
  if(!(data instanceof ArrayBuffer)||data.byteLength<12)return;
  const view=new DataView(data),rate=view.getUint32(0),start=view.getUint32(4);
  const compressed=audioFormat==='ima-adpcm-stereo';
  if(compressed&&data.byteLength<18)return;
  const count=compressed?view.getUint16(8):(data.byteLength-8)/4;
  const channelBytes=Math.ceil(count/2);
  if(rate<8000||rate>96000||!Number.isInteger(count)||count<1||count>rate*.06||
    (compressed&&(data.byteLength!==16+2*channelBytes||view.getUint8(12)>88||view.getUint8(15)>88)))return;
  const now=audioCtx.currentTime;
  // Audio can skip after a network stall, but must never build a long delayed queue.
  if((audioExpected!==null&&start!==audioExpected)||audioNext-now>.145)resetAudioQueue();
  audioExpected=(start+count)>>>0;
  const buffer=audioCtx.createBuffer(2,count,rate);
  const left=buffer.getChannelData(0),right=buffer.getChannelData(1);
  if(compressed){
    decodeADPCM(view,16,left,view.getInt16(10),view.getUint8(12));
    decodeADPCM(view,16+channelBytes,right,view.getInt16(13),view.getUint8(15));
  }else for(let i=0;i<count;i++){left[i]=view.getInt16(8+i*4,true)/32768;right[i]=view.getInt16(10+i*4,true)/32768;}
  const source=audioCtx.createBufferSource();source.buffer=buffer;source.connect(audioCtx.destination);
  const at=audioNext>now+.008?audioNext:now+.045;audioNext=at+count/rate;
  audioNodes.add(source);source.onended=()=>{audioNodes.delete(source);try{source.disconnect();}catch{}};
  try{source.start(at);}catch{audioNodes.delete(source);source.disconnect();}
}
async function unlockAudio(){
  if(!soundWanted)return;
  try{
    if(!audioCtx){
      const AC=window.AudioContext||window.webkitAudioContext;if(!AC){audioUnavailable=true;updateSoundUI();return;}
      audioCtx=new AC({latencyHint:'interactive'});
      audioCtx.onstatechange=()=>{updateSoundUI();if(audioCtx.state==='running')openAudio(version);};
    }
    if(audioCtx.state!=='running'){
      const resumed=audioCtx.resume();
      // One silent sample unlocks playback on WebKit without an audible click.
      try{const unlock=audioCtx.createBufferSource();unlock.buffer=audioCtx.createBuffer(1,1,audioCtx.sampleRate||44100);unlock.connect(audioCtx.destination);unlock.onended=()=>unlock.disconnect();unlock.start();}catch{}
      await resumed;
    }
    updateSoundUI();openAudio(version);
  }catch{updateSoundUI();}
}
function toggleSound(){
  if(backendReady===false){audioUnavailable=false;void checkBackend();void unlockAudio();return;}
  if(!soundWanted){soundWanted=true;audioUnavailable=false;audioAttempts=0;void unlockAudio();}
  else if(audioUnavailable||audioCtx?.state!=='running'){
    audioUnavailable=false;audioAttempts=0;closeAudio();void unlockAudio();
  }else{soundWanted=false;closeAudio();if(audioCtx?.state==='running')void audioCtx.suspend().catch(()=>{});}
  try{localStorage.setItem('ds-cloud-sound',soundWanted?'on':'off');}catch{}
  updateSoundUI();
}
$('soundToggle').onclick=$('soundOverlay').onclick=toggleSound;
updateSoundUI();
function clearDisplay(){if(displayRAF)cancelAnimationFrame(displayRAF);displayRAF=0;if(pendingDisplay){try{pendingDisplay.close();}catch{}pendingDisplay=null;}}
function closeStream(){
  const old=streamSocket,decoder=streamDecoder;streamGeneration++;streamSocket=null;streamDecoder=null;streamReady=false;lastVideoAck=null;clearDisplay();
  if(decoder){try{decoder.close();}catch{}}
  if(old){try{old.onopen=old.onmessage=old.onerror=old.onclose=null;old.close();}catch{}}
}
async function renderFrame(blob,t,expected=null){
  if(t!==version)return;
  if(typeof createImageBitmap==='function'){
    try{const bmp=await createImageBitmap(blob);
      try{if(t===version&&(expected?streamSocket===expected:streamMode==='HTTP fallback'&&!streamReady)){drawDSFrame(bmp);lastFrame=Date.now();streamFrames++;}}finally{bmp.close();}
      return;
    }catch{}
  }
  {
    const url=URL.createObjectURL(blob);
    try{const img=new Image();img.src=url;await img.decode();if(t===version&&(expected?streamSocket===expected:streamMode==='HTTP fallback'&&!streamReady)){drawDSFrame(img);lastFrame=Date.now();streamFrames++;}}finally{URL.revokeObjectURL(url);}
  }
}
function streamControl(message){
  if(!streamReady||!streamSocket||streamSocket.readyState!==WebSocket.OPEN||streamSocket.bufferedAmount>=4096)return false;
  try{streamSocket.send(JSON.stringify(message));return true;}catch{return false;}
}
function targetRate(rate){
  desiredRate=rate;if(!streamMode.startsWith('H.264')||rate===streamTarget)return;
  if(pendingRate===rate&&Date.now()-rateSentAt<1500)return;
  if(streamControl({type:'rate',fps:rate})){pendingRate=rate;rateSentAt=Date.now();}
}
function askKeyframe(){if(Date.now()-lastKeyRequest>=250&&streamControl({type:'keyframe'}))lastKeyRequest=Date.now();}
function readFrameTiming(buffer,offset,timingVersion=1){
  const v=new DataView(buffer),received=clock();
  const captured=timingVersion===2?v.getFloat64(offset+12):null;
  if(captured!==null&&Number.isFinite(captured)&&captured>0){
    // Compare clock offsets, not absolute client/server times. The minimum difference includes
    // the best observed network path; later increases reveal stale video, even with a high FPS.
    const offset=received-captured;liveBaseline=liveBaseline===null?offset:Math.min(liveBaseline,offset);
    const behind=Math.max(0,offset-liveBaseline);liveBehind=Math.round(behind);
    if(behind>175){if(!staleSince)staleSince=received;}else if(behind<90)staleSince=0;
  }
  return {press:v.getFloat64(offset),core:v.getUint16(offset+8),age:v.getUint16(offset+10),received};
}
function observeFrame(meta){
  if(!meta)return;
  const now=performance.now();serverFrameMs=meta.age;decodeMs=Math.round(now-meta.received);
  const at=pressTimes.get(meta.press);
  if(at!==undefined){
    const dt=Math.round(now-at);
    if(dt>=0&&dt<3000){pressFrameMs=pressFrameMs===null?dt:Math.round(.5*dt+.5*pressFrameMs);pressFrameAt=now;coreWaitMs=meta.core;}
    for(const k of pressTimes.keys())if(k<=meta.press)pressTimes.delete(k);
  }
}
function targetQuality(q){
  desiredQuality=q;if(!qualitySupported||!streamMode.startsWith('H.264')||q===streamQuality)return;
  if(qualityPending===q&&Date.now()-qualitySentAt<2000)return;
  if(streamControl({type:'quality',quality:q})){qualityPending=q;qualitySentAt=Date.now();qualityChangedAt=Date.now();}
}
function adaptiveRate(displayFps,emulatorFps,peerFps){
  if(!streamMode.startsWith('H.264')||Date.now()-streamStarted<2500)return;
  const selected=$('videoSpeed').value;
  if(selected==='60'||selected==='30'){
    targetRate(Number(selected));targetQuality('high');return;
  }
  // Retry a lost or temporarily blocked quality request instead of thinking it was applied.
  if(qualitySupported&&streamQuality!==desiredQuality){targetQuality(desiredQuality);return;}
  if(streamTarget!==desiredRate){targetRate(desiredRate);return;}
  const speed=Math.min(Number(emulatorFps),Number(peerFps));if(!Number.isFinite(speed))return;
  videoAverage=videoAverage===null?displayFps:.35*displayFps+.65*videoAverage;
  const fresh=clock()-pressFrameAt<2500;
  const excess=fresh&&pressFrameMs!==null&&controlLatency!==null&&pressFrameMs-controlLatency>100;
  const queued=(serverFrameMs!==null&&serverFrameMs>48)||(decodeMs!==null&&decodeMs>45)||(liveBehind!==null&&liveBehind>75);
  const networkCongested=minimumPing!==null&&pingMs!==null&&pingMs>minimumPing+65;
  const videoStarved=videoAverage<(pacedStream?(streamTarget===60?45:24):(streamTarget===60?34:22));
  const congested=queued||networkCongested||excess||videoStarved;
  // A 45–50 FPS stream with a responsive core is not a reason to destroy video quality.
  // React to sustained queueing or starvation, rather than isolated missed frames.
  const bad=speed<53||congested;
  if(bad){
    slowSamples++;goodSamples=0;
    if(pacedStream&&speed<53&&streamTarget===60&&slowSamples>=3&&Date.now()-lastRateChange>5000){targetRate(30);slowSamples=0;return;}
    if(congested&&slowSamples>=2&&qualitySupported&&desiredQuality!=='low'&&Date.now()-qualityChangedAt>2500){
      targetQuality(desiredQuality==='high'?'balanced':'low');slowSamples=0;return;
    }
    // Lower bitrate gradually, then capture FPS only for sustained congestion.
    if(streamTarget===60&&slowSamples>=4&&Date.now()-lastRateChange>5000&&(!qualitySupported||Date.now()-qualityChangedAt>4500)){
      targetRate(30);slowSamples=0;
    }
  }else{
    slowSamples=0;
    goodSamples=(speed>=57&&videoAverage>=(pacedStream?(streamTarget===60?54:28):(streamTarget===60?42:25))&&!excess&&(minimumPing===null||pingMs<minimumPing+40))?goodSamples+1:0;
    if(goodSamples>=(pacedStream?15:10)&&Date.now()-lastRateChange>(pacedStream?25000:12000)&&Date.now()-qualityChangedAt>(pacedStream?25000:12000)){
      if(streamTarget!==60)targetRate(60);
      else if(qualitySupported&&desiredQuality!=='high')targetQuality(desiredQuality==='low'?'balanced':'high');
      goodSamples=0;
    }
  }
}
$('videoSpeed').onchange=()=>{slowSamples=goodSamples=0;videoAverage=null;retried60=false;const v=$('videoSpeed').value;targetRate(v==='30'?30:60);targetQuality(v==='auto'?'balanced':'high');};
async function openStream(t,preferH264=true,attempt=0){
  const generation=++streamGeneration;
  streamMode='connecting';streamReady=false;pacedStream=false;streamTarget=60;streamQuality=null;qualitySupported=false;qualityPending=null;staleSince=0;liveBaseline=liveBehind=null;pendingRate=0;streamStarted=Date.now();pingMs=null;minimumPing=null;videoAverage=null;slowSamples=goodSamples=0;retried60=false;lastRateChange=Date.now();
  let ws,decodeBusy=false,latestJPEG=null,jpegFlow=false,timer=null,fellBack=false,config=null,codecMode='jpeg',waitingKey=true,lastTimestamp=0,firstDecoded=false,flow=false,lastWireSeq=-1,timingEnabled=0,lastPaint=-Infinity,startupCredits=0;
  const decodedMeta=new Map();
  function ack(seq){if(seq===null||seq===undefined)return;lastVideoAck=lastVideoAck===null?seq:Math.max(seq,lastVideoAck);streamControl({type:'video_ack',seq:lastVideoAck});}
  if(preferH264&&typeof VideoDecoder==='function'&&typeof EncodedVideoChunk==='function'){
    const candidate={codec:'avc1.42C01F',codedWidth:256,codedHeight:384,optimizeForLatency:true,hardwareAcceleration:'prefer-hardware'};
    try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}
    if(!config){delete candidate.hardwareAcceleration;try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}}
  }
  if(t!==version||generation!==streamGeneration)return;
  function fallback(){
    if(fellBack||t!==version||generation!==streamGeneration||(ws&&streamSocket!==ws))return;
    fellBack=true;clearTimeout(timer);closeStream();
    if(attempt<2){const closedGeneration=streamGeneration;streamMode='Reconnecting video';setTimeout(()=>{if(t===version&&closedGeneration===streamGeneration&&!streamSocket)openStream(t,preferH264,attempt+1);},350*(attempt+1));}
    else{streamMode='HTTP fallback';frameLoop(t);setTimeout(()=>{if(t===version&&streamMode==='HTTP fallback')openStream(t,true);},12000);}
    sendInput(true);
  }
  function jpegFallback(){
    if(fellBack||t!==version||generation!==streamGeneration||streamSocket!==ws)return;
    fellBack=true;clearTimeout(timer);closeStream();openStream(t,false);
  }
  function startDecoder(){
    if(!config)throw Error('H.264 unavailable');
    const decoder=new VideoDecoder({
      output:frame=>{
        if(t!==version||generation!==streamGeneration||streamSocket!==ws){frame.close();return;}
        firstDecoded=true;
        const paint=(current)=>{
          try{
            const m=decodedMeta.get(current.timestamp);decodedMeta.delete(current.timestamp);
            drawDSFrame(current);lastPaint=clock();lastFrame=Date.now();streamFrames++;
            if(m){observeFrame(m.timing);ack(m.seq);}
          }catch{jpegFallback();}finally{current.close();}
        };
        // Present immediately during normal play. If TCP delivered a burst, only
        // present the newest decoded frame at the next display refresh. All
        // reference frames are still decoded; no codec reset or extra FIFO.
        if(pacedStream&&clock()-lastPaint<10){
          if(pendingDisplay){decodedMeta.delete(pendingDisplay.timestamp);pendingDisplay.close();}
          pendingDisplay=frame;
          if(!displayRAF)displayRAF=requestAnimationFrame(()=>{
            displayRAF=0;const current=pendingDisplay;pendingDisplay=null;
            if(!current)return;
            if(t!==version||generation!==streamGeneration||streamSocket!==ws){current.close();return;}
            paint(current);
          });
        }else{
          if(pendingDisplay){decodedMeta.delete(pendingDisplay.timestamp);clearDisplay();}
          paint(frame);
        }
      },
      error:()=>jpegFallback()
    });
    streamDecoder=decoder;decoder.configure(config);decodedMeta.clear();waitingKey=true;firstDecoded=false;startupCredits=0;lastPaint=-Infinity;
    setTimeout(()=>{if(!firstDecoded&&codecMode==='h264'&&streamDecoder===decoder)jpegFallback();},5000);
  }
  try{
    const url=new URL(cloud+endpoint('/stream'));url.protocol='wss:';
    ws=new WebSocket(url);streamSocket=ws;ws.binaryType='arraybuffer';
    timer=setTimeout(fallback,5000);
    ws.onopen=()=>{if(t===version&&streamSocket===ws)ws.send(JSON.stringify({key,codec:config?'h264':'jpeg',flow:1,fresh:1,timing:1,live:1,paced:1,quality:desiredQuality}));};
    ws.onmessage=async event=>{
      if(t!==version||streamSocket!==ws)return;
      if(typeof event.data==='string'){
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(typeof msg.pong==='number'){const ms=Math.max(0,Math.round(performance.now()-msg.pong));pingMs=pingMs===null?ms:Math.round(.4*ms+.6*pingMs);minimumPing=minimumPing===null?ms:Math.min(minimumPing,ms);return;}
        if(['high','balanced','low'].includes(msg.quality)){qualitySupported=true;streamQuality=msg.quality;qualityPending=null;qualityChangedAt=Date.now();if(!msg.ready&&!msg.codec){slowSamples=goodSamples=0;return;}}
        if(msg.rate===30||msg.rate===60){streamTarget=msg.rate;pendingRate=0;videoAverage=null;slowSamples=goodSamples=0;lastRateChange=Date.now();return;}
        if(msg.ready||msg.codec){
          try{
            timingEnabled=msg.timing===2?2:msg.timing===1?1:0;
            if(msg.codec==='h264'){
              codecMode='h264';flow=msg.flow===1;pacedStream=flow&&msg.paced===1;lastWireSeq=-1;startDecoder();streamMode=pacedStream?'H.264 / paced WebSocket':'H.264 / WebSocket';
            }else{
              const old=streamDecoder;streamDecoder=null;clearDisplay();if(old){try{old.close();}catch{}}
              codecMode='jpeg';pacedStream=false;jpegFlow=msg.jpegFlow===1;lastVideoAck=null;streamMode='JPEG / WebSocket';
            }
            clearTimeout(timer);streamReady=true;streamStarted=Date.now();sendInput(true);
            if(codecMode==='h264'){targetRate(desiredRate);targetQuality(desiredQuality);}
          }catch{jpegFallback();}
        }
        return;
      }
      if(!streamReady)return;
      if(codecMode==='h264'){
        const decoder=streamDecoder;if(!decoder||decoder.state!=='configured')return;
        try{
          const packet=new Uint8Array(event.data),base=flow?5:1,header=base+(timingEnabled===2?20:timingEnabled===1?12:0);if(packet.length<=header)return;
          const keyframe=packet[0]===1;
          let gap=false,seq=null;
          if(flow){seq=new DataView(event.data).getUint32(1);gap=lastWireSeq>=0&&seq!==lastWireSeq+1;lastWireSeq=seq;if(!timingEnabled)ack(seq);}
          const meta=timingEnabled?readFrameTiming(event.data,base,timingEnabled):null;
          if(decoder.decodeQueueSize>=(pacedStream?15:3)||gap){decoder.reset();decoder.configure(config);decodedMeta.clear();firstDecoded=false;waitingKey=true;startupCredits=0;clearDisplay();if(!keyframe)askKeyframe();}
          if(waitingKey&&!keyframe){ack(seq);askKeyframe();return;}
          waitingKey=false;lastTimestamp=Math.max(lastTimestamp+1,Math.round(performance.now()*1000));
          if(timingEnabled){decodedMeta.set(lastTimestamp,{timing:meta,seq});if(decodedMeta.size>48)decodedMeta.delete(decodedMeta.keys().next().value);}
          decoder.decode(new EncodedVideoChunk({type:keyframe?'key':'delta',timestamp:lastTimestamp,duration:streamTarget===30?33333:16667,data:packet.subarray(header)}));
          // During decoder startup, allow the codec enough packets to produce its first frame.
          // After that, return video credit only when the canvas has received a decoded frame.
          if(!firstDecoded&&(!pacedStream||startupCredits++<3))ack(seq);
        }catch{jpegFallback();}
      }else{
        // New servers wrap JPEG frames in a sequence header for bounded in-flight video.
        const base=jpegFlow?4:0,header=base+(timingEnabled===2?20:timingEnabled===1?12:0);if(event.data.byteLength<=header)return;
        const seq=jpegFlow?new DataView(event.data).getUint32(0):null;
        if(!timingEnabled)ack(seq);
        latestJPEG={bytes:event.data.slice(header),timing:timingEnabled?readFrameTiming(event.data,base,timingEnabled):null,seq};
        if(decodeBusy)return;decodeBusy=true;
        try{while(latestJPEG&&t===version&&streamSocket===ws){
          const packet=latestJPEG;latestJPEG=null;
          try{await renderFrame(new Blob([packet.bytes],{type:'image/jpeg'}),t,ws);if(t===version&&streamSocket===ws)observeFrame(packet.timing);}catch{}finally{if(t===version&&streamSocket===ws)ack(packet.seq);}
        }}finally{decodeBusy=false;latestJPEG=null;}
      }
    };
    ws.onerror=fallback;ws.onclose=fallback;
  }catch{fallback();}
}
function repairVideo(reason='stall'){
  if(!gameActive()||!streamReady||Date.now()-lastVideoRepair<(reason==='stale'?10000:4500))return false;
  lastVideoRepair=Date.now();videoRepairs++;
  // A reconnect (including returning to a visible tab) should not destroy image quality.
  if($('videoSpeed').value==='auto'&&reason==='stale'&&liveBehind>175)desiredQuality=desiredQuality==='high'?'balanced':'low';
  const t=version,prefer=streamMode.startsWith('H.264');closeStream();openStream(t,prefer);return true;
}
function watchdog(){
  if(!gameActive())return;
  const now=Date.now(),oldest=inputTimes.values().next().value;
  if(controlReady&&oldest!==undefined&&clock()-oldest>Math.max(900,(controlLatency||150)*4)&&now-lastControlRepair>4000){
    lastControlRepair=now;closeControls();openControls(version);sendInput(true,true);
  }
  if(streamReady&&now-streamStarted>2200){
    if(now-Math.max(lastFrame,streamStarted)>1800)repairVideo('stall');
    else if(staleSince&&clock()-staleSince>(pacedStream?2000:650))repairVideo('stale');
  }
}
setInterval(watchdog,250);
async function frameLoop(t){
  if(t!==version||!key||streamReady||streamMode!=='HTTP fallback')return;let delayed=false;
  try{const res=await api(endpoint('/frame'));if(t!==version||streamMode!=='HTTP fallback')return;
    if(res.status===200)await renderFrame(await res.blob(),t);
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted. Create a new room.');return;}delayed=true;}
  if(t===version&&!streamReady&&streamMode==='HTTP fallback')setTimeout(()=>frameLoop(t),delayed?250:20);
}
async function poll(t){
  if(t!==version||!key)return;
  try{const d=await deadline(api(endpoint('/status')).then(r=>r.json()),4000,'Status timed out');if(t!==version)return;const s=d.stats||{},p=d.peer||{},capacity=d.capacity||2,connected=d.connected??(d.guest?2:1);
    const players=Array.isArray(d.players)?d.players:[{player:d.player,stats:s},{player:d.player===1?2:1,stats:p}];
    const bad=players.find(p=>p.stats?.event==='error');
    if(d.stopped||bad){end('Cloud emulator stopped: '+(bad?.stats?.message||'session ended'));return;}
    const ready=s.event==='stats'||s.event==='linked';
    const instruction=roomMode==='download'?(role==='host'?'Open Multiplayer in the game and create the group.':'On the DS menu, tap DS Download Play and select the host game.'):'Open multiplayer in the game.';
    if(roomMode==='wfc'){status(ready?('Nintendo WFC · '+connected+'/'+capacity+' virtual consoles. Open Nintendo WFC / Friends inside the game. A physical DS joins using its in-game friend code.'):'Starting WFC console…');}
    else status(ready?('Player '+d.player+' · '+connected+'/'+capacity+' connected. '+(connected===capacity?'All players ready. '+instruction:role==='host'?'Share the private invite.':'Waiting for other players.')):'Starting cloud emulator…');
    const elapsed=(Date.now()-streamSample)/1000,displayFps=elapsed>0?Math.round(streamFrames/elapsed):0;streamFrames=0;streamSample=Date.now();
    if(streamReady){streamControl({type:'ping',id:Math.round(performance.now())});if(lastVideoAck!==null)streamControl({type:'video_ack',seq:lastVideoAck});}
    const emulatorRates=players.map(p=>Number(p.stats?.fps)).filter(Number.isFinite);
    if(s.event==='stats'&&emulatorRates.length)adaptiveRate(displayFps,s.fps,Math.min(...emulatorRates));
    $('stats').textContent='Your console: '+(s.fps??'—')+' FPS · Room slowest: '+(emulatorRates.length?Math.min(...emulatorRates):'—')+' FPS · Video: '+displayFps+' FPS ('+streamMode+(streamMode.startsWith('H.264')?', target '+streamTarget:'')+')'+(pingMs!==null?' · Ping: '+pingMs+' ms':'')+' · '+(controlReady?(controlLatency===null?'Controls connected':'Control RTT: '+controlLatency+' ms'):(streamReady?'Controls: video socket':'Controls: HTTP fallback'))+'\n'+players.map(p=>'P'+p.player+': '+(p.stats?.fps??'—')+' FPS').join(' · ')+ (roomMode==='wfc'?' · WFC connection status is shown in game.':' · DS packets sent / received: '+(s.sent??0)+' / '+(s.received??0))+(pressFrameMs!==null?'\nPress → frame: '+pressFrameMs+' ms · Core wait: '+coreWaitMs+' ms':'\nPress → frame: '+(['latency-v4','stable-v5','sharp-v7','paced-v10'].includes(backendBuild)?'press a game button to measure':'waiting for latency update'))+(serverFrameMs!==null?' · Server video: '+serverFrameMs+' ms · Decode: '+decodeMs+' ms':'')+(liveBehind!==null?' · Extra video delay: '+liveBehind+' ms':'')+(streamQuality?' · Quality: '+streamQuality:'')+(Number.isFinite(s.coreP95)?' · Core work p95: '+s.coreP95+' ms':'')+(emulatorRates.length&&Math.min(...emulatorRates)<50?' · Server emulation is slow: try fewer consoles.':'')+(videoRepairs?' · Video refreshed: '+videoRepairs:'')+(lastFrame&&Date.now()-lastFrame>1500?'\nVideo delayed — reconnecting automatically.':'');
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted.');return;}status('Cloud connection interrupted. Retrying…');}
  if(t===version)setTimeout(()=>poll(t),1000);
}
function controlsMask(){let mask=keyboard|pad;for(const n of pointers.values())mask|=n;return mask&4095;}
function resetControls(){keyboard=pad=0;keysDown.clear();pointers.clear();contacts.clear();touchId=null;touch=false;x=y=0;dirty=true;urgentDirty=true;lastInput='';if(inputRAF){cancelAnimationFrame(inputRAF);inputRAF=0;}document.querySelectorAll('[data-bit].active').forEach(b=>b.classList.remove('active'));}
function releaseTouches(){if(!pointers.size&&touchId===null)return;pointers.clear();contacts.clear();touchId=null;touch=false;changed(true);highlightButtons();}
function closeControls(){
  const ws=controlSocket;controlSocket=null;controlReady=false;controlLatency=null;inputTimes.clear();
  if(ws){try{ws.close();}catch{}}
}
function openControls(t,attempt=0){
  if(t!==version||!key||!role)return;
  closeControls();
  let ws,timer,failed=false;
  function failure(){
    if(failed||t!==version||controlSocket!==ws)return;
    failed=true;clearTimeout(timer);closeControls();sendInput(true);
    setTimeout(()=>{if(t===version&&!controlSocket)openControls(t,Math.min(attempt+1,5));},Math.min(1000*(attempt+1),5000));
  }
  try{
    const url=new URL(cloud+endpoint('/controls'));url.protocol='wss:';
    ws=new WebSocket(url);controlSocket=ws;
    timer=setTimeout(failure,3500);
    ws.onopen=()=>{if(t===version&&controlSocket===ws)ws.send(JSON.stringify({key}));};
    ws.onmessage=e=>{
      if(t!==version||controlSocket!==ws||typeof e.data!=='string')return;
      let msg;try{msg=JSON.parse(e.data);}catch{return;}
      if(msg.ready===true){clearTimeout(timer);controlReady=true;sendInput(true);return;}
      if(Number.isSafeInteger(msg.ack)&&inputTimes.has(msg.ack)){
        const ms=Math.max(0,Math.round(performance.now()-inputTimes.get(msg.ack)));
        controlLatency=controlLatency===null?ms:Math.round(.35*ms+.65*controlLatency);
        for(const seq of inputTimes.keys()){if(seq<=msg.ack)inputTimes.delete(seq);}
      }
    };
    ws.onerror=failure;ws.onclose=failure;
  }catch{if(!ws){controlSocket=null;sendInput(true);}else failure();}
}
function recordSentInput(state,seq,at){
  if((state.mask&~lastSentMask)||(state.touch&&!lastSentTouch)){pressTimes.set(seq,at);for(const [k,v] of pressTimes)if(at-v>3000||pressTimes.size>80)pressTimes.delete(k);}
  lastSentMask=state.mask;lastSentTouch=state.touch;
}
function scheduleInputRetry(){
  if(inputRetry)return;
  const t=version;inputRetry=setTimeout(()=>{inputRetry=0;if(t===version&&dirty)sendInput(false,urgentDirty);},16);
}
async function sendInput(force=false,urgent=false){
  if(!key||!role||busy)return;
  const t=version,state={mask:controlsMask(),x,y,touch},snapshot=JSON.stringify(state);
  if(!force&&!dirty&&lastInput===snapshot)return;
  urgent=urgent||urgentDirty;
  const control=controlReady&&controlSocket?.readyState===WebSocket.OPEN?controlSocket:null;
  const video=streamReady&&streamSocket?.readyState===WebSocket.OPEN?streamSocket:null;
  const oldest=inputTimes.values().next().value,stalled=oldest!==undefined&&performance.now()-oldest>Math.max(270,(controlLatency||100)*2.5);
  const probing=stalled&&performance.now()-lastControlProbe>600;
  const candidates=stalled&&!probing?[video,control]:[control,video];
  for(const ws of candidates){
    if(!ws||ws.bufferedAmount>(ws===control?512:256))continue;
    const seq=++inputSequence,at=performance.now();
    try{
      ws.send(JSON.stringify({...state,seq}));recordSentInput(state,seq,at);
      if(ws===controlSocket){lastControlProbe=performance.now();inputTimes.set(seq,lastControlProbe);if(inputTimes.size>40)inputTimes.delete(inputTimes.keys().next().value);}
      dirty=urgentDirty=false;lastInput=snapshot;lastInputAt=performance.now();return;
    }catch{}
  }
  // An edge (both press AND release) can use a fresh HTTP request if sockets are congested.
  // Sequence numbers guarantee late retransmissions cannot re-hold a released button.
  if(((control||video)||inputBusy)&&(!urgent||performance.now()-lastHttpEdge<35)){dirty=true;scheduleInputRetry();return;}
  lastHttpEdge=performance.now();
  const ownBusy=!inputBusy;inputBusy=true;dirty=urgentDirty=false;lastInput=snapshot;lastInputAt=performance.now();
  const seq=++inputSequence;recordSentInput(state,seq,performance.now());
  try{await api(endpoint('/input'),{...json({...state,seq}),keepalive:urgent});}
  catch{if(t===version){dirty=true;urgentDirty||=urgent;scheduleInputRetry();}}
  finally{if(t===version&&ownBusy){inputBusy=false;if(dirty)scheduleInputRetry();}}
}
function clearReleaseTimers(){for(const timer of releaseTimers)clearTimeout(timer);releaseTimers.clear();}
function changed(edge=true){
  dirty=true;urgentDirty||=edge;
  if(edge){
    const mask=controlsMask(),released=!!(lastEdgeMask&~mask)||(lastEdgeTouch&&!touch);
    lastEdgeMask=mask;lastEdgeTouch=touch;
    const revision=++inputRevision,t=version;
    clearReleaseTimers();
    if(inputRAF){cancelAnimationFrame(inputRAF);inputRAF=0;}sendInput(false,true);
    if(released)for(const delay of [32,100,200]){
      const timer=setTimeout(()=>{releaseTimers.delete(timer);if(t===version&&revision===inputRevision)sendInput(true,true);},delay);
      releaseTimers.add(timer);
    }
  }else if(!inputRAF)inputRAF=requestAnimationFrame(()=>{inputRAF=0;sendInput();});
}
const kb={ArrowUp:4,ArrowDown:5,ArrowLeft:6,ArrowRight:7,KeyX:8,KeyZ:0,KeyA:9,KeyS:1,KeyQ:10,KeyW:11,Enter:3,ShiftLeft:2,ShiftRight:2};
function gameActive(){return !!role&&!busy&&!$('play').hidden&&!document.hidden;}
function refreshKeyboard(){let m=0;for(const k of keysDown)m|=1<<kb[k];if(m!==keyboard){keyboard=m;changed(true);highlightButtons();}}
window.addEventListener('keydown',e=>{if(!gameActive()||!(e.code in kb)||e.target?.matches?.('input,select,textarea'))return;e.preventDefault();if(e.repeat)return;keysDown.add(e.code);refreshKeyboard();});
window.addEventListener('keyup',e=>{if(e.code in kb){keysDown.delete(e.code);refreshKeyboard();if(gameActive()&&!e.target?.matches?.('input,select,textarea'))e.preventDefault();}});
const buttons=[...document.querySelectorAll('[data-bit]')];
function highlightButtons(){if(controllerPresent)return;const mask=controlsMask();for(const b of buttons)b.classList.toggle('active',!!(mask&(1<<+b.dataset.bit)));}
const HIT_SLOP=11;
function maskAt(group,px,py,initial=null){
  if(!group)return 0;
  const r=group.getBoundingClientRect();
  if(!r.width||!r.height||px<r.left-HIT_SLOP||px>r.right+HIT_SLOP||py<r.top-HIT_SLOP||py>r.bottom+HIT_SLOP)return 0;
  if(group.classList.contains('cross')){
    const dx=(px-(r.left+r.width/2))/(r.width/2),dy=(py-(r.top+r.height/2))/(r.height/2);
    return (dx<-.24?1<<6:dx>.24?1<<7:0)|(dy<-.24?1<<4:dy>.24?1<<5:0);
  }
  let best=null,distance=Infinity;
  for(const b of group.querySelectorAll('[data-bit]')){
    const q=b.getBoundingClientRect();if(!q.width||!q.height)continue;
    const dx=(px-(q.left+q.width/2))/(q.width/2+HIT_SLOP),dy=(py-(q.top+q.height/2))/(q.height/2+HIT_SLOP);
    const score=dx*dx+dy*dy;if(score<=1&&score<distance){distance=score;best=b;}
  }
  return best?1<<+best.dataset.bit:0;
}
function pressContact(id,target,px,py){
  if(!gameActive()||contacts.has(id))return false;
  const b=target.closest?.('[data-bit]'),cross=target.closest?.('.cross')||b?.closest('.cross'),face=target.closest?.('.face')||b?.closest('.face');
  const group=face||cross||b?.closest('.control-side');
  if(!group)return false;
  const small=b?.classList.contains('small-control');
  const mask=small?1<<+b.dataset.bit:maskAt(group,px,py,b);
  if(!mask&&!cross)return false; // Leave empty face corners available to the DS stylus.
  contacts.set(id,{group,button:small?b:null});pointers.set(id,mask);
  changed(true);highlightButtons();return true;
}
function moveContact(id,px,py){
  const contact=contacts.get(id);if(!contact)return false;
  let mask;
  if(contact.button){const r=contact.button.getBoundingClientRect();mask=px>=r.left-HIT_SLOP&&px<=r.right+HIT_SLOP&&py>=r.top-HIT_SLOP&&py<=r.bottom+HIT_SLOP?1<<+contact.button.dataset.bit:0;}
  else mask=maskAt(contact.group,px,py);
  if(mask!==(pointers.get(id)||0)){pointers.set(id,mask);changed(true);highlightButtons();}
  return true;
}
function releaseContact(id){
  const contact=contacts.delete(id),had=pointers.delete(id);
  if(touchId===id){touchId=null;touch=false;changed(true);return true;}
  if(had){changed(true);highlightButtons();}
  return contact;
}
function touchPoint(px,py){
  const r=canvas.getBoundingClientRect();if(!r.width||!r.height)return;
  const fx=(px-r.left)/r.width,fy=(py-r.top)/r.height;
  const lx=wideLayout?fx*2-1:fx,ly=wideLayout?fy:fy*2-1;
  const inside=lx>=0&&lx<=1&&ly>=0&&ly<=1;
  const nx=Math.round(Math.max(-1,Math.min(1,lx*2-1))*32767),ny=Math.round(Math.max(0,Math.min(1,ly))*32767);
  if(x===nx&&y===ny&&touch===inside)return;
  const edge=touch!==inside;x=nx;y=ny;touch=inside;changed(edge);
}
function startStylus(id,px,py){
  if(!gameActive()||touchId!==null)return false;
  const r=canvas.getBoundingClientRect();
  if(px<r.left||px>r.right||py<r.top||py>r.bottom||(wideLayout?px<r.left+r.width/2:py<r.top+r.height/2))return false;
  touchId=id;touchPoint(px,py);return true;
}
// Use actual TouchEvent touch lists on iOS to catch missed pointer-up events.
// Mouse/pen use pointer capture, with explicit release safeguards.
const stage=$('stage'),pointerId=e=>'p:'+e.pointerId,touchKey=t=>'t:'+t.identifier;
const nativeTouch=typeof window.TouchEvent==='function'&&('ontouchstart' in window||navigator.maxTouchPoints>0);
function startContact(id,target,px,py){
  if(soundWanted&&!audioUnavailable&&audioCtx?.state!=='running')void unlockAudio();
  if(target!==canvas&&pressContact(id,target,px,py))return true;
  return startStylus(id,px,py);
}
function reconcileTouches(list){
  const present=new Set(Array.from(list||[],touchKey));let changed=false;
  for(const id of [...contacts.keys(),touchId])if(id&&String(id).startsWith('t:')&&!present.has(id))changed=releaseContact(id)||changed;
  return changed;
}
function handleTouchStart(e){
  let handled=reconcileTouches(e.touches);
  for(const t of Array.from(e.changedTouches||[]))handled=startContact(touchKey(t),t.target,t.clientX,t.clientY)||handled;
  if(handled&&e.cancelable)e.preventDefault();
}
function handleTouchMove(e){
  let handled=reconcileTouches(e.touches);
  for(const t of Array.from(e.changedTouches||[])){const id=touchKey(t);if(touchId===id){touchPoint(t.clientX,t.clientY);handled=true;}else handled=moveContact(id,t.clientX,t.clientY)||handled;}
  if(handled&&e.cancelable)e.preventDefault();
}
function handleTouchEnd(e){
  let handled=false;
  for(const t of Array.from(e.changedTouches||[]))handled=releaseContact(touchKey(t))||handled;
  handled=reconcileTouches(e.touches)||handled;
  if(handled&&e.cancelable)e.preventDefault();
}
if(nativeTouch||!('PointerEvent' in window)){
  stage.addEventListener('touchstart',handleTouchStart,{passive:false});
  window.addEventListener('touchmove',handleTouchMove,{passive:false,capture:true});
  for(const n of ['touchend','touchcancel'])window.addEventListener(n,handleTouchEnd,{passive:false,capture:true});
}
if('PointerEvent' in window){
  stage.addEventListener('pointerdown',e=>{
    if((nativeTouch&&e.pointerType==='touch')||(e.pointerType==='mouse'&&e.button!==0))return;
    if(startContact(pointerId(e),e.target,e.clientX,e.clientY)){if(e.cancelable)e.preventDefault();try{stage.setPointerCapture(e.pointerId);}catch{}}
  },{passive:false});
  window.addEventListener('pointermove',e=>{
    if(nativeTouch&&e.pointerType==='touch')return;const id=pointerId(e);
    if((e.pointerType==='mouse'||e.pointerType==='pen')&&e.buttons===0){releaseContact(id);return;}
    if(touchId===id)touchPoint(e.clientX,e.clientY);else moveContact(id,e.clientX,e.clientY);
  },true);
  for(const n of ['pointerup','pointercancel','lostpointercapture'])window.addEventListener(n,e=>{if(!(nativeTouch&&e.pointerType==='touch'))releaseContact(pointerId(e));},true);
  window.addEventListener('pointerout',e=>{if(e.pointerType==='mouse'&&!e.relatedTarget&&e.buttons===0)releaseContact(pointerId(e));},true);
}
window.addEventListener('orientationchange',()=>{releaseTouches();refreshRotation();});
stage.addEventListener('contextmenu',e=>e.preventDefault());
function allReleased(){resetControls();changed(true);}
window.addEventListener('blur',()=>{focusActive=false;allReleased();});window.addEventListener('focus',()=>{focusActive=true;});
window.addEventListener('pagehide',()=>{allReleased();closeAudio();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){allReleased();closeAudio();}else{focusActive=true;refreshRotation();void unlockAudio();if(streamReady)repairVideo();}});
function updateController(present){
  if(present===controllerPresent)return;
  controllerPresent=present;releaseTouches();
  if(present){autoImmersive=!immersive;if(autoImmersive)enterFullscreen(false);else applyLayout();}
  else{pad=0;changed(true);highlightButtons();if(autoImmersive)exitFullscreen();else applyLayout();}
}
const xboxMap={0:8,1:0,2:1,3:9,4:10,5:11,6:10,7:11,8:2,9:3,12:4,13:5,14:6,15:7};
const xboxEntries=Object.entries(xboxMap);
function gamepadMask(g,previous=0){
  let m=0;
  for(const [b,bit] of xboxEntries){
    const p=g.buttons[b];if(!p)continue;
    // Analog LT/RT: hysteresis prevents flickering when held near threshold.
    if(p.pressed||((+b===6||+b===7)&&p.value>((previous&(1<<bit)) ? .14 : .24)))m|=1<<bit;
  }
  const ax=g.axes[0]||0,ay=g.axes[1]||0;
  if(ax<-.42)m|=1<<6;if(ax>.42)m|=1<<7;if(ay<-.42)m|=1<<4;if(ay>.42)m|=1<<5;
  return m;
}
function gamepad(){
  if(!role||busy||$('play').hidden)return;
  let m=0,g=null;
  try{const pads=navigator.getGamepads?.();if(pads)for(let i=0;i<pads.length;i++){const p=pads[i];if(p?.connected&&p.mapping==='standard'){g=p;break;}}}catch{}
  const active=gameActive(),automatic=$('controllerMode').value==='auto';
  updateController(!!g&&active&&automatic);
  if(g&&active&&focusActive){
    // Xbox A/B/X/Y map to DS A/B/Y/X. Triggers and bumpers both map to L/R.
    m=gamepadMask(g,pad);
  }
  if(m!==pad){pad=m;changed(true);highlightButtons();}
}
// Poll independently of canvas rendering; a slow video paint must not postpone controller sampling.
// The controller is sampled independently every 4 ms when active. Do not spend
// that CPU time while there is no gamepad (or no room).
function pollGamepad(){gamepad();setTimeout(pollGamepad,controllerPresent?4:8);}
pollGamepad();
window.addEventListener('gamepadconnected',gamepad);window.addEventListener('gamepaddisconnected',gamepad);
// Send edges immediately, refresh held input to satisfy the server watchdog,
// but avoid flooding the low-latency channel with repeated neutral snapshots.
setInterval(()=>{const elapsed=performance.now()-lastInputAt;if(dirty)sendInput(false,urgentDirty);else if(elapsed>((controlsMask()||touch)?55:500))sendInput(true);},20);
const invite=parseInvite(location.hash);if(invite)$('joinCode').value=invite.code+'.'+invite.secret;
// The game library may be blocked by Safari; do not delay authentication or button handlers.
update();
void readLibrary();
void checkBackend();
void ensureAuth().then(()=>{
  if(!role&&!busy&&$('status').textContent==='Connecting to Firebase…')status(!cloudReady?'Cloud server is not deployed/configured yet. Follow the setup instructions.':invite?'Private invite ready. Select Join room.':'Firebase ready. Create or join a private room.');
  update();
}).catch(e=>{if(!role&&!busy)status('Firebase sign-in: '+e.message+' You can press Create private room or Join room to retry.');update();});
