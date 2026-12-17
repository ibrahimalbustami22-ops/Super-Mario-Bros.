"""Cloud-hosted DS Library multiplayer. No ROMs bundled; private ephemeral sessions."""
import asyncio, hmac, json, struct, math, multiprocessing as mp, os, queue, re, secrets, shutil, tempfile, threading, time
from contextlib import asynccontextmanager
from collections import deque
from pathlib import Path
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from native_host import Room, worker, free_ports, LatestFrameMailbox, AudioRing, DS_SYSTEM_FILES

PROJECT=os.getenv("FIREBASE_PROJECT_ID","nintendo-ds-online")
ORIGIN=os.getenv("APP_ORIGIN","https://ibrahimalbustami22-ops.github.io")
CORE=Path(os.getenv("CORE_PATH","/app/core/melondsds_libretro.so"))
MAX_ROOMS=max(1,min(4,int(os.getenv("MAX_ROOMS","1"))))
# Reserve every native console upfront, so four-player rooms cannot overload another room.
MAX_CONSOLES=max(2,min(8,int(os.getenv("MAX_CONSOLES","4"))))
WFC_ACCESS_CODE=os.getenv("WFC_ACCESS_CODE","")
WFC_GUARD=Path(os.getenv("WFC_GUARD_PATH","/app/wfc_guard.so"))
WFC_FAILURES=deque();spawn_lock=threading.Lock()
MAX_BYTES=128*1024*1024
CHUNK=4*1024*1024
IDLE=120
GUEST_IDLE=30
MAX_LIFETIME=7200
CTX=mp.get_context("spawn")
rooms={}
lock=threading.RLock()
verify_lock=threading.Lock()
code_re=re.compile(r"^[0-9a-f]{32}$")

def auth_header(req):
    value=req.headers.get("authorization","")
    if not value.startswith("Bearer ") or len(value)>8192:raise HTTPException(401,"Authentication required")
    return value[7:]

def firebase_uid(req):
    # Firebase ID tokens only, not service-account credentials. Verify signature and audience.
    from google.oauth2.id_token import verify_firebase_token
    from google.auth.transport.requests import Request as GoogleRequest
    from cachecontrol import CacheControl
    import requests
    global _google_request
    try:
        with verify_lock:
            try: transport=_google_request
            except NameError:
                transport=_google_request=GoogleRequest(session=CacheControl(requests.Session()))
        data=verify_firebase_token(auth_header(req),transport,audience=PROJECT)
        uid=data.get("sub")
        if data.get("iss")!="https://securetoken.google.com/"+PROJECT or not isinstance(uid,str) or not 0<len(uid)<=128:raise ValueError("Invalid issuer/subject")
        return uid
    except HTTPException:raise
    except Exception:raise HTTPException(401,"Invalid or expired Firebase sign-in")

def equal(a,b):
    return isinstance(a,str) and isinstance(b,str) and hmac.compare_digest(a,b)

def wfc_ready():
    return 20<=len(WFC_ACCESS_CODE)<=128 and WFC_ACCESS_CODE.isascii() and WFC_ACCESS_CODE.isprintable() and WFC_GUARD.is_file()

def verify_wfc_code(code):
    if not wfc_ready():raise HTTPException(503,"WFC is disabled. Set a private WFC_ACCESS_CODE (20+ ASCII characters) in Railway and deploy the WFC server.")
    now=time.monotonic()
    with lock:
        while WFC_FAILURES and now-WFC_FAILURES[0]>60:WFC_FAILURES.popleft()
        if len(WFC_FAILURES)>=10:raise HTTPException(429,"Too many incorrect WFC access codes. Wait one minute and try again.")
        if not isinstance(code,str) or not code.isascii() or not hmac.compare_digest(code,WFC_ACCESS_CODE):
            WFC_FAILURES.append(now)
            raise HTTPException(403,"Incorrect private WFC access code.")

def spawn_worker(process,wfc):
    # spawn inherits the environment at process creation; regular rooms stay offline.
    with spawn_lock:
        if not wfc:process.start();return
        previous=os.environ.get("LD_PRELOAD")
        try:
            os.environ["LD_PRELOAD"]=str(WFC_GUARD)+((":"+previous) if previous else "")
            process.start()
        finally:
            if previous is None:os.environ.pop("LD_PRELOAD",None)
            else:os.environ["LD_PRELOAD"]=previous

