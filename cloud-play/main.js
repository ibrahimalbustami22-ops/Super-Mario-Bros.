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
let wideLayout=false,immersive=false,nativeFullscreen=false,roomMode='cartridge',roomCapacity=2;
const SYSTEM_FILES=[['bios7','bios7.bin',[16384]],['bios9','bios9.bin',[4096]],['firmware','firmware.bin',[262144,524288]]];
const topScreen=$('topScreen'),bottomScreen=$('bottomScreen'),topCtx=topScreen.getContext('2d',{alpha:false}),bottomCtx=bottomScreen.getContext('2d',{alpha:false});
topCtx.imageSmoothingEnabled=bottomCtx.imageSmoothingEnabled=false;
let lastInputAt=0;const contacts=new Map(),keysDown=new Set();
let controlSocket=null,controlReady=false,controlLatency=null,inputSequence=0;
const inputTimes=new Map();
let keyboard=0,pad=0,pointers=new Map(),touchId=null,x=0,y=0,touch=false;
let streamSocket=null,streamDecoder=null,streamReady=false,streamMode='connecting',streamFrames=0,streamSample=0;
let pendingDisplay=null,displayRAF=0,streamTarget=60,pendingRate=0,rateSentAt=0,streamStarted=0,pingMs=null,videoAverage=null,slowSamples=0,goodSamples=0,retried60=false,lastKeyRequest=0,lastRateChange=0,lastVideoAck=null;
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
  active(t);busy=false;inputSequence=0;inputBusy=false;lastInputAt=0;$('play').hidden=false;$('playInvite').hidden=role!=='host'||roomCapacity<2;if(roomCapacity===1)$('room').hidden=true;update();applyLayout();lastFrame=0;streamFrames=0;streamSample=Date.now();openControls(t);openStream(t);poll(t);
}
async function host(){
  if(busy||role)return;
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
  version++;closeControls();closeStream();role=null;key='';code='';busy=false;inputBusy=false;
  exitFullscreen();resetControls();$('play').hidden=true;applyLayout();roomMode='cartridge';roomCapacity=2;$('room').hidden=true;$('setup').hidden=false;status(message);update();
  if(oldKey&&oldCode){try{await fetch(cloud+'/api/rooms/'+oldCode,{method:'DELETE',headers:{Authorization:'Bearer '+oldKey},cache:'no-store',referrerPolicy:'no-referrer'});}catch{}}
}
$('host').onclick=host;$('join').onclick=join;$('leave').onclick=()=>end();$('playLeave').onclick=()=>end();
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('roomLink').value);status('Invite copied.');}catch{$('roomLink').select();status('Copy the selected invite.');}};
$('playInvite').onclick=()=>$('copy').click();
const landscapeQuery=matchMedia('(orientation: landscape)');
const touchQuery=matchMedia('(pointer: coarse)');
try{const pref=localStorage.getItem('ds-cloud-layout');if(['auto','portrait','landscape'].includes(pref))$('layoutMode').value=pref;}catch{}
const playEl=$('play');
const getFullscreen=()=>document.fullscreenElement||document.webkitFullscreenElement||null;
function updateFullscreen(){
  document.body.classList.toggle('fullscreen-playing',immersive&&!playEl.hidden);
  $('fullscreenToggle').textContent=immersive?'Exit fullscreen':'⛶ Fullscreen';
  $('fullscreenToggle').setAttribute('aria-pressed',String(immersive));
  applyLayout();
}
function enterFullscreen(){
  if(playEl.hidden||immersive)return;
  immersive=true;resetControls();changed(true);updateFullscreen();
  // Native fullscreen when supported; iPhone Safari can use the full-viewport CSS fallback.
  const request=playEl.requestFullscreen||playEl.webkitRequestFullscreen;
  if(request){try{Promise.resolve(request.call(playEl)).catch(()=>{});}catch{}}
}
function exitFullscreen(){
  const wasImmersive=immersive;
  immersive=false;nativeFullscreen=false;
  if(getFullscreen()===playEl){const exit=document.exitFullscreen||document.webkitExitFullscreen;if(exit){try{Promise.resolve(exit.call(document)).catch(()=>{});}catch{}}}
  if(wasImmersive){resetControls();changed(true);}
  updateFullscreen();
}
function fullscreenChanged(){
  const actual=getFullscreen()===playEl;
  if(actual&&playEl.hidden){exitFullscreen();return;}
  if(actual){nativeFullscreen=true;immersive=true;updateFullscreen();}
  else if(nativeFullscreen){nativeFullscreen=false;immersive=false;resetControls();changed(true);updateFullscreen();}
}
$('fullscreenToggle').onclick=()=>immersive?exitFullscreen():enterFullscreen();
document.addEventListener('fullscreenchange',fullscreenChanged);
document.addEventListener('webkitfullscreenchange',fullscreenChanged);
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&immersive&&!getFullscreen()){e.preventDefault();exitFullscreen();}});
function fitScreen(){
  const holder=$('screenHolder');
  if(wideLayout){
    const scale=Math.min((holder.clientWidth-4)/512,holder.clientHeight/192);
    if(scale>0)for(const c of [topScreen,bottomScreen]){c.style.width=Math.floor(256*scale)+'px';c.style.height=Math.floor(192*scale)+'px';}
    canvas.style.width=canvas.style.height='';
  }else if(immersive){
    const scale=Math.min(holder.clientWidth/256,holder.clientHeight/384);
    if(scale>0){canvas.style.width=Math.floor(256*scale)+'px';canvas.style.height=Math.floor(384*scale)+'px';}
  }else{canvas.style.width=canvas.style.height='';}
}
function applyLayout(){
  const mode=$('layoutMode').value;
  const wide=!playEl.hidden&&(mode==='landscape'||(mode==='auto'&&landscapeQuery.matches&&(immersive||touchQuery.matches||window.innerHeight<650)));
  document.body.classList.toggle('landscape-playing',wide);
  if(wide!==wideLayout){
    resetControls();changed(true);wideLayout=wide;canvas.hidden=wide;$('landscapeScreens').hidden=!wide;
    if(wide)splitScreens();
  }
  fitScreen();requestAnimationFrame(fitScreen);
}
$('layoutMode').onchange=()=>{try{localStorage.setItem('ds-cloud-layout',$('layoutMode').value);}catch{}applyLayout();};
window.addEventListener('resize',applyLayout);
window.visualViewport?.addEventListener('resize',applyLayout);
landscapeQuery.addEventListener?.('change',applyLayout);
if(typeof ResizeObserver==='function')new ResizeObserver(fitScreen).observe($('screenHolder'));
function splitScreens(){
  // Copy from a regular 2D canvas, not directly from a VideoFrame twice (WebKit cropping can misbehave).
  topCtx.drawImage(canvas,0,0,256,192,0,0,256,192);
  bottomCtx.drawImage(canvas,0,192,256,192,0,0,256,192);
}
function drawDSFrame(source){
  // Decode/draw once into the canonical 256x384 screen; portrait and landscape read the same pixels.
  ctx.drawImage(source,0,0,256,384);
  if(wideLayout)splitScreens();
}
function clearDisplay(){if(displayRAF)cancelAnimationFrame(displayRAF);displayRAF=0;if(pendingDisplay){try{pendingDisplay.close();}catch{}pendingDisplay=null;}}
function closeStream(){
  const old=streamSocket,decoder=streamDecoder;streamSocket=null;streamDecoder=null;streamReady=false;lastVideoAck=null;clearDisplay();
  if(decoder){try{decoder.close();}catch{}}
  if(old){try{old.close();}catch{}}
}
async function renderFrame(blob,t,expected=null){
  if(t!==version)return;
  if(typeof createImageBitmap==='function'){
    try{const bmp=await createImageBitmap(blob);
      try{if(t===version&&(!expected||streamSocket===expected)){drawDSFrame(bmp);lastFrame=Date.now();streamFrames++;}}finally{bmp.close();}
      return;
    }catch{}
  }
  {
    const url=URL.createObjectURL(blob);
    try{const img=new Image();img.src=url;await img.decode();if(t===version&&(!expected||streamSocket===expected)){drawDSFrame(img);lastFrame=Date.now();streamFrames++;}}finally{URL.revokeObjectURL(url);}
  }
}
function streamControl(message){
  if(!streamReady||!streamSocket||streamSocket.readyState!==WebSocket.OPEN||streamSocket.bufferedAmount>=4096)return false;
  try{streamSocket.send(JSON.stringify(message));return true;}catch{return false;}
}
function targetRate(rate){
  if(!streamMode.startsWith('H.264')||rate===streamTarget)return;
  if(pendingRate===rate&&Date.now()-rateSentAt<1500)return;
  if(streamControl({type:'rate',fps:rate})){pendingRate=rate;rateSentAt=Date.now();}
}
function askKeyframe(){if(Date.now()-lastKeyRequest>=250&&streamControl({type:'keyframe'}))lastKeyRequest=Date.now();}
function adaptiveRate(displayFps,emulatorFps,peerFps){
  if(!streamMode.startsWith('H.264')||Date.now()-streamStarted<4000)return;
  const selected=$('videoSpeed').value;
  if(selected==='60'||selected==='30'){targetRate(Number(selected));return;}
  const speed=Math.min(Number(emulatorFps),Number(peerFps));if(!Number.isFinite(speed))return;
  videoAverage=videoAverage===null?displayFps:.35*displayFps+.65*videoAverage;
  if(streamTarget===60){
    slowSamples=(speed<53||videoAverage<39)?slowSamples+1:0;goodSamples=0;
    if(slowSamples>=4&&Date.now()-lastRateChange>6000)targetRate(30);
  }else{
    slowSamples=0;goodSamples=(speed>=57&&videoAverage>=26&&(pingMs===null||pingMs<130))?goodSamples+1:0;
    if(goodSamples>=6&&Date.now()-lastRateChange>12000)targetRate(60);
  }
}
$('videoSpeed').onchange=()=>{slowSamples=goodSamples=0;videoAverage=null;retried60=false;const v=$('videoSpeed').value;if(v!=='auto')targetRate(Number(v));else targetRate(60);};
async function openStream(t,preferH264=true,attempt=0){
  streamMode='connecting';streamReady=false;streamTarget=60;pendingRate=0;streamStarted=Date.now();pingMs=null;videoAverage=null;slowSamples=goodSamples=0;retried60=false;lastRateChange=Date.now();
  let ws,decodeBusy=false,timer=null,fellBack=false,config=null,codecMode='jpeg',waitingKey=true,lastTimestamp=0,firstDecoded=false,flow=false,lastWireSeq=-1;
  if(preferH264&&typeof VideoDecoder==='function'&&typeof EncodedVideoChunk==='function'){
    const candidate={codec:'avc1.42C01F',codedWidth:256,codedHeight:384,optimizeForLatency:true,hardwareAcceleration:'prefer-hardware'};
    try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}
    if(!config){delete candidate.hardwareAcceleration;try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}}
  }
  if(t!==version)return;
  function fallback(){
    if(fellBack||t!==version)return;
    fellBack=true;clearTimeout(timer);closeStream();
    if(attempt<2){streamMode='Reconnecting video';setTimeout(()=>{if(t===version&&!streamSocket)openStream(t,preferH264,attempt+1);},350*(attempt+1));}
    else{streamMode='HTTP fallback';frameLoop(t);setTimeout(()=>{if(t===version&&streamMode==='HTTP fallback')openStream(t,true);},12000);}
    sendInput(true);
  }
  function jpegFallback(){
    if(fellBack||t!==version||streamSocket!==ws)return;
    fellBack=true;clearTimeout(timer);closeStream();openStream(t,false);
  }
  function startDecoder(){
    if(!config)throw Error('H.264 unavailable');
    const decoder=new VideoDecoder({
      output:frame=>{
        if(t!==version||streamSocket!==ws){frame.close();return;}
        firstDecoded=true;
        if(pendingDisplay)pendingDisplay.close();pendingDisplay=frame;
        if(!displayRAF)displayRAF=requestAnimationFrame(()=>{
          displayRAF=0;const latest=pendingDisplay;pendingDisplay=null;if(!latest)return;
          try{if(t===version&&streamSocket===ws){drawDSFrame(latest);lastFrame=Date.now();streamFrames++;}}finally{latest.close();}
        });
      },
      error:()=>jpegFallback()
    });
    streamDecoder=decoder;decoder.configure(config);waitingKey=true;firstDecoded=false;
    setTimeout(()=>{if(!firstDecoded&&codecMode==='h264'&&streamDecoder===decoder)jpegFallback();},5000);
  }
  try{
    const url=new URL(cloud+endpoint('/stream'));url.protocol='wss:';
    ws=new WebSocket(url);streamSocket=ws;ws.binaryType='arraybuffer';
    timer=setTimeout(fallback,5000);
    ws.onopen=()=>{if(t===version&&streamSocket===ws)ws.send(JSON.stringify({key,codec:config?'h264':'jpeg',flow:1}));};
    ws.onmessage=async event=>{
      if(t!==version||streamSocket!==ws)return;
      if(typeof event.data==='string'){
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(typeof msg.pong==='number'){const ms=Math.max(0,Math.round(performance.now()-msg.pong));pingMs=pingMs===null?ms:Math.round(.4*ms+.6*pingMs);return;}
        if(msg.rate===30||msg.rate===60){streamTarget=msg.rate;pendingRate=0;videoAverage=null;slowSamples=goodSamples=0;lastRateChange=Date.now();return;}
        if(msg.ready||msg.codec){
          try{
            if(msg.codec==='h264'){
              codecMode='h264';flow=msg.flow===1;lastWireSeq=-1;startDecoder();streamMode='H.264 / WebSocket';
            }else{
              const old=streamDecoder;streamDecoder=null;clearDisplay();if(old){try{old.close();}catch{}}
              codecMode='jpeg';lastVideoAck=null;streamMode='JPEG / WebSocket';
            }
            clearTimeout(timer);streamReady=true;streamStarted=Date.now();sendInput(true);
            if(codecMode==='h264'&&$('videoSpeed').value==='30')targetRate(30);
          }catch{jpegFallback();}
        }
        return;
      }
      if(!streamReady)return;
      if(codecMode==='h264'){
        const decoder=streamDecoder;if(!decoder||decoder.state!=='configured')return;
        try{
          const packet=new Uint8Array(event.data),header=flow?5:1;if(packet.length<=header)return;
          const keyframe=packet[0]===1;
          let gap=false;
          if(flow){const seq=new DataView(event.data).getUint32(1);gap=lastWireSeq>=0&&seq!==lastWireSeq+1;lastWireSeq=seq;lastVideoAck=seq;streamControl({type:'video_ack',seq});}
          if(decoder.decodeQueueSize>=5||gap){decoder.reset();decoder.configure(config);waitingKey=true;clearDisplay();if(!keyframe)askKeyframe();}
          if(waitingKey&&!keyframe){askKeyframe();return;}
          waitingKey=false;lastTimestamp=Math.max(lastTimestamp+1,Math.round(performance.now()*1000));
          decoder.decode(new EncodedVideoChunk({type:keyframe?'key':'delta',timestamp:lastTimestamp,duration:16667,data:packet.subarray(header)}));
        }catch{jpegFallback();}
      }else{
        if(decodeBusy)return;decodeBusy=true;
        try{await renderFrame(new Blob([event.data],{type:'image/jpeg'}),t,ws);}catch{}finally{decodeBusy=false;}
      }
    };
    ws.onerror=fallback;ws.onclose=fallback;
  }catch{fallback();}
}
async function frameLoop(t){
  if(t!==version||!key||streamReady||streamMode!=='HTTP fallback')return;let delayed=false;
  try{const res=await api(endpoint('/frame'));if(t!==version||streamMode!=='HTTP fallback')return;
    if(res.status===200)await renderFrame(await res.blob(),t);
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted. Create a new room.');return;}delayed=true;}
  if(t===version&&!streamReady&&streamMode==='HTTP fallback')setTimeout(()=>frameLoop(t),delayed?250:20);
}
async function poll(t){
  if(t!==version||!key)return;
  try{const d=await (await api(endpoint('/status'))).json();if(t!==version)return;const s=d.stats||{},p=d.peer||{},capacity=d.capacity||2,connected=d.connected??(d.guest?2:1);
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
    $('stats').textContent='Your console: '+(s.fps??'—')+' FPS · Room slowest: '+(emulatorRates.length?Math.min(...emulatorRates):'—')+' FPS · Video: '+displayFps+' FPS ('+streamMode+(streamMode.startsWith('H.264')?', target '+streamTarget:'')+')'+(pingMs!==null?' · Ping: '+pingMs+' ms':'')+' · '+(controlReady?(controlLatency===null?'Controls connected':'Control RTT: '+controlLatency+' ms'):(streamReady?'Controls: video socket':'Controls: HTTP fallback'))+'\n'+players.map(p=>'P'+p.player+': '+(p.stats?.fps??'—')+' FPS').join(' · ')+ (roomMode==='wfc'?' · WFC connection status is shown in game.':' · DS packets sent / received: '+(s.sent??0)+' / '+(s.received??0))+(lastFrame&&Date.now()-lastFrame>1500?'\nVideo delayed — check internet connection.':'');
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted.');return;}status('Cloud connection interrupted. Retrying…');}
  if(t===version)setTimeout(()=>poll(t),1000);
}
function controlsMask(){let mask=keyboard|pad;for(const n of pointers.values())mask|=1<<n;return mask&4095;}
function resetControls(){keyboard=pad=0;keysDown.clear();pointers.clear();contacts.clear();touchId=null;touch=false;dirty=true;lastInput='';document.querySelectorAll('.active').forEach(b=>b.classList.remove('active'));}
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
    if(attempt<2)setTimeout(()=>{if(t===version&&!controlSocket)openControls(t,attempt+1);},1000*(attempt+1));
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
async function sendInput(force=false,urgent=false){
  if(!key||!role||busy)return;
  const t=version,state={mask:controlsMask(),x,y,touch},snapshot=JSON.stringify(state);
  if(!force&&!dirty&&lastInput===snapshot)return;
  const control=controlReady&&controlSocket?.readyState===WebSocket.OPEN?controlSocket:null;
  const video=streamReady&&streamSocket?.readyState===WebSocket.OPEN?streamSocket:null;
  const oldest=inputTimes.values().next().value,stalled=oldest!==undefined&&performance.now()-oldest>350;
  const candidates=urgent&&stalled?[video,control]:[control,video];
  for(const ws of candidates){
    if(!ws||ws.bufferedAmount>512)continue;
    const seq=++inputSequence;
    try{
      ws.send(JSON.stringify({...state,seq}));
      if(ws===controlSocket){inputTimes.set(seq,performance.now());if(inputTimes.size>40)inputTimes.delete(inputTimes.keys().next().value);}
      dirty=false;lastInput=snapshot;lastInputAt=performance.now();return;
    }catch{}
  }
  // Never pile identical heartbeats on a congested socket. An urgent release can take a fresh HTTP path.
  if((control||video)&&!urgent){dirty=true;return;}
  if(inputBusy&&!urgent){dirty=true;return;}
  const ownBusy=!inputBusy;inputBusy=true;dirty=false;lastInput=snapshot;lastInputAt=performance.now();
  try{await api(endpoint('/input'),{...json({...state,seq:++inputSequence}),keepalive:urgent});}catch{if(t===version)dirty=true;}finally{if(t===version&&ownBusy){inputBusy=false;if(dirty)setTimeout(()=>{if(t===version)sendInput();},20);}}
}
function changed(urgent=false){dirty=true;sendInput(false,urgent);}
const kb={ArrowUp:4,ArrowDown:5,ArrowLeft:6,ArrowRight:7,KeyX:8,KeyZ:0,KeyA:9,KeyS:1,KeyQ:10,KeyW:11,Enter:3,ShiftLeft:2,ShiftRight:2};
function gameActive(){return !!role&&!busy&&!$('play').hidden&&!document.hidden;}
function refreshKeyboard(){let m=0;for(const k of keysDown)m|=1<<kb[k];if(m!==keyboard){const released=!!(keyboard&~m);keyboard=m;changed(released);highlightButtons();}}
window.addEventListener('keydown',e=>{if(!gameActive()||!(e.code in kb)||e.target?.matches?.('input,select,textarea'))return;e.preventDefault();if(e.repeat)return;keysDown.add(e.code);refreshKeyboard();});
window.addEventListener('keyup',e=>{if(e.code in kb){keysDown.delete(e.code);refreshKeyboard();if(gameActive()&&!e.target?.matches?.('input,select,textarea'))e.preventDefault();}});
const buttons=[...document.querySelectorAll('[data-bit]')];
function highlightButtons(){const mask=controlsMask();for(const b of buttons)b.classList.toggle('active',!!(mask&(1<<+b.dataset.bit)));}
function pressContact(id,b){
  if(!gameActive()||contacts.has(id))return;
  contacts.set(id,b.closest('.control-side'));pointers.set(id,+b.dataset.bit);changed();highlightButtons();
}
function moveContact(id,px,py){
  if(!contacts.has(id))return false;
  const group=contacts.get(id),b=document.elementFromPoint(px,py)?.closest('[data-bit]');
  const before=pointers.get(id),after=b&&group?.contains(b)?+b.dataset.bit:undefined;
  if(before!==after){if(after===undefined)pointers.delete(id);else pointers.set(id,after);changed(before!==undefined);highlightButtons();}
  return true;
}
function releaseContact(id){
  const contact=contacts.delete(id),had=pointers.delete(id);
  if(had){changed(true);highlightButtons();}
  if(touchId===id){touchId=null;touch=false;changed(true);return true;}
  return contact;
}
function touchPoint(target,px,py){
  const r=target.getBoundingClientRect();if(!r.width||!r.height)return;
  const fx=(px-r.left)/r.width,fy=(py-r.top)/r.height;
  const lower=target===bottomScreen,inside=fx>=0&&fx<=1&&fy>=(lower?0:.5)&&fy<=1;
  const nx=Math.round(Math.max(-1,Math.min(1,fx*2-1))*32767),ny=Math.round(Math.max(-1,Math.min(1,(lower ? .5+.5*fy : fy)*2-1))*32767);
  if(x===nx&&y===ny&&touch===inside)return;
  const released=touch&&!inside;x=nx;y=ny;touch=inside;changed(released);
}
function startStylus(id,target,px,py){
  if(!gameActive()||touchId!==null||target===topScreen)return;
  const r=target.getBoundingClientRect();if(target===canvas&&py<r.top+r.height/2)return;
  touchId=id;touchPoint(target,px,py);
}
// Real touch events are primary on iOS. Pointer capture is only used for mouse/pen and pointer-only browsers.
const nativeTouch='ontouchstart' in window||typeof window.TouchEvent==='function';
const pointerId=e=>'p:'+e.pointerId,touchKey=t=>'t:'+t.identifier;
const ignoredPointer=e=>nativeTouch&&e.pointerType==='touch';
for(const b of buttons){
  b.addEventListener('pointerdown',e=>{if(ignoredPointer(e)||!gameActive())return;e.preventDefault();pressContact(pointerId(e),b);try{b.setPointerCapture(e.pointerId);}catch{}});
  b.addEventListener('lostpointercapture',e=>releaseContact(pointerId(e)));
}
for(const target of [canvas,bottomScreen]){
  target.addEventListener('pointerdown',e=>{if(ignoredPointer(e)||!gameActive())return;e.preventDefault();startStylus(pointerId(e),target,e.clientX,e.clientY);try{target.setPointerCapture(e.pointerId);}catch{}});
  target.addEventListener('lostpointercapture',e=>releaseContact(pointerId(e)));
}
window.addEventListener('pointermove',e=>{if(ignoredPointer(e))return;const id=pointerId(e);if(touchId===id)touchPoint(wideLayout?bottomScreen:canvas,e.clientX,e.clientY);else moveContact(id,e.clientX,e.clientY);},true);
for(const n of ['pointerup','pointercancel'])window.addEventListener(n,e=>{if(!ignoredPointer(e))releaseContact(pointerId(e));},true);
$('play').addEventListener('touchstart',e=>{
  if(!nativeTouch||!gameActive())return;let handled=false;
  for(const t of Array.from(e.changedTouches||[])){const b=t.target.closest?.('[data-bit]'),id=touchKey(t);if(b){pressContact(id,b);handled=true;}else if(t.target===canvas||t.target===bottomScreen){startStylus(id,t.target,t.clientX,t.clientY);handled=true;}}
  if(handled)e.preventDefault();
},{passive:false});
window.addEventListener('touchmove',e=>{
  if(!nativeTouch)return;let handled=false;
  for(const t of Array.from(e.changedTouches||[])){const id=touchKey(t);if(touchId===id){touchPoint(wideLayout?bottomScreen:canvas,t.clientX,t.clientY);handled=true;}else if(moveContact(id,t.clientX,t.clientY))handled=true;}
  if(handled)e.preventDefault();
},{passive:false,capture:true});
for(const n of ['touchend','touchcancel'])window.addEventListener(n,e=>{
  if(!nativeTouch)return;let handled=false;
  for(const t of Array.from(e.changedTouches||[]))if(releaseContact(touchKey(t)))handled=true;
  // Recover from missing changedTouches when Safari cancels a gesture.
  const present=new Set(Array.from(e.touches||[],touchKey));
  for(const id of [...contacts.keys(),touchId])if(typeof id==='string'&&id.startsWith('t:')&&!present.has(id))if(releaseContact(id))handled=true;
  if(handled&&e.cancelable)e.preventDefault();
},{passive:false,capture:true});
function allReleased(){resetControls();changed(true);}
window.addEventListener('blur',allReleased);window.addEventListener('pagehide',allReleased);
document.addEventListener('visibilitychange',()=>{if(document.hidden)allReleased();});
function gamepad(){let m=0;try{const g=[...(navigator.getGamepads?.()||[])].find(p=>p?.connected&&p.mapping==='standard');if(g&&gameActive()&&document.hasFocus()){const map={0:0,1:8,2:1,3:9,4:10,5:11,8:2,9:3,12:4,13:5,14:6,15:7};for(const [b,bit] of Object.entries(map))if(g.buttons[b]?.pressed)m|=1<<bit;if(g.axes[0]<-.45)m|=1<<6;if(g.axes[0]>.45)m|=1<<7;if(g.axes[1]<-.45)m|=1<<4;if(g.axes[1]>.45)m|=1<<5;}}catch{}if(m!==pad){const released=!!(pad&~m);pad=m;changed(released);highlightButtons();}requestAnimationFrame(gamepad);}
requestAnimationFrame(gamepad);setInterval(()=>{if(controlsMask()||touch||dirty||performance.now()-lastInputAt>750)sendInput(true);},60);
const invite=parseInvite(location.hash);if(invite)$('joinCode').value=invite.code+'.'+invite.secret;
// The game library may be blocked by Safari; do not delay authentication or button handlers.
update();
void readLibrary();
void ensureAuth().then(()=>{
  if(!role&&!busy&&$('status').textContent==='Connecting to Firebase…')status(!cloudReady?'Cloud server is not deployed/configured yet. Follow the setup instructions.':invite?'Private invite ready. Select Join room.':'Firebase ready. Create or join a private room.');
  update();
}).catch(e=>{if(!role&&!busy)status('Firebase sign-in: '+e.message+' You can press Create private room or Join room to retry.');update();});
