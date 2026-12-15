import {initializeApp} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {initializeAuth,inMemoryPersistence,signInAnonymously} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {CLOUD_URL} from './config.js?v=joinfix-1';
const $=id=>document.getElementById(id);
const status=text=>{$('status').textContent=text;$('playInfo').textContent=text;};
const config={apiKey:'AIzaSyAjJBrkf-o5lhCZZDRLnLKEVdmDx9N94wo',authDomain:'nintendo-ds-online.firebaseapp.com',databaseURL:'https://nintendo-ds-online-default-rtdb.firebaseio.com',projectId:'nintendo-ds-online',appId:'1:157232469508:web:e4c600db85e7d504254751'};
// Private invite = opaque room ID plus server-generated secret. The server verifies both.
function parseInvite(value){const match=String(value).trim().match(/(?:#room=|^)([a-f0-9]{32})\.([A-Za-z0-9_-]{32})$/i);return match?{code:match[1].toLowerCase(),secret:match[2]}:null;}
const cloud=CLOUD_URL.trim().replace(/\/+$/,'');
let cloudReady=false;
try{const u=new URL(cloud);cloudReady=u.protocol==='https:'&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{}
let user,library,games=[],file=null,role=null,key='',code='',busy=false,version=0,inputBusy=false,dirty=true,lastInput='',lastFrame=0;
let selection=0;const canvas=$('screen'),ctx=canvas.getContext('2d',{alpha:false});ctx.imageSmoothingEnabled=false;
let wideLayout=false;
let controlSocket=null,controlReady=false,controlLatency=null,inputSequence=0;
const inputTimes=new Map();
let keyboard=0,pad=0,pointers=new Map(),touchId=null,x=0,y=0,touch=false;
let streamSocket=null,streamDecoder=null,streamReady=false,streamMode='connecting',streamFrames=0,streamSample=0;
let pendingDisplay=null,displayRAF=0,streamTarget=60,pendingRate=0,rateSentAt=0,streamStarted=0,pingMs=null,videoAverage=null,slowSamples=0,goodSamples=0,retried60=false,lastKeyRequest=0;
function update(){
  $('host').disabled=!user||!cloudReady||!file||busy||!!role;$('join').disabled=!user||!cloudReady||busy||!!role;
  $('game').disabled=busy||!!role;$('file').disabled=busy||!!role;$('joinCode').disabled=busy||!!role;
}
function rec(k){return new Promise((resolve,reject)=>{if(!library)return reject(Error('Library unavailable'));const r=library.transaction('roms','readonly').objectStore('roms').get(k);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function readLibrary(){
  try{library=await new Promise((resolve,reject)=>{const r=indexedDB.open('ds-app-studio-v1',1);r.onupgradeneeded=()=>r.transaction.abort();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    const c=await rec('ds-library-v4:catalog');games=Array.isArray(c)?c.filter(g=>typeof g?.name==='string'&&typeof g?.sha256==='string'):[];
    for(const g of games){const o=document.createElement('option');o.value=g.sha256;o.textContent=g.name;$('game').append(o);}
  }catch{}
}
$('game').onchange=async()=>{const seq=++selection;file=null;$('file').value='';update();try{const k=$('game').value;if(!k)return;const f=await rec(k);if(seq!==selection)return;if(!(f instanceof Blob)||!f.size)throw Error('Game file not found. Select it manually.');file=f;if(user&&cloudReady)status('Game selected.');}catch(e){status(e.message);}finally{update();}};
$('file').onchange=()=>{selection++;const f=$('file').files[0];file=f&&/\.nds$/i.test(f.name)?f:null;$('game').value='';if(file&&user&&cloudReady)status('Game selected.');update();};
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
  active(t);busy=false;inputSequence=0;inputBusy=false;$('play').hidden=false;$('playInvite').hidden=role!=='host';update();applyLayout();lastFrame=0;streamFrames=0;streamSample=Date.now();openControls(t);openStream(t);poll(t);
}
async function host(){
  if($('host').disabled)return;
  if(!file||file.size<512||file.size>128*1024*1024){status('Choose a DS file up to 128 MB.');return;}
  role='host';busy=true;const t=++version;update();display();
  try{
    status('Starting cloud service…');
    const result=await (await api('/api/rooms',json({size:file.size}),true)).json();
    active(t);code=result.code;key=result.key;
    const chunk=512*1024;
    for(let offset=0;offset<file.size;offset+=chunk){
      active(t);status('Uploading game to private cloud session: '+Math.round(offset*100/file.size)+'%');
      const blob=file.slice(offset,offset+chunk);
      await api(endpoint('/upload/'+offset),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:blob});
      active(t);
    }
    status('Booting both DS consoles…');await api(endpoint('/start'),{method:'POST'});active(t);
    const link=new URL(location.href);link.hash='room='+code+'.'+result.invite;link.search='';$('roomLink').value=link.href;$('copy').disabled=false;
    status('Private room ready. Copy the invite for Player 2.');
    play(t);
  }catch(e){if(t===version)await end('Could not host: '+e.message);}
}
async function join(){
  if($('join').disabled)return;
  const invite=parseInvite($('joinCode').value);
  if(!invite){status('Paste the full private invite link from Player 1. Old room codes no longer work.');return;}
  role='guest';busy=true;const t=++version;code=invite.code;update();display();
  try{
    status('Connecting to your private cloud console…');
    const result=await (await api(endpoint('/join'),json({invite:invite.secret}),true)).json();active(t);key=result.key;
    $('roomLink').value=location.origin+location.pathname+'#room='+code+'.'+invite.secret;
    play(t);
  }catch(e){if(t===version)await end('Could not join: '+e.message);}
}
async function end(message='Left room.'){
  const oldKey=key,oldCode=code;
  version++;closeControls();closeStream();role=null;key='';code='';busy=false;inputBusy=false;
  resetControls();$('play').hidden=true;applyLayout();$('room').hidden=true;$('setup').hidden=false;status(message);update();
  if(oldKey&&oldCode){try{await fetch(cloud+'/api/rooms/'+oldCode,{method:'DELETE',headers:{Authorization:'Bearer '+oldKey},cache:'no-store',referrerPolicy:'no-referrer'});}catch{}}
}
$('host').onclick=host;$('join').onclick=join;$('leave').onclick=()=>end();$('playLeave').onclick=()=>end();
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('roomLink').value);status('Invite copied.');}catch{$('roomLink').select();status('Copy the selected invite.');}};
$('playInvite').onclick=()=>$('copy').click();
const landscapeQuery=matchMedia('(orientation: landscape)');
const touchQuery=matchMedia('(pointer: coarse)');
try{const pref=localStorage.getItem('ds-cloud-layout');if(['auto','portrait','landscape'].includes(pref))$('layoutMode').value=pref;}catch{}
function fitScreen(){
  if(!wideLayout){canvas.style.width='';canvas.style.height='';return;}
  const holder=$('screenHolder'),scale=Math.min(holder.clientWidth/canvas.width,holder.clientHeight/canvas.height);
  if(scale>0){canvas.style.width=Math.floor(canvas.width*scale)+'px';canvas.style.height=Math.floor(canvas.height*scale)+'px';}
}
function applyLayout(){
  const mode=$('layoutMode').value;
  const wide=!$('play').hidden&&(mode==='landscape'||(mode==='auto'&&landscapeQuery.matches&&(touchQuery.matches||window.innerHeight<650)));
  document.body.classList.toggle('landscape-playing',wide);
  if(wide!==wideLayout){
    // Coordinates remain canonical top/bottom for melonDS even when the screen moves.
    if(touchId!==null){const id=touchId;touchId=null;touch=false;try{canvas.releasePointerCapture(id);}catch{}changed();}
    wideLayout=wide;canvas.width=wide?512:256;canvas.height=wide?192:384;ctx.imageSmoothingEnabled=false;
  }
  fitScreen();requestAnimationFrame(fitScreen);
}
$('layoutMode').onchange=()=>{try{localStorage.setItem('ds-cloud-layout',$('layoutMode').value);}catch{}applyLayout();};
window.addEventListener('resize',applyLayout);
landscapeQuery.addEventListener?.('change',applyLayout);
if(typeof ResizeObserver==='function')new ResizeObserver(fitScreen).observe($('screenHolder'));
function drawDSFrame(source){
  if(!wideLayout){ctx.drawImage(source,0,0,256,384);return;}
  const w=source.displayWidth||source.videoWidth||source.naturalWidth||source.width;
  const h=source.displayHeight||source.videoHeight||source.naturalHeight||source.height;
  ctx.drawImage(source,0,0,w,h/2,0,0,256,192);
  ctx.drawImage(source,0,h/2,w,h/2,256,0,256,192);
}
function clearDisplay(){if(displayRAF)cancelAnimationFrame(displayRAF);displayRAF=0;if(pendingDisplay){try{pendingDisplay.close();}catch{}pendingDisplay=null;}}
function closeStream(){
  const old=streamSocket,decoder=streamDecoder;streamSocket=null;streamDecoder=null;streamReady=false;clearDisplay();
  if(decoder){try{decoder.close();}catch{}}
  if(old){try{old.close();}catch{}}
}
async function renderFrame(blob,t){
  if(t!==version)return;
  if(typeof createImageBitmap==='function'){
    const bmp=await createImageBitmap(blob);
    try{if(t===version){drawDSFrame(bmp);lastFrame=Date.now();streamFrames++;}}finally{bmp.close();}
  }else{
    const url=URL.createObjectURL(blob);
    try{const img=new Image();img.src=url;await img.decode();if(t===version){drawDSFrame(img);lastFrame=Date.now();streamFrames++;}}finally{URL.revokeObjectURL(url);}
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
    if(slowSamples>=3)targetRate(30);
  }else{
    slowSamples=0;goodSamples=(speed>=57&&videoAverage>=26&&(pingMs===null||pingMs<130))?goodSamples+1:0;
    if(goodSamples>=12&&!retried60){retried60=true;targetRate(60);}
  }
}
$('videoSpeed').onchange=()=>{slowSamples=goodSamples=0;videoAverage=null;retried60=false;const v=$('videoSpeed').value;if(v!=='auto')targetRate(Number(v));else targetRate(60);};
async function openStream(t,preferH264=true){
  streamMode='connecting';streamReady=false;streamTarget=60;pendingRate=0;streamStarted=Date.now();pingMs=null;videoAverage=null;slowSamples=goodSamples=0;retried60=false;
  let ws,decodeBusy=false,timer=null,fellBack=false,config=null,codecMode='jpeg',waitingKey=true,lastTimestamp=0,firstDecoded=false;
  if(preferH264&&typeof VideoDecoder==='function'&&typeof EncodedVideoChunk==='function'){
    const candidate={codec:'avc1.42C01F',codedWidth:256,codedHeight:384,optimizeForLatency:true,hardwareAcceleration:'prefer-hardware'};
    try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}
    if(!config){delete candidate.hardwareAcceleration;try{if((await VideoDecoder.isConfigSupported(candidate)).supported)config=candidate;}catch{}}
  }
  if(t!==version)return;
  function fallback(){
    if(fellBack||t!==version)return;
    fellBack=true;clearTimeout(timer);closeStream();streamMode='HTTP fallback';frameLoop(t);sendInput(true);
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
    ws.onopen=()=>{if(t===version&&streamSocket===ws)ws.send(JSON.stringify({key,codec:config?'h264':'jpeg'}));};
    ws.onmessage=async event=>{
      if(t!==version||streamSocket!==ws)return;
      if(typeof event.data==='string'){
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(typeof msg.pong==='number'){const ms=Math.max(0,Math.round(performance.now()-msg.pong));pingMs=pingMs===null?ms:Math.round(.4*ms+.6*pingMs);return;}
        if(msg.rate===30||msg.rate===60){streamTarget=msg.rate;pendingRate=0;videoAverage=null;slowSamples=goodSamples=0;return;}
        if(msg.ready||msg.codec){
          try{
            if(msg.codec==='h264'){
              codecMode='h264';startDecoder();streamMode='H.264 / WebSocket';
            }else{
              const old=streamDecoder;streamDecoder=null;clearDisplay();if(old){try{old.close();}catch{}}
              codecMode='jpeg';streamMode='JPEG / WebSocket';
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
          const packet=new Uint8Array(event.data);if(packet.length<2)return;
          const keyframe=packet[0]===1;
          if(decoder.decodeQueueSize>=6){decoder.reset();decoder.configure(config);waitingKey=true;clearDisplay();askKeyframe();}
          if(waitingKey&&!keyframe)return;
          waitingKey=false;lastTimestamp=Math.max(lastTimestamp+1,Math.round(performance.now()*1000));
          decoder.decode(new EncodedVideoChunk({type:keyframe?'key':'delta',timestamp:lastTimestamp,duration:16667,data:packet.subarray(1)}));
        }catch{jpegFallback();}
      }else{
        if(decodeBusy)return;decodeBusy=true;
        try{await renderFrame(new Blob([event.data],{type:'image/jpeg'}),t);}catch{}finally{decodeBusy=false;}
      }
    };
    ws.onerror=fallback;ws.onclose=fallback;
  }catch{fallback();}
}
async function frameLoop(t){
  if(t!==version||!key||streamReady)return;let delayed=false;
  try{const res=await api(endpoint('/frame'));if(t!==version)return;
    if(res.status===200)await renderFrame(await res.blob(),t);
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted. Create a new room.');return;}delayed=true;}
  if(t===version&&!streamReady)setTimeout(()=>frameLoop(t),delayed?250:20);
}
async function poll(t){
  if(t!==version||!key)return;
  try{const d=await (await api(endpoint('/status'))).json();if(t!==version)return;const s=d.stats||{},p=d.peer||{};
    if(d.stopped||s.event==='error'||p.event==='error'){end('Cloud emulator stopped: '+(s.message||p.message||'session ended'));return;}
    const ready=s.event==='stats'||s.event==='linked';
    status(ready?(d.guest?'Player '+d.player+' · Both players connected. Open local multiplayer in the game.':'Player 1 · Waiting for Player 2. Share the private invite.'):'Starting cloud emulator…');
    const elapsed=(Date.now()-streamSample)/1000,displayFps=elapsed>0?Math.round(streamFrames/elapsed):0;streamFrames=0;streamSample=Date.now();
    if(streamReady)streamControl({type:'ping',id:Math.round(performance.now())});
    if(s.event==='stats'&&p.event==='stats')adaptiveRate(displayFps,s.fps,p.fps);
    $('stats').textContent='Your console: '+(s.fps??'—')+' FPS · Other console: '+(p.fps??'—')+' FPS · Video: '+displayFps+' FPS ('+streamMode+(streamMode.startsWith('H.264')?', target '+streamTarget:'')+')'+(pingMs!==null?' · Ping: '+pingMs+' ms':'')+' · '+(controlReady?(controlLatency===null?'Controls connected':'Control RTT: '+controlLatency+' ms'):(streamReady?'Controls: video socket':'Controls: HTTP fallback'))+'\nDS packets sent / received: '+(s.sent??0)+' / '+(s.received??0)+(lastFrame&&Date.now()-lastFrame>1500?'\nVideo delayed — check internet connection.':'');
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted.');return;}status('Cloud connection interrupted. Retrying…');}
  if(t===version)setTimeout(()=>poll(t),1000);
}
function controlsMask(){let mask=keyboard|pad;for(const n of pointers.values())mask|=1<<n;return mask&4095;}
function resetControls(){keyboard=pad=0;pointers.clear();touchId=null;touch=false;dirty=true;lastInput='';document.querySelectorAll('.active').forEach(b=>b.classList.remove('active'));}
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
async function sendInput(force=false){
  if(!key||!role||busy)return;
  const t=version,state={mask:controlsMask(),x,y,touch},snapshot=JSON.stringify(state);
  if(!force&&!dirty&&lastInput===snapshot)return;
  const ws=controlReady&&controlSocket?.readyState===WebSocket.OPEN?controlSocket:streamReady&&streamSocket?.readyState===WebSocket.OPEN?streamSocket:null;
  if(ws&&ws.bufferedAmount<4096){
    const seq=++inputSequence;
    try{
      ws.send(JSON.stringify({...state,seq}));
      if(ws===controlSocket){
        inputTimes.set(seq,performance.now());
        if(inputTimes.size>40)inputTimes.delete(inputTimes.keys().next().value);
      }
      dirty=false;lastInput=snapshot;return;
    }catch{}
  }else if(ws){dirty=true;return;}
  if(inputBusy){dirty=true;return;}
  dirty=false;lastInput=snapshot;inputBusy=true;
  try{await api(endpoint('/input'),json({...state,seq:++inputSequence}));}catch{if(t===version)dirty=true;}finally{if(t===version){inputBusy=false;if(dirty)setTimeout(()=>{if(t===version)sendInput();},20);}}
}
function changed(){dirty=true;sendInput();}
const kb={ArrowUp:4,ArrowDown:5,ArrowLeft:6,ArrowRight:7,KeyX:8,KeyZ:0,KeyA:9,KeyS:1,KeyQ:10,KeyW:11,Enter:3,ShiftLeft:2,ShiftRight:2};
window.addEventListener('keydown',e=>{if(!role||busy||!(e.code in kb)||e.target.matches('input,select,textarea'))return;e.preventDefault();if(e.repeat)return;keyboard|=1<<kb[e.code];changed();});
window.addEventListener('keyup',e=>{if(e.code in kb){keyboard&=~(1<<kb[e.code]);if(role){e.preventDefault();changed();}}});
for(const b of document.querySelectorAll('[data-bit]')){
  b.addEventListener('pointerdown',e=>{e.preventDefault();pointers.set(e.pointerId,+b.dataset.bit);changed();try{b.setPointerCapture(e.pointerId);}catch{}b.classList.add('active');});
  for(const name of ['pointerup','pointercancel','lostpointercapture'])b.addEventListener(name,e=>{if(!pointers.delete(e.pointerId))return;changed();if(![...pointers.values()].includes(+b.dataset.bit))b.classList.remove('active');});
}
function touchPoint(e){
  const r=canvas.getBoundingClientRect();if(!r.width||!r.height)return;
  let fx=(e.clientX-r.left)/r.width,fy=(e.clientY-r.top)/r.height;
  if(wideLayout){touch=fx>=.5&&fx<=1&&fy>=0&&fy<=1;fx=2*(fx-.5);fy=.5+fy*.5;}
  else touch=fy>=.5&&fy<=1&&fx>=0&&fx<=1;
  x=Math.round(Math.max(-1,Math.min(1,fx*2-1))*32767);y=Math.round(Math.max(-1,Math.min(1,fy*2-1))*32767);changed();
}
canvas.addEventListener('pointerdown',e=>{if(touchId!==null)return;e.preventDefault();touchId=e.pointerId;canvas.setPointerCapture(touchId);touchPoint(e);});
canvas.addEventListener('pointermove',e=>{if(e.pointerId===touchId)touchPoint(e);});
for(const n of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(n,e=>{if(e.pointerId!==touchId)return;touchId=null;touch=false;changed();});
window.addEventListener('blur',()=>{resetControls();changed();});document.addEventListener('visibilitychange',()=>{if(document.hidden){resetControls();changed();}});
function gamepad(){let m=0;try{const g=[...(navigator.getGamepads?.()||[])].find(p=>p?.connected&&p.mapping==='standard');if(g&&!document.hidden){const map={0:0,1:8,2:1,3:9,4:10,5:11,8:2,9:3,12:4,13:5,14:6,15:7};for(const [b,bit] of Object.entries(map))if(g.buttons[b]?.pressed)m|=1<<bit;if(g.axes[0]<-.45)m|=1<<6;if(g.axes[0]>.45)m|=1<<7;if(g.axes[1]<-.45)m|=1<<4;if(g.axes[1]>.45)m|=1<<5;}}catch{}if(m!==pad){pad=m;changed();}requestAnimationFrame(gamepad);}
requestAnimationFrame(gamepad);setInterval(()=>sendInput(true),50);
const invite=parseInvite(location.hash);if(invite)$('joinCode').value=invite.code+'.'+invite.secret;
try{
  await readLibrary();const app=initializeApp(config);const auth=initializeAuth(app,{persistence:inMemoryPersistence});user=(await signInAnonymously(auth)).user;
  status(!cloudReady?'Cloud server is not deployed/configured yet. Follow the setup instructions.':invite?'Private invite ready. Select Join room.':'Firebase ready. Create or join a private room.');update();
}catch(e){status('Firebase connection failed: '+e.message);}