class Session:
    def __init__(self,uid,size,count=2,mode="cartridge"):
        self.code=secrets.token_hex(16);self.host=uid;self.count=count;self.players=[uid]+[None]*(count-1)
        self.invite=secrets.token_urlsafe(24);self.keys=[secrets.token_urlsafe(32) for _ in range(count)]
        self.size=size;self.received=0;self.mode=mode
        self.directory=Path(tempfile.mkdtemp(prefix="ds-room-"));self.rom=self.directory/"game.nds";self.rom.touch()
        self.created=time.monotonic();self.seen=[self.created]+[None]*(count-1);self.last_frame=[0.]*count;self.last_input=[0.]*count;self.last_input_seq=[-1]*count;self.control_epoch=[0]*count;self.audio_epoch=[0]*count;self.audio_rings=[]
        self.room=None;self.processes=[];self.stop_event=None;self.mutex=threading.RLock();self.closed=False
    def validate_system_files(self):
        if self.mode=="download" and any(not (self.directory/"system"/name).is_file() or (self.directory/"system"/name).stat().st_size not in sizes for name,sizes in DS_SYSTEM_FILES.items()):raise HTTPException(409,"Download Play requires all three DS system files")
    def start(self):
        if self.room:return
        if self.received!=self.size:raise HTTPException(409,"Game upload is incomplete")
        self.validate_system_files()
        if self.mode=="wfc" and not wfc_ready():raise HTTPException(503,"WFC is disabled on this server")
        if not CORE.is_file():raise HTTPException(503,"Native emulator is not installed")
        self.stop_event=CTX.Event();states=[CTX.Array("q",[0]*11,lock=True) for _ in range(self.count)]
        frames=[LatestFrameMailbox(CTX) for _ in range(self.count)];reports=CTX.Queue(100);self.barrier=barrier=CTX.Barrier(self.count);ports=tuple(free_ports(self.count))
        self.video_modes=[CTX.Value('i',-1) for _ in range(self.count)]
        self.room=Room(states,frames,reports,self.stop_event,self.video_modes,idle_video=True)
        self.audio_rings=[AudioRing(CTX) for _ in range(self.count)]
        try:
            for i in range(self.count):
                p=CTX.Process(target=worker,args=(str(CORE),str(self.rom),i,ports[i],ports,states[i],frames[i],reports,str(self.directory),barrier,self.stop_event,self.video_modes[i],self.mode=="download",self.mode=="wfc",self.audio_rings[i]))
                spawn_worker(p,self.mode=="wfc");self.processes.append(p)
        except BaseException:
            self.stop_event.set();raise
    def release_guest(self,i):
        # Guests occupy independent seats. Invalidate only that seat's key, video, and inputs.
        if not 1<=i<self.count:return
        self.players[i]=None;self.seen[i]=None;self.keys[i]=secrets.token_urlsafe(32)
        self.last_frame[i]=0.;self.last_input[i]=0.;self.last_input_seq[i]=-1;self.control_epoch[i]+=1;self.audio_epoch[i]+=1
        if self.audio_rings:self.audio_rings[i].active.value=0
        if self.room:
            self.room.select_stream(i,-1)
            with self.room.states[i].get_lock():self.room.states[i][:]=[0]*len(self.room.states[i])
    def terminate(self):
        with self.mutex:
            self.closed=True
            if self.stop_event:self.stop_event.set()
            for p in self.processes:
                p.join(.7)
                if p.is_alive():p.terminate();p.join(.7)
                if p.is_alive():p.kill();p.join(.5)
            if self.room:
                for q in self.room.frames+[self.room.reports]:
                    try:q.close();q.cancel_join_thread()
                    except Exception:pass
            shutil.rmtree(self.directory,ignore_errors=True)

def retire(sess):
    # Keep the reservation while cleanup is in progress, so replacement rooms don't overcommit CPU.
    with lock:
        if rooms.get(sess.code) is not sess or sess.closed:return
        sess.closed=True
    try:sess.terminate()
    finally:
        with lock:
            if rooms.get(sess.code) is sess:rooms.pop(sess.code,None)

def find(code):
    if not code_re.fullmatch(code):raise HTTPException(404,"Room not found")
    with lock:s=rooms.get(code)
    if not s or s.closed:raise HTTPException(404,"Room expired or not found")
    return s

def player(req,code,host_only=False):
    return player_token(code,auth_header(req),host_only)

