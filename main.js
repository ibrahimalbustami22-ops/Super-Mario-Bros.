import {initializeApp} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {getAuth,signInAnonymously} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {getDatabase,ref,set,get,onValue,remove,onDisconnect,serverTimestamp} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-database.js';
import {CLOUD_URL} from './config.js';
const $=id=>document.getElementById(id);
const status=text=>{$('status').textContent=text;};
const config={apiKey:'AIzaSyAjJBrkf-o5lhCZZDRLnLKEVdmDx9N94wo',authDomain:'nintendo-ds-online.firebaseapp.com',databaseURL:'https://nintendo-ds-online-default-rtdb.firebaseio.com',projectId:'nintendo-ds-online',appId:'1:157232469508:web:e4c600db85e7d504254751'};
const path=code=>'dsCloudRooms/'+code;
const roomCode=value=>String(value).trim().match(/(?:#room=|^)([a-f0-9]{32})$/i)?.[1].toLowerCase()||'';
const cloud=CLOUD_URL.trim().replace(/\/+$/,'');
let cloudReady=false;
try{const u=new URL(cloud);cloudReady=u.protocol==='https:'&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{}
let user,db,library,games=[],file=null,role=null,key='',code='',busy=false,version=0,roomRef=null,disconnect=null,unsub=null,inputBusy=false,dirty=true,lastInput='',lastFrame=0;
let selection=0;const canvas=$('screen'),ctx=canvas.getContext('2d',{alpha:false});ctx.imageSmoothingEnabled=false;
let keyboard=0,pad=0,pointers=new Map(),touchId=null,x=0,y=0,touch=false;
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
$('game').onchange=async()=>{const seq=++selection;file=null;$('file').value='';update();try{const k=$('game').value;if(!k)return;const f=await rec(k);if(seq!==selection)return;if(!(f instanceof Blob)||!f.size)throw Error('Game file not found. Select it manually.');file=f;status('Game selected.');}catch(e){status(e.message);}finally{update();}};
$('file').onchange=()=>{selection++;const f=$('file').files[0];file=f&&/\.nds$/i.test(f.name)?f:null;$('game').value='';if(file)status('Game selected.');update();};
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
  $('play').hidden=true;$('stats').textContent='Starting cloud emulator…';resetControls();
}
function play(t){
  active(t);busy=false;$('play').hidden=false;update();frameLoop(t);poll(t);sendInput(true);
}
async function host(){
  if($('host').disabled)return;
  if(!file||file.size<512||file.size>128*1024*1024){status('Choose a DS file up to 128 MB.');return;}
  role='host';busy=true;const t=++version;update();display();
  try{
    status('Starting cloud service…');
    const result=await (await api('/api/rooms',json({size:file.size}),true)).json();
    active(t);code=result.code;key=result.key;
    const chunk=4*1024*1024;
    for(let offset=0;offset<file.size;offset+=chunk){
      active(t);status('Uploading game to private cloud session: '+Math.round(offset*100/file.size)+'%');
      const blob=file.slice(offset,offset+chunk);
      await api(endpoint('/upload/'+offset),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:blob});
      active(t);
    }
    status('Booting both DS consoles…');await api(endpoint('/start'),{method:'POST'});active(t);
    roomRef=ref(db,path(code));await set(roomRef,{host:user.uid,createdAt:serverTimestamp(),invite:result.invite});active(t);
    disconnect=onDisconnect(roomRef);await disconnect.remove();active(t);
    const link=new URL(location.href);link.hash='room='+code;link.search='';$('roomLink').value=link.href;$('copy').disabled=false;
    status('Private room ready. Copy the invite for Player 2.');
    play(t);
  }catch(e){if(t===version)await end('Could not host: '+e.message);}
}
async function join(){
  if($('join').disabled)return;const c=roomCode($('joinCode').value);if(!c){status('Enter a room code or invite link.');return;}
  role='guest';busy=true;const t=++version;code=c;update();display();
  try{
    status('Finding the Firebase room…');roomRef=ref(db,path(code));
    await set(ref(db,path(code)+'/guest'),user.uid);active(t);
    const room=(await get(roomRef)).val();
    if(!room||room.guest!==user.uid||!room.invite)throw Error('Room not found or occupied');
    status('Opening your cloud console…');
    const result=await (await api(endpoint('/join'),json({invite:room.invite}),true)).json();active(t);key=result.key;
    $('roomLink').value=location.origin+location.pathname+'#room='+code;
    unsub=onValue(roomRef,s=>{if(t===version&&!s.exists())end('The host closed the room.');},e=>{if(t===version)end('Firebase room unavailable: '+e.message);});
    play(t);
  }catch(e){if(t===version)await end('Could not join: '+e.message);}
}
async function end(message='Left room.'){
  const oldRole=role,oldKey=key,oldCode=code,oldRef=roomRef,oldDisconnect=disconnect;
  version++;role=null;key='';code='';busy=false;roomRef=null;disconnect=null;unsub?.();unsub=null;
  resetControls();$('play').hidden=true;$('room').hidden=true;$('setup').hidden=false;status(message);update();
  if(oldKey&&oldCode){try{await fetch(cloud+'/api/rooms/'+oldCode,{method:'DELETE',headers:{Authorization:'Bearer '+oldKey},cache:'no-store',referrerPolicy:'no-referrer'});}catch{}}
  if(oldRole==='host'&&oldRef){try{await remove(oldRef);await oldDisconnect?.cancel();}catch{}}
}
$('host').onclick=host;$('join').onclick=join;$('leave').onclick=()=>end();
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('roomLink').value);status('Invite copied.');}catch{$('roomLink').select();status('Copy the selected invite.');}};
async function frameLoop(t){
  if(t!==version||!key)return;let delayed=false;
  try{const res=await api(endpoint('/frame'));if(t!==version)return;
    if(res.status===200){const blob=await res.blob();if(t!==version)return;
      if(typeof createImageBitmap==='function'){const bmp=await createImageBitmap(blob);if(t===version){ctx.drawImage(bmp,0,0,256,384);lastFrame=Date.now();}bmp.close();}
      else{const url=URL.createObjectURL(blob);try{const img=new Image();img.src=url;await img.decode();if(t===version){ctx.drawImage(img,0,0,256,384);lastFrame=Date.now();}}finally{URL.revokeObjectURL(url);}}
    }
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted. Create a new room.');return;}delayed=true;}
  if(t===version)setTimeout(()=>frameLoop(t),delayed?250:20);
}
async function poll(t){
  if(t!==version||!key)return;
  try{const d=await (await api(endpoint('/status'))).json();if(t!==version)return;const s=d.stats||{},p=d.peer||{};
    if(d.stopped||s.event==='error'||p.event==='error'){end('Cloud emulator stopped: '+(s.message||p.message||'session ended'));return;}
    const ready=s.event==='stats'||s.event==='linked';
    status(ready?(d.guest?'Player '+d.player+' · Both players connected. Open local multiplayer in the game.':'Player 1 · Waiting for Player 2. Share the private invite.'):'Starting cloud emulator…');
    $('stats').textContent='Your console: '+(s.fps??'—')+' FPS · Other console: '+(p.fps??'—')+' FPS\nDS packets sent / received: '+(s.sent??0)+' / '+(s.received??0)+(lastFrame&&Date.now()-lastFrame>1500?'\nVideo delayed — check internet connection.':'');
  }catch(e){if(t!==version)return;if(e.status===404||e.status===403){end('Room expired or cloud restarted.');return;}status('Cloud connection interrupted. Retrying…');}
  if(t===version)setTimeout(()=>poll(t),1000);
}
function controlsMask(){let mask=keyboard|pad;for(const n of pointers.values())mask|=1<<n;return mask&4095;}
function resetControls(){keyboard=pad=0;pointers.clear();touchId=null;touch=false;dirty=true;lastInput='';document.querySelectorAll('.active').forEach(b=>b.classList.remove('active'));}
async function sendInput(force=false){
  if(!key||!role||busy||inputBusy)return;
  const t=version,s=JSON.stringify({mask:controlsMask(),x,y,touch});
  if(!force&&!dirty&&lastInput===s)return;
  dirty=false;lastInput=s;inputBusy=true;
  try{await api(endpoint('/input'),{method:'POST',headers:{'Content-Type':'application/json'},body:s});}catch{dirty=true;}finally{inputBusy=false;if(dirty&&t===version)setTimeout(()=>sendInput(),20);}
}
function changed(){dirty=true;sendInput();}
const kb={ArrowUp:4,ArrowDown:5,ArrowLeft:6,ArrowRight:7,KeyX:8,KeyZ:0,KeyA:9,KeyS:1,KeyQ:10,KeyW:11,Enter:3,ShiftLeft:2,ShiftRight:2};
window.addEventListener('keydown',e=>{if(!role||busy||!(e.code in kb)||e.target.matches('input,select,textarea'))return;e.preventDefault();keyboard|=1<<kb[e.code];changed();});
window.addEventListener('keyup',e=>{if(e.code in kb){keyboard&=~(1<<kb[e.code]);if(role){e.preventDefault();changed();}}});
for(const b of document.querySelectorAll('[data-bit]')){
  b.addEventListener('pointerdown',e=>{e.preventDefault();b.setPointerCapture(e.pointerId);pointers.set(e.pointerId,+b.dataset.bit);b.classList.add('active');changed();});
  for(const name of ['pointerup','pointercancel','lostpointercapture'])b.addEventListener(name,e=>{pointers.delete(e.pointerId);if(![...pointers.values()].includes(+b.dataset.bit))b.classList.remove('active');changed();});
}
function touchPoint(e){const r=canvas.getBoundingClientRect(),fx=(e.clientX-r.left)/r.width,fy=(e.clientY-r.top)/r.height;x=Math.round(Math.max(-1,Math.min(1,fx*2-1))*32767);y=Math.round(Math.max(-1,Math.min(1,fy*2-1))*32767);touch=fy>=.5&&fy<=1&&fx>=0&&fx<=1;changed();}
canvas.addEventListener('pointerdown',e=>{if(touchId!==null)return;e.preventDefault();touchId=e.pointerId;canvas.setPointerCapture(touchId);touchPoint(e);});
canvas.addEventListener('pointermove',e=>{if(e.pointerId===touchId)touchPoint(e);});
for(const n of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(n,e=>{if(e.pointerId!==touchId)return;touchId=null;touch=false;changed();});
window.addEventListener('blur',()=>{resetControls();changed();});document.addEventListener('visibilitychange',()=>{if(document.hidden){resetControls();changed();}});
function gamepad(){let m=0;try{const g=[...(navigator.getGamepads?.()||[])].find(p=>p?.connected&&p.mapping==='standard');if(g&&!document.hidden){const map={0:0,1:8,2:1,3:9,4:10,5:11,8:2,9:3,12:4,13:5,14:6,15:7};for(const [b,bit] of Object.entries(map))if(g.buttons[b]?.pressed)m|=1<<bit;if(g.axes[0]<-.45)m|=1<<6;if(g.axes[0]>.45)m|=1<<7;if(g.axes[1]<-.45)m|=1<<4;if(g.axes[1]>.45)m|=1<<5;}}catch{}if(m!==pad){pad=m;changed();}requestAnimationFrame(gamepad);}
requestAnimationFrame(gamepad);setInterval(()=>sendInput(true),100);
const invite=roomCode(location.hash);if(invite)$('joinCode').value=invite;
try{
  await readLibrary();const app=initializeApp(config);db=getDatabase(app);user=(await signInAnonymously(getAuth(app))).user;
  status(!cloudReady?'Cloud server is not deployed/configured yet. Follow the setup instructions.':invite?'Private invite ready. Select Join room.':'Firebase ready. Create or join a private room.');update();
}catch(e){status('Firebase connection failed: '+e.message);}