def player_token(code,token,host_only=False):
    s=find(code)
    with s.mutex:
        if s.closed:raise HTTPException(404,"Room closed")
        i=next((i for i,k in enumerate(s.keys) if equal(k,token)),None)
        if i is None or (host_only and i!=0) or (s.players[i] is None):raise HTTPException(403,"Private player key not accepted")
        s.seen[i]=time.monotonic()
    return s,i

def sweep():
    now=time.monotonic()
    with lock:sessions=list(rooms.values())
    for s in sessions:
        with s.mutex:
            if s.closed:continue
            for i in range(1,s.count):
                if s.players[i] and s.seen[i] is not None and now-s.seen[i]>GUEST_IDLE:s.release_guest(i)
            expired=now-s.created>MAX_LIFETIME or now-s.seen[0]>IDLE
            if not expired and s.stop_event and s.stop_event.is_set():
                expired=now-max(t for t in s.seen if t is not None)>15
        if expired:retire(s)

async def cleaner():
    while True:
        await asyncio.sleep(5)
        await asyncio.to_thread(sweep)

@asynccontextmanager
async def lifespan(app):
    task=asyncio.create_task(cleaner())
    yield
    task.cancel()
    with lock:sessions=list(rooms.values())
    for s in sessions:await asyncio.to_thread(retire,s)

app=FastAPI(lifespan=lifespan,docs_url=None,redoc_url=None,openapi_url=None)
app.add_middleware(CORSMiddleware,allow_origins=[ORIGIN],allow_methods=["GET","POST","DELETE"],allow_headers=["Authorization","Content-Type"],max_age=600)

@app.middleware("http")
async def privacy(req,call_next):
    response=await call_next(req)
    response.headers["Cache-Control"]="no-store"
    response.headers["Referrer-Policy"]="no-referrer"
    response.headers["X-Content-Type-Options"]="nosniff"
    return response

@app.get("/")
def health():
    return {"service":"DS Library cloud multiplayer","coreReady":CORE.is_file(),"maxPlayers":min(4,MAX_CONSOLES),"wfcReady":wfc_ready(),"wfcProvider":"Kaeru WFC","build":"paced-v10","videoQualityVersion":3,"pacedVideo":1,"audio":True,"inputProtocol":4,"frameTiming":2}

async def bounded_body(req,limit):
    raw=bytearray()
    async for piece in req.stream():
        if len(raw)+len(piece)>limit:raise HTTPException(413,"Request too large")
        raw.extend(piece)
    return bytes(raw)

async def body_json(req,limit=2048):
    try:d=json.loads(await bounded_body(req,limit))
    except HTTPException:raise
    except Exception:raise HTTPException(400,"Invalid JSON")
    if not isinstance(d,dict):raise HTTPException(400,"Expected JSON object")
    return d

@app.post("/api/rooms")
async def create_room(req:Request):
    uid=await asyncio.to_thread(firebase_uid,req);d=await body_json(req)
    n=d.get("size");count=d.get("players",2);mode=d.get("mode","cartridge")
    if mode not in ("cartridge","download","wfc"):raise HTTPException(400,"Invalid multiplayer mode")
    minimum=1 if mode=="wfc" else 2
    if type(count) is not int or not minimum<=count<=4:raise HTTPException(400,"Choose "+str(minimum)+" to 4 virtual consoles")
    if mode=="wfc":verify_wfc_code(d.get("wfcCode"))
    if count>MAX_CONSOLES:raise HTTPException(503,"This cloud host currently supports fewer consoles")
    if type(n) is not int or not 512<=n<=MAX_BYTES:raise HTTPException(400,"Choose a DS file between 512 bytes and 128 MB")
    if not CORE.is_file():raise HTTPException(503,"Cloud emulator not ready")
    with lock:
        if any(s.host==uid for s in rooms.values()):raise HTTPException(409,"You already have a room. Leave it or wait for it to expire.")
        if len(rooms)>=MAX_ROOMS or sum(room.count for room in rooms.values())+count>MAX_CONSOLES:raise HTTPException(503,"Cloud host is busy. Try a smaller room or wait until another game ends.")
        s=Session(uid,n,count,mode);rooms[s.code]=s
    return {"code":s.code,"key":s.keys[0],"invite":s.invite,"player":1,"capacity":s.count,"mode":s.mode}

@app.post("/api/rooms/{code}/upload/{offset}")
async def upload(code:str,offset:int,req:Request):
    s,_=player(req,code,True)
    if offset<0:raise HTTPException(400,"Invalid offset")
    raw=await bounded_body(req,CHUNK)
    with s.mutex:
        if s.closed or s.room or offset!=s.received or not raw or offset+len(raw)>s.size:raise HTTPException(409,"Upload position invalid")
        with s.rom.open("ab") as f:f.write(raw)
        s.received+=len(raw)
        return {"received":s.received}

@app.post("/api/rooms/{code}/system/{name}")
async def upload_system(code:str,name:str,req:Request):
    s,_=player(req,code,True)
    sizes=DS_SYSTEM_FILES.get(name)
    if not sizes:raise HTTPException(400,"Unknown DS system file")
    raw=await bounded_body(req,max(sizes))
    if len(raw) not in sizes:raise HTTPException(400,"Incorrect size for "+name)
    with s.mutex:
        if s.closed or s.room or s.mode!="download":raise HTTPException(409,"System files are accepted only before starting a Download Play room")
        directory=s.directory/"system";directory.mkdir(exist_ok=True)
        tmp=directory/(name+".tmp");tmp.write_bytes(raw);tmp.replace(directory/name)
    return {"received":len(raw)}

@app.post("/api/rooms/{code}/start")
def start(code:str,req:Request):
    s,_=player(req,code,True)
    with s.mutex:
        if s.closed:raise HTTPException(404,"Room closed")
        s.start()
    return {"started":True}

@app.post("/api/rooms/{code}/join")
async def join(code:str,req:Request):
    uid=await asyncio.to_thread(firebase_uid,req);d=await body_json(req);s=find(code)
    with s.mutex:
        if s.closed or not s.room or s.stop_event.is_set() or not equal(s.invite,d.get("invite")):raise HTTPException(403,"Invite invalid or room not ready")
        if uid==s.host:raise HTTPException(409,"Host and guest need separate browser sessions")
        now=time.monotonic()
        for i in range(1,s.count):
            if s.players[i] and s.seen[i] is not None and now-s.seen[i]>GUEST_IDLE:s.release_guest(i)
        if uid in s.players:
            i=s.players.index(uid);s.release_guest(i) # New connection, new sequence and key.
        else:
            i=next((i for i in range(1,s.count) if s.players[i] is None),None)
            if i is None:raise HTTPException(409,"Room is full. Ask a player to leave or wait 30 seconds after they disconnect.")
        s.players[i]=uid;s.seen[i]=now
        return {"key":s.keys[i],"player":i+1,"capacity":s.count,"mode":s.mode}

@app.get("/api/rooms/{code}/frame")
def frame(code:str,req:Request):
    s,i=player(req,code)
    if not s.room:raise HTTPException(409,"Game not started")
    now=time.monotonic()
    with s.mutex:
        if now-s.last_frame[i]<.025:return Response(status_code=204)
        s.last_frame[i]=now
        s.room.ensure_jpeg(i)
    img=s.room.images[i]
    return Response(content=img or b"",status_code=200 if img else 204,media_type="image/jpeg" if img else None)

@app.get("/api/rooms/{code}/status")
def status(code:str,req:Request):
    s,i=player(req,code)
    with s.mutex:
        connected=sum(uid is not None for uid in s.players)
        players=[{"player":j+1,"connected":uid is not None,"stats":dict(s.room.stats[j]) if s.room else {}} for j,uid in enumerate(s.players)]
        peer=next((p["stats"] for p in players if p["player"]!=i+1 and p["connected"]),{})
        if s.room and any(p.exitcode not in (None,0) for p in s.processes):s.stop_event.set()
        return {"player":i+1,"capacity":s.count,"mode":s.mode,"connected":connected,"players":players,"stopped":bool(s.stop_event and s.stop_event.is_set()),"stats":players[i]["stats"],"peer":peer,"guest":connected>1}

def apply_input(s,i,d,token):
    if not isinstance(d,dict):raise HTTPException(400,"Expected JSON input")
    mask,x,y,touch=d.get("mask"),d.get("x"),d.get("y"),d.get("touch")
    if not all(type(v) is int for v in (mask,x,y)) or not 0<=mask<=4095 or abs(x)>32767 or abs(y)>32767 or type(touch) is not bool:raise HTTPException(400,"Invalid input")
    seq=d.get("seq")
    if seq is not None and (type(seq) is not int or not 0<=seq<=2**53-1):raise HTTPException(400,"Invalid input sequence")
    now=time.monotonic()
    with s.mutex:
        if s.closed or not equal(token,s.keys[i]) or (s.players[i] is None):raise HTTPException(403,"Private player key not accepted")
        if not s.room:raise HTTPException(409,"Game not started")
        # Ordered snapshots prevent old HTTP/stream inputs overriding a newer control message.
        if seq is None:
            if s.last_input_seq[i]>=0:return False
        elif seq<=s.last_input_seq[i]:return False
        else:s.last_input_seq[i]=seq
        with s.room.states[i].get_lock():
            state=s.room.states[i];values=[mask,x,y,int(touch)]
            # Never discard a quick release or other changed button state.
            if now-s.last_input[i]<.008 and list(state[:4])==values:return True
            s.last_input[i]=now
            if len(state)>=9:
                # Preserve new button and stylus-down edges until the core reads them.
                # Release is still the current state; the latch survives only one frame.
                if now*1000-state[4]>300:state[5:9]=[0,0,0,0];old_mask=old_touch=0
                else:old_mask,old_touch=state[0],state[3]
                state[5]|=mask&~old_mask
                if touch and not old_touch:state[6:9]=[1,x,y]
                if len(state)>=11 and seq is not None and ((mask&~old_mask) or (touch and not old_touch)):
                    state[9:11]=[seq,int(now*1000)]
            state[:5]=values+[int(now*1000)]
        return True

@app.post("/api/rooms/{code}/input")
async def input_state(code:str,req:Request):
    token=auth_header(req);s,i=player_token(code,token)
    d=await body_json(req,512);apply_input(s,i,d,token)
    return Response(status_code=204)

@app.websocket("/api/rooms/{code}/controls")
async def controls(ws:WebSocket,code:str):
    """Independent, authenticated low-volume controller channel."""
    if ws.headers.get("origin")!=ORIGIN:
        await ws.close(code=1008);return
    await ws.accept()
    sess=None;i=None;token=None;epoch=None;last_seq=None;ack_task=None
    try:
        raw=await asyncio.wait_for(ws.receive_text(),timeout=5)
        if len(raw)>256:raise ValueError("Authentication message too large")
        data=json.loads(raw);token=data.get("key") if isinstance(data,dict) else None
        if not isinstance(token,str) or len(token)>128:raise ValueError("Invalid key")
        sess,i=player_token(code,token)
        if not sess.room:raise ValueError("Game not started")
        with sess.mutex:
            sess.control_epoch[i]+=1;epoch=sess.control_epoch[i]
        await ws.send_json({"ready":True})
        ack_event=asyncio.Event()
        async def send_acks():
            while True:
                await ack_event.wait();ack_event.clear()
                await asyncio.wait_for(ws.send_json({"ack":last_seq}),timeout=2)
        ack_task=asyncio.create_task(send_acks())
        window_start=time.monotonic();messages=0
        while True:
            if ack_task.done():ack_task.result();break
            raw=await asyncio.wait_for(ws.receive_text(),timeout=15)
            if len(raw)>512:raise ValueError("Input message too large")
            now=time.monotonic()
            if now-window_start>=1:window_start=now;messages=0
            messages+=1
            if messages>240:raise ValueError("Input message rate too high")
            d=json.loads(raw)
            session,index=player_token(code,token)
            if session.stop_event.is_set() or session.control_epoch[index]!=epoch:break
            if apply_input(session,index,d,token) and d.get("seq") is not None:
                last_seq=d["seq"]
                ack_event.set()
    except (WebSocketDisconnect,HTTPException,ValueError,TypeError,KeyError,RuntimeError,asyncio.TimeoutError):
        pass
    finally:
        if ack_task is not None:
            ack_task.cancel();await asyncio.gather(ack_task,return_exceptions=True)
        # A dead controller must not keep a button held. Never clear newer fallback/reconnected inputs.
        if sess is not None and epoch is not None and last_seq is not None:
            with sess.mutex:
                if not sess.closed and equal(token,sess.keys[i]) and sess.control_epoch[i]==epoch and sess.last_input_seq[i]==last_seq:
                    with sess.room.states[i].get_lock():sess.room.states[i][:]=[0]*len(sess.room.states[i])
        try:await ws.close()
        except (RuntimeError,WebSocketDisconnect):pass

def video_timing_header(timing,version=1):
    """Optional protocol: press sequence, server press-to-capture, capture-to-send (ms)."""
    seq,press_at,captured_at=timing
    return struct.pack(">dHH",float(seq),min(65535,max(0,captured_at-press_at)) if press_at else 0,min(65535,max(0,int(time.monotonic()*1000)-captured_at)))+(struct.pack(">d",float(captured_at)) if version==2 else b"")

@app.websocket("/api/rooms/{code}/stream")
async def stream(ws:WebSocket,code:str):
    # Browser must be the configured app origin, and must prove its private room key.
    if ws.headers.get("origin")!=ORIGIN:
        await ws.close(code=1008);return
    await ws.accept()
    tasks=[];stream_room=None;stream_i=None;epoch=None
    try:
        raw=await asyncio.wait_for(ws.receive_text(),timeout=5)
        if len(raw)>256:raise ValueError("Authentication message too large")
        data=json.loads(raw);token=data.get("key") if isinstance(data,dict) else None
        if not isinstance(token,str) or len(token)>128:raise ValueError("Invalid key")
        sess,i=player_token(code,token)
        if not sess.room:raise ValueError("Game not started")
        stream_room=sess.room;stream_i=i
        requested=data.get("codec")
        want_h264=requested=="h264" and stream_room.video_modes is not None
        profile=data.get("quality")
        if profile not in ("high","balanced","low"):profile="high"
        flow=want_h264 and data.get("flow")==1
        paced=bool(flow and data.get("paced")==1)
        epoch=stream_room.select_stream(i,int(want_h264),profile=profile,paced=paced)
        jpeg_flow=data.get("fresh")==1
        timing_enabled=(2 if data.get("live")==1 else 1) if data.get("timing")==1 else 0
        in_flight=deque();credit=4;rtt_samples=deque(maxlen=120)
        if requested is None:await ws.send_json({"ready":True})
        else:await ws.send_json({"ready":True,"codec":"h264" if want_h264 else "jpeg",**({"flow":1} if flow else {}),**({"paced":1} if paced else {}),**({"jpegFlow":1} if not want_h264 and jpeg_flow else {}),**({"timing":timing_enabled} if timing_enabled else {}),**({"quality":profile} if want_h264 and data.get("live")==1 else {})})
        send_lock=asyncio.Lock()
        async def send_json_safe(msg):
            async with send_lock:await asyncio.wait_for(ws.send_json(msg),timeout=2)
        async def send_bytes_safe(data):
            async with send_lock:await asyncio.wait_for(ws.send_bytes(data),timeout=2)
        async def send_frames():
            nonlocal credit
            last=-1;last_seq=-1;waiting=True;fast=want_h264;last_key_request=0.
            while True:
                with sess.mutex:
                    if sess.closed or not equal(token,sess.keys[i]) or sess.stop_event.is_set():return
                with stream_room.cv:
                    if stream_room.stream_epoch[i]!=epoch:return
                    mode=stream_room.modes[i]
                    if mode==1:packets=[p for p in stream_room.h264_packets[i] if p[0]>last_seq]
                    else:version,img,jpeg_timing=stream_room.versions[i],stream_room.images[i],stream_room.jpeg_timing[i]
                if fast and mode!=1:
                    fast=False;in_flight.clear();rtt_samples.clear();credit=3
                    await send_json_safe({"codec":"jpeg",**({"jpegFlow":1} if jpeg_flow else {}),**({"timing":timing_enabled} if timing_enabled else {})})
                if (flow or jpeg_flow) and in_flight and time.monotonic()-in_flight[0][1]>max(1.8,4*min(rtt_samples) if rtt_samples else 1.8):
                    # TCP cannot withdraw data already queued. End only this video socket so a new one starts live.
                    return
                if mode==1:
                    if flow and (len(in_flight)>=credit or (not paced and in_flight and rtt_samples and time.monotonic()-in_flight[0][1]>min(rtt_samples)+.065)):
                        await asyncio.sleep(.003);continue
                    if packets:
                        if last_seq>=0 and packets[0][0]!=last_seq+1:waiting=True
                        if not paced and (len(packets)>(3 if flow else 5) or (flow and len(packets)>1 and time.monotonic()-packets[0][3]>.075)):waiting=True
                        if waiting:
                            keys=[k for k,p in enumerate(packets) if p[1]]
                            if keys and (paced or not flow or len(packets)-keys[-1]<=3):
                                # Starting a freshly negotiated paced stream, keep
                                # every reference after the FIRST keyframe.
                                packets=packets[keys[0] if paced else keys[-1]:];waiting=False
                            else:
                                if time.monotonic()-last_key_request>.2:stream_room.request_keyframe(i,epoch);last_key_request=time.monotonic()
                                last_seq=packets[-1][0]
                                if paced:stream_room.acknowledge_video(i,last_seq,epoch,credit)
                                packets=[]
                        for seq,key,packet,captured_at,timing in packets:
                            if flow and len(in_flight)>=credit:break
                            if flow and not paced and time.monotonic()-captured_at>.12 and len(packets)>1:
                                waiting=True;last_seq=seq;break
                            if flow:in_flight.append((seq,time.monotonic()))
                            payload=bytes([int(key)])+(seq.to_bytes(4,"big") if flow else b"")+(video_timing_header(timing,timing_enabled) if timing_enabled else b"")+packet
                            await send_bytes_safe(payload)
                            last_seq=seq
                elif img and version!=last:
                    if jpeg_flow:
                        if len(in_flight)>=credit or (in_flight and rtt_samples and time.monotonic()-in_flight[0][1]>min(rtt_samples)+.065):
                            await asyncio.sleep(.004);continue
                        in_flight.append((version,time.monotonic()))
                        await send_bytes_safe(version.to_bytes(4,"big")+(video_timing_header(jpeg_timing,timing_enabled) if timing_enabled else b"")+img)
                    else:await send_bytes_safe((video_timing_header(jpeg_timing,timing_enabled) if timing_enabled else b"")+img)
                    last=version
                await asyncio.sleep(.003 if mode==1 else .007)
        async def receive_inputs():
            nonlocal credit
            last_ping=0.;last_rate=0.;last_request=0.;last_quality=0.;window_start=time.monotonic();messages=0
            while True:
                raw=await ws.receive_text()
                if len(raw)>512:raise ValueError("Input message too large")
                now=time.monotonic()
                if now-window_start>=1:window_start=now;messages=0
                messages+=1
                if messages>240:raise ValueError('Input message rate too high')
                data=json.loads(raw);session,index=player_token(code,token)
                kind=data.get('type') if isinstance(data,dict) else None
                if kind=='video_ack' and (flow or jpeg_flow):
                    ack=data.get('seq')
                    if type(ack) is int and in_flight and in_flight[0][0]<=ack<=in_flight[-1][0]:
                        sample=None
                        while in_flight and in_flight[0][0]<=ack:
                            _,sent_at=in_flight.popleft();sample=now-sent_at
                        if sample is not None:
                            rtt_samples.append(sample)
                            # Don't enlarge the window because of congestion-induced latency.
                            rate=60 if stream_room.modes[i]==1 and stream_room.video_modes[i].value==1 else 30
                            base=min(rtt_samples)
                            if paced and stream_room.modes[i]==1:
                                # Fill the actual network RTT plus only two frames.
                                # Bounded credit controls encoding; jitter never destroys
                                # the H.264 prediction chain or fills an unbounded queue.
                                target=max(4,min(12 if rate==60 else 8,math.ceil(base*rate)+2))
                                credit=target if sample<=base+.080 else max(3,min(target,credit-1))
                                stream_room.acknowledge_video(i,ack,epoch,credit)
                            else:
                                target=max(3,min(10 if rate==60 else 6,math.ceil(base*rate)+1))
                                credit=max(2,min(target,credit-1)) if sample>base+.065 else target
                elif kind=='ping':
                    ident=data.get('id')
                    if type(ident) is int and 0<=ident<=2**53 and now-last_ping>=.2:
                        last_ping=now;await send_json_safe({'pong':ident})
                elif kind=='keyframe':
                    if now-last_request>=.2:last_request=now;stream_room.request_keyframe(i,epoch)
                elif kind=='quality':
                    q=data.get('quality')
                    if q in ('high','balanced','low') and now-last_quality>=1.0:
                        last_quality=now;selected=stream_room.capture_profile(i,q,epoch)
                        if selected:await send_json_safe({'quality':selected})
                elif kind=='rate':
                    fps=data.get('fps')
                    if type(fps) is int and fps in (30,60) and now-last_rate>=.5:
                        last_rate=now;rate=stream_room.capture_rate(i,fps,epoch)
                        if rate:await send_json_safe({'rate':rate})
                else:apply_input(session,index,data,token)
        tasks=[asyncio.create_task(send_frames()),asyncio.create_task(receive_inputs())]
        done,_=await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
        for task in done:task.result()
    except (WebSocketDisconnect,HTTPException,ValueError,TypeError,KeyError,RuntimeError,asyncio.TimeoutError):
        pass
    finally:
        for task in tasks:task.cancel()
        if tasks:await asyncio.gather(*tasks,return_exceptions=True)
        if stream_room is not None and epoch is not None:stream_room.select_stream(stream_i,-1,expected=epoch)
        try:await ws.close()
        except (RuntimeError,WebSocketDisconnect):pass

def encode_audio(rate,start,pcm,compressed):
    if not compressed:return struct.pack(">II",rate,start&0xffffffff)+pcm
    # Stateless IMA ADPCM packets (4 bits/channel/sample), so dropped packets don't
    # corrupt later audio. Python 3.12 provides the fast C audioop implementation.
    import audioop
    count=len(pcm)//4
    left=audioop.tomono(pcm,2,1,0);right=audioop.tomono(pcm,2,0,1)
    initial_l=struct.unpack_from("<h",left)[0];initial_r=struct.unpack_from("<h",right)[0]
    index=32
    if count%2:left+=left[-2:];right+=right[-2:]
    l,_=audioop.lin2adpcm(left,2,(initial_l,index));r,_=audioop.lin2adpcm(right,2,(initial_r,index))
    return struct.pack(">IIHhBhB",rate,start&0xffffffff,count,initial_l,index,initial_r,index)+l+r

@app.websocket("/api/rooms/{code}/audio")
async def audio(ws:WebSocket,code:str):
    if ws.headers.get("origin")!=ORIGIN:
        await ws.close(code=1008);return
    await ws.accept()
    sess=None;i=None;epoch=None;ring=None;token=None;watch=None
    try:
        raw=await asyncio.wait_for(ws.receive_text(),timeout=5)
        if len(raw)>256:raise ValueError("Authentication message too large")
        data=json.loads(raw);token=data.get("key") if isinstance(data,dict) else None
        if not isinstance(token,str) or len(token)>128:raise ValueError("Invalid key")
        sess,i=player_token(code,token)
        with sess.mutex:
            if not sess.room or not sess.audio_rings:raise ValueError("Game not started")
            sess.audio_epoch[i]+=1;epoch=sess.audio_epoch[i]
            ring=sess.audio_rings[i];ring.active.value=1
            # No stale samples from an earlier player or previous mute session.
            with ring.lock:cursor=ring.meta[0]
        compressed=data.get("codec")=="adpcm"
        if compressed:
            try:import audioop
            except ImportError:compressed=False
        await ws.send_json({"ready":True,"format":"ima-adpcm-stereo" if compressed else "s16le-stereo"})
        # Receive disconnects even while the game is silent; no client messages required.
        async def disconnected():
            await ws.receive() # Any client message after authentication ends this one-way stream.
        watch=asyncio.create_task(disconnected())
        while not watch.done():
            with sess.mutex:
                if sess.closed or sess.audio_epoch[i]!=epoch or not equal(token,sess.keys[i]) or sess.stop_event.is_set():break
            result=ring.read_latest(cursor)
            if result:
                start,cursor,rate,pcm=result
                await asyncio.wait_for(ws.send_bytes(encode_audio(rate,start,pcm,compressed)),timeout=.35)
            await asyncio.sleep(.008)
    except (WebSocketDisconnect,HTTPException,ValueError,TypeError,KeyError,RuntimeError,asyncio.TimeoutError):pass
    finally:
        if watch is not None:
            watch.cancel();await asyncio.gather(watch,return_exceptions=True)
        if sess is not None and ring is not None:
            with sess.mutex:
                if sess.audio_epoch[i]==epoch:ring.active.value=0
        try:await ws.close()
        except (RuntimeError,WebSocketDisconnect):pass

@app.delete("/api/rooms/{code}")
def leave(code:str,req:Request):
    s,i=player(req,code)
    if i==0:retire(s)
    else:
        with s.mutex:
            if equal(auth_header(req),s.keys[i]):s.release_guest(i)
    return Response(status_code=204)
