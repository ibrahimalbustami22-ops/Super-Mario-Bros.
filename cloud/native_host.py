#!/usr/bin/env python3
"""DS Library local multiplayer host. Independent libretro cores, loopback packet link.
No ROMs or emulator binaries are bundled. Experimental native frontend; not certified for any game.
"""
import argparse, ctypes as C, struct, hashlib, io, json, mmap, multiprocessing as mp, os, platform, queue, secrets, shutil, socket, sys, time, urllib.request, zipfile, threading, signal
from pathlib import Path
from collections import deque
from fractions import Fraction
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlsplit, parse_qs

ROOT=Path(__file__).resolve().parent
BASE='https://buildbot.libretro.com/nightly/'
MAX_FRAME=1024*1024
DS_SYSTEM_FILES={"bios7.bin":(16384,), "bios9.bin":(4096,), "firmware.bin":(262144,524288)}

class LatestFrameMailbox:
    """One shared-memory frame slot; overwrite stale work rather than pickle raw video."""
    def __init__(self,ctx,capacity=MAX_FRAME):
        self.capacity=capacity;self.buffer=ctx.RawArray(C.c_ubyte,capacity)
        self.meta=ctx.RawArray('q',8);self.lock=ctx.Lock();self.ready=ctx.Event()
    def write_ptr(self,ptr,n,w,h,pitch,pixel,timing=None):
        if not 0<n<=self.capacity or not self.lock.acquire(False):raise queue.Full
        try:
            C.memmove(C.addressof(self.buffer),ptr,n)
            self.meta[:]=[n,w,h,pitch,pixel]+list(timing or (0,0,int(time.monotonic()*1000)));self.ready.set()
        finally:self.lock.release()
    def put_nowait(self,frame):
        raw,w,h,pitch,pixel=frame;self.write_ptr(raw,len(raw),w,h,pitch,pixel)
    def put(self,frame,timeout=None):
        deadline=time.monotonic()+(timeout if timeout is not None else 1)
        while True:
            try:self.put_nowait(frame);return
            except queue.Full:
                if time.monotonic()>=deadline:raise
                time.sleep(.001)
    def get(self,timeout=None):
        return self.get_timed(timeout)[0]
    def get_timed(self,timeout=None):
        if not self.ready.wait(timeout):raise queue.Empty
        if not self.lock.acquire(timeout=.05):raise queue.Empty
        try:
            if not self.ready.is_set():raise queue.Empty
            n,w,h,pitch,pixel,press_seq,press_at,captured_at=self.meta[:]
            raw=C.string_at(C.addressof(self.buffer),n);self.ready.clear()
            return (raw,w,h,pitch,pixel),(press_seq,press_at,captured_at)
        finally:self.lock.release()
    def close(self):pass
    def cancel_join_thread(self):pass

class AudioRing:
    """Bounded shared stereo signed-16 PCM ring. Readers never block emulator work."""
    def __init__(self,ctx,capacity=8192):
        self.capacity=capacity
        self.buffer=ctx.RawArray(C.c_ubyte,capacity*4)
        self.meta=ctx.RawArray('q',2) # cumulative stereo frames, core sample rate
        self.lock=ctx.Lock()
        self.active=ctx.RawValue('i',0)
    def write(self,data,rate):
        frames=len(data)//4
        if not frames or not 8000<=rate<=96000 or not self.lock.acquire(False):return
        try:
            end=self.meta[0]+frames
            count=min(frames,self.capacity)
            data=data[-count*4:]
            start=(end-count)%self.capacity
            first=min(count,self.capacity-start)
            base=C.addressof(self.buffer)
            C.memmove(base+start*4,data,first*4)
            if first<count:C.memmove(base,data[first*4:],(count-first)*4)
            self.meta[:]=[end,rate]
        finally:self.lock.release()
    def read_latest(self,cursor):
        # Retain at most ~45ms; after network congestion resume near the live edge.
        if not self.lock.acquire(False):return None
        try:
            end,rate=self.meta[:]
            if not rate or end<=cursor:return None
            start=max(cursor,end-min(self.capacity,max(1,rate*45//1000)))
            count=end-start
            offset=start%self.capacity;first=min(count,self.capacity-offset)
            base=C.addressof(self.buffer)
            payload=C.string_at(base+offset*4,first*4)
            if first<count:payload+=C.string_at(base,(count-first)*4)
            return start,end,rate,payload
        finally:self.lock.release()

# libretro public ABI (libretro-common/include/libretro.h)
ENV=C.CFUNCTYPE(C.c_bool,C.c_uint,C.c_void_p)
VIDEO=C.CFUNCTYPE(None,C.c_void_p,C.c_uint,C.c_uint,C.c_size_t)
AUDIO=C.CFUNCTYPE(None,C.c_int16,C.c_int16)
BATCH=C.CFUNCTYPE(C.c_size_t,C.c_void_p,C.c_size_t)
POLL=C.CFUNCTYPE(None)
INPUT=C.CFUNCTYPE(C.c_int16,C.c_uint,C.c_uint,C.c_uint,C.c_uint)
SEND=C.CFUNCTYPE(None,C.c_int,C.c_void_p,C.c_size_t,C.c_uint16)
START=C.CFUNCTYPE(None,C.c_uint16,SEND,POLL)
RECV=C.CFUNCTYPE(None,C.c_void_p,C.c_size_t,C.c_uint16)
CONNECTED=C.CFUNCTYPE(C.c_bool,C.c_uint16)
DISCONNECTED=C.CFUNCTYPE(None,C.c_uint16)
class Net(C.Structure):
    _fields_=[('start',START),('receive',RECV),('stop',POLL),('poll',POLL),('connected',CONNECTED),('disconnected',DISCONNECTED),('protocol_version',C.c_char_p)]
class Variable(C.Structure):
    _fields_=[('key',C.c_char_p),('value',C.c_char_p)]
class Value(C.Structure):
    _fields_=[('value',C.c_char_p),('label',C.c_char_p)]
class Option(C.Structure):
    _fields_=[('key',C.c_char_p),('desc',C.c_char_p),('desc_categorized',C.c_char_p),('info',C.c_char_p),('info_categorized',C.c_char_p),('category_key',C.c_char_p),('values',Value*128),('default_value',C.c_char_p)]
class Options(C.Structure):
    _fields_=[('categories',C.c_void_p),('definitions',C.POINTER(Option))]
class OptionsIntl(C.Structure):
    _fields_=[('us',C.POINTER(Options)),('local',C.POINTER(Options))]
class Game(C.Structure):
    _fields_=[('path',C.c_char_p),('data',C.c_void_p),('size',C.c_size_t),('meta',C.c_char_p)]
class System(C.Structure):
    _fields_=[('library_name',C.c_char_p),('library_version',C.c_char_p),('valid_extensions',C.c_char_p),('need_fullpath',C.c_bool),('block_extract',C.c_bool)]
class Geometry(C.Structure):
    _fields_=[('base_width',C.c_uint),('base_height',C.c_uint),('max_width',C.c_uint),('max_height',C.c_uint),('aspect_ratio',C.c_float)]
class Timing(C.Structure):
    _fields_=[('fps',C.c_double),('sample_rate',C.c_double)]
class AV(C.Structure):
    _fields_=[('geometry',Geometry),('timing',Timing)]
class FrameTime(C.Structure):
    _fields_=[('callback',C.CFUNCTYPE(None,C.c_int64)),('reference',C.c_int64)]
class Log(C.Structure):
    _fields_=[('log',C.c_void_p)]

def set_value(ptr,ctype,value):
    C.cast(ptr,C.POINTER(ctype))[0]=value

def download_core():
    system=platform.system(); machine=platform.machine().lower()
    arch='arm64' if machine in ('arm64','aarch64') else 'x86_64' if machine in ('amd64','x86_64') else None
    if not arch: raise RuntimeError('Unsupported computer architecture: '+machine)
    if system=='Darwin': sub=f'apple/osx/{arch}/latest'; ext='dylib'
    elif system=='Windows' and arch=='x86_64': sub='windows/x86_64/latest'; ext='dll'
    elif system=='Linux': sub=f'linux/{"aarch64" if arch=="arm64" else arch}/latest'; ext='so'
    else: raise RuntimeError('No automatic core download for this OS. Use --core with a compatible native melonDS DS core.')
    name='melondsds_libretro.'+ext; out=ROOT/'core'/name
    if out.exists(): return out
    url=f'{BASE}{sub}/{name}.zip'
    print('Downloading native melonDS DS from the official Libretro buildbot:',url,flush=True)
    out.parent.mkdir(exist_ok=True)
    with urllib.request.urlopen(url,timeout=60) as r: data=r.read(32*1024*1024+1)
    if len(data)>32*1024*1024: raise RuntimeError('Unexpected core download size')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        entries=[i for i in z.infolist() if Path(i.filename).name==name and not i.is_dir()]
        if len(entries)!=1 or entries[0].file_size>128*1024*1024: raise RuntimeError('Unexpected core archive')
        content=z.read(entries[0]); temp=out.with_suffix('.tmp');temp.write_bytes(content);temp.replace(out)
    print('Core saved:',out,'SHA256:',hashlib.sha256(content).hexdigest(),flush=True)
    return out

class Core:
    def __init__(self,core,rom,pid,net_port,peer_port,state,frame_q,report_q,session_dir,video_mode=None,download_play=False,wfc=False,audio_ring=None):
        self.audio_ring=audio_ring;self.audio_buffer=bytearray();self.audio_rate=32768
        self.video_mode=video_mode;self.cached_input=(0,0,0,0);self.wfc=wfc
        if download_play and wfc:raise ValueError("Download Play and WFC cannot be combined")
        self.pid=pid; self.state=state; self.frame_q=frame_q; self.report_q=report_q; self.net=None;self.frame_time=None; self.pixel=0;self.last_frame=0.;self.frame_count=0;self.tx=0;self.rx=0;self.drop=0;self.active=False;self.fatal='';self.last_report=0.;self.options={};self.refs=[];self.running=True;self.loaded=False;self.ready=False
        self.dir=Path(session_dir)/f'player-{pid+1}';self.dir.mkdir(parents=True,exist_ok=True);self.system_dir=Path(session_dir)/'system';self.system_dir.mkdir(exist_ok=True)
        self.firmware_guest=download_play and pid!=0
        if download_play:
            source=self.system_dir;self.system_dir=self.dir/'system';self.system_dir.mkdir(exist_ok=True)
            for name in DS_SYSTEM_FILES:shutil.copyfile(source/name,self.system_dir/name)
        if wfc:
            self.system_dir=self.dir/'system';self.system_dir.mkdir(exist_ok=True)
        # WFC identity and firmware settings must be isolated per room/seat.
        username=(f'DS{hashlib.sha256(str(session_dir).encode()).hexdigest()[:6]}{pid+1}' if wfc else f'DS-Library-P{pid+1}').encode()
        self.strings={9:os.fsencode(self.system_dir),30:os.fsencode(self.dir),31:os.fsencode(self.dir),38:username}
        self.overrides={b'melonds_jit_enable':b'enabled',b'melonds_mac_address_mode':b'from-username',b'melonds_render_mode':b'software',b'melonds_network_mode':b'disabled',b'melonds_screen_layout1':b'top-bottom',b'melonds_number_of_screen_layouts':b'1',b'melonds_screen_gap':b'0',b'melonds_touch_mode':b'touch',b'melonds_show_cursor':b'disabled'}
        if download_play:
            self.overrides.update({b'melonds_sysfile_mode':b'native',b'melonds_console_mode':b'ds',b'melonds_boot_mode':b'native' if self.firmware_guest else b'direct',b'melonds_firmware_nds_path':b'firmware.bin'})
        if wfc:
            self.overrides.update({b'melonds_sysfile_mode':b'builtin',b'melonds_console_mode':b'ds',b'melonds_boot_mode':b'direct',b'melonds_network_mode':b'indirect',b'melonds_firmware_wfc_dns':b'178.62.43.212'})
        self.sock=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);self.sock.setsockopt(socket.SOL_SOCKET,socket.SO_RCVBUF,512*1024);self.sock.bind(('127.0.0.1',net_port));self.sock.setblocking(False)
        # Cloud workers receive all room ports; legacy two-console LAN host can still pass one peer port.
        self.peers={i:('127.0.0.1',port) for i,port in enumerate(peer_port) if i!=pid} if isinstance(peer_port,(tuple,list)) else {1-pid:('127.0.0.1',peer_port)}
        self.peer_ids={address:i for i,address in self.peers.items()}
        self.lib=C.CDLL(str(core));self.configure_abi();self.attach_callbacks()
        self.rom=None if self.firmware_guest else Path(rom);self.rom_path=os.fsencode(self.rom) if self.rom else None;self.lib.retro_init();self.inited=True
        sysinfo=System();self.lib.retro_get_system_info(C.byref(sysinfo));self.info=sysinfo
        if not wfc and (not self.net or not self.net.start or not self.net.receive): raise RuntimeError('This native core does not expose libretro netpacket support. Use a newer melonDS DS build.')
        self.game_data=None;self.rom_mapping=None
        self.game=None
        if not self.firmware_guest:
            if not sysinfo.need_fullpath:
                # Shared cartridge pages are mapped rather than copied.
                with self.rom.open('rb') as f:self.rom_mapping=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_COPY)
                self.game_data=C.c_char.from_buffer(self.rom_mapping);data=C.addressof(self.game_data);size=len(self.rom_mapping)
            else: data=None;size=0
            self.game=Game(self.rom_path,data,size,None)
        self.lib.retro_set_controller_port_device(0,1)
        if not self.lib.retro_load_game(C.byref(self.game) if self.game is not None else None):
            raise RuntimeError('Could not boot the DS menu. Use valid bootable DS BIOS and firmware dumps.' if self.firmware_guest else 'Native core could not load this game. Check core version and ROM.')
        self.loaded=True
        # melonDS DS registers core options during retro_load_game, not necessarily retro_init.
        # Check the actual registered choices before running a frame; keep the WFC egress guard.
        if wfc and (self.options.get(b'melonds_network_mode')!=b'indirect' or self.options.get(b'melonds_firmware_wfc_dns')!=b'178.62.43.212'):
            mode=self.options.get(b'melonds_network_mode');dns=self.options.get(b'melonds_firmware_wfc_dns')
            raise RuntimeError(f'The loaded melonDS DS core is missing required WFC settings (network={mode!r}, DNS={dns!r}).')
        av=AV();self.lib.retro_get_system_av_info(C.byref(av));self.fps=av.timing.fps if 20<=av.timing.fps<=120 else 59.8261
        self.audio_rate=round(av.timing.sample_rate) if 8000<=av.timing.sample_rate<=96000 else 32768
        self.savefile=self.dir/'battery.srm';self.load_battery()
        self.report('ready',core=(sysinfo.library_name or b'').decode(errors='replace'),version=(sysinfo.library_version or b'').decode(errors='replace'),fps=self.fps,jit=self.options.get(b'melonds_jit_enable')==b'enabled')
    def configure_abi(self):
        l=self.lib
        signatures={'retro_set_environment':(None,[ENV]),'retro_set_video_refresh':(None,[VIDEO]),'retro_set_audio_sample':(None,[AUDIO]),'retro_set_audio_sample_batch':(None,[BATCH]),'retro_set_input_poll':(None,[POLL]),'retro_set_input_state':(None,[INPUT]),'retro_init':(None,[]),'retro_deinit':(None,[]),'retro_run':(None,[]),'retro_load_game':(C.c_bool,[C.POINTER(Game)]),'retro_unload_game':(None,[]),'retro_get_system_info':(None,[C.POINTER(System)]),'retro_get_system_av_info':(None,[C.POINTER(AV)]),'retro_set_controller_port_device':(None,[C.c_uint,C.c_uint]),'retro_get_memory_data':(C.c_void_p,[C.c_uint]),'retro_get_memory_size':(C.c_size_t,[C.c_uint])}
        for key,(ret,args) in signatures.items(): f=getattr(l,key);f.restype=ret;f.argtypes=args
    def attach_callbacks(self):
        self.env_cb=ENV(self.environment);self.video_cb=VIDEO(self.video);self.audio_cb=AUDIO(self.audio_sample);self.batch_cb=BATCH(self.audio_batch);self.poll_cb=POLL(lambda:None);self.input_cb=INPUT(self.input);self.send_cb=SEND(self.send);self.receive_cb=POLL(self.receive)
        l=self.lib;l.retro_set_environment(self.env_cb);l.retro_set_video_refresh(self.video_cb);l.retro_set_audio_sample(self.audio_cb);l.retro_set_audio_sample_batch(self.batch_cb);l.retro_set_input_poll(self.poll_cb);l.retro_set_input_state(self.input_cb)
    def register(self,opts):
        if not opts: return
        for i in range(4096):
            o=opts[i]
            if not o.key:break
            allowed=[v.value for v in o.values if v.value]; val=self.overrides.get(o.key,o.default_value or (allowed[0] if allowed else b''))
            self.options[o.key]=val if val in allowed or not allowed else (o.default_value or allowed[0])
    def environment(self,cmd,ptr):
        try:
            # Strip experimental bit; the supported commands below have unique numbers.
            cmd=cmd & 0xFFFF
            if cmd in self.strings and ptr: set_value(ptr,C.c_char_p,self.strings[cmd]);return True
            if cmd==78 and ptr:self.net=Net.from_buffer_copy(C.string_at(ptr,C.sizeof(Net)));return True
            if cmd==52 and ptr:set_value(ptr,C.c_uint,2);return True
            if cmd==67 and ptr:self.register(C.cast(ptr,C.POINTER(Options)).contents.definitions);return True
            if cmd==68 and ptr:
                o=C.cast(ptr,C.POINTER(OptionsIntl)).contents
                if o.us:self.register(o.us.contents.definitions)
                return True
            if cmd==16 and ptr:
                arr=C.cast(ptr,C.POINTER(Variable))
                for i in range(4096):
                    v=arr[i]
                    if not v.key:break
                    opts=(v.value or b'').partition(b';')[2].strip().split(b'|');chosen=self.overrides.get(v.key,opts[0]);self.options[v.key]=chosen if chosen in opts else opts[0]
                return True
            if cmd==15 and ptr:
                var=C.cast(ptr,C.POINTER(Variable)).contents;val=self.options.get(var.key,self.overrides.get(var.key));var.value=val;return val is not None
            if cmd==17 and ptr:set_value(ptr,C.c_bool,False);return True
            if cmd==10 and ptr:
                fmt=C.cast(ptr,C.POINTER(C.c_int)).contents.value
                if fmt not in (0,1,2):return False
                self.pixel=fmt;return True
            if cmd in (3,):set_value(ptr,C.c_bool,True);return True
            if cmd==51:return True # input bitmask
            if cmd==39 and ptr:set_value(ptr,C.c_uint,0);return True
            if cmd==47 and ptr:set_value(ptr,C.c_int,3);return True
            if cmd==49 and ptr:set_value(ptr,C.c_bool,False);return True
            if cmd==50 and ptr:set_value(ptr,C.c_float,59.8261);return True
            if cmd==59 and ptr:set_value(ptr,C.c_uint,0);return True
            if cmd==61 and ptr:set_value(ptr,C.c_uint,1);return True
            if cmd==21 and ptr:self.frame_time=FrameTime.from_buffer_copy(C.string_at(ptr,C.sizeof(FrameTime)));return True
            if cmd==7:self.running=False;return True
            if cmd in (6,60,11,18,32,35,36,37,42,55,69):return True
            # No hardware rendering, raw internet, microphone, camera, sensors, or unsupported interfaces.
            return False
        except Exception as e:
            self.fatal='Environment callback: '+str(e);return False
    def refresh_input(self):
        # Read once per emulated frame, not once per button queried by the core.
        with self.state.get_lock():
            mask,x,y,t,stamp=self.state[:5]
            self.input_timing=tuple(self.state[9:11]) if len(self.state)>=11 else (0,0)
            # Latch fast taps until the next emulated frame, then consume exactly once.
            if len(self.state)>=9:
                pressed,tapped,tx,ty=self.state[5:9]
                self.state[5:9]=[0,0,0,0]
                mask|=pressed
                if tapped and not t:x,y,t=tx,ty,1
        if time.monotonic()*1000-stamp>300:mask=0;t=0
        self.cached_input=(mask,x,y,t)
    def input(self,port,device,index,id):
        if port!=0:return 0
        mask,x,y,t=self.cached_input
        dev=device&255
        if dev==1:
            if id==256:return C.c_int16(mask&0xFFFF).value
            if id<16:return (mask>>id)&1
        if dev==6 and index==0:
            if id==0:return x
            if id==1:return y
            if id==2:return int(bool(t))
            if id==3:return 1 if t else 0
        return 0
    def audio_sample(self,left,right):
        if self.audio_ring is not None and self.audio_ring.active.value and len(self.audio_buffer)<32768:
            self.audio_buffer.extend(struct.pack('<hh',left,right))
    def audio_batch(self,data,frames):
        if self.audio_ring is not None and self.audio_ring.active.value and data and 0<frames<=8192 and len(self.audio_buffer)+frames*4<=32768:
            self.audio_buffer.extend(C.string_at(data,frames*4))
        return frames
    def flush_audio(self):
        if self.audio_buffer:
            if self.audio_ring is not None and self.audio_ring.active.value:self.audio_ring.write(bytes(self.audio_buffer),self.audio_rate)
            self.audio_buffer.clear()
    def video(self,data,w,h,pitch):
        if not data or not w or not h or w>1024 or h>1024:return
        now=time.monotonic()
        # H.264 mode captures every DS frame (up to ~60 FPS); legacy JPEG remains ~30 FPS.
        mode=self.video_mode.value if self.video_mode is not None else 0
        if mode<0:return # No viewer: skip raw frame copy and encoding.
        # Each retro_run supplies one frame. At 30 FPS use every second
        # frame, avoiding uneven 2/3-frame gaps caused by a wall-clock cutoff.
        if getattr(self,'capture_mode',None)!=mode or not self.last_frame:
            self.capture_mode=mode;self.capture_phase=0
        if mode!=1:
            self.capture_phase=getattr(self,'capture_phase',0)^1
            if self.capture_phase==0:return
        self.last_frame=now
        try:
            n=pitch*h
            if n>8*1024*1024:return
            if hasattr(self.frame_q,'write_ptr'):self.frame_q.write_ptr(data,n,w,h,pitch,self.pixel,(*getattr(self,'input_timing',(0,0)),int(now*1000)))
            else:
                raw=C.string_at(data,n);self.frame_q.put_nowait((raw,w,h,pitch,self.pixel))
        except queue.Full:pass
        except Exception as e:self.fatal='Video callback: '+str(e)
    def send(self,flags,data,size,dest):
        # libretro flush hints use NULL/0; no queued transport here.
        if not self.active or not data or not size:return
        if size>65507 or (dest!=0xFFFF and dest not in self.peers):self.drop+=1;return
        # Preserve actual sender IDs and support directed/broadcast libretro packets for every seat.
        raw=C.string_at(data,size);targets=self.peers.values() if dest==0xFFFF else (self.peers[dest],)
        for target in targets:
            try:self.sock.sendto(raw,target);self.tx+=1
            except (OSError,BlockingIOError):self.drop+=1
    def receive(self):
        if not self.active:return
        for _ in range(128 if len(self.peers)==1 else 256):
            try:data,addr=self.sock.recvfrom(65507)
            except BlockingIOError:break
            except OSError:self.drop+=1;break
            sender=self.peer_ids.get(addr)
            if sender is None or not data:continue
            buf=C.create_string_buffer(data);self.net.receive(buf,len(data),sender);self.rx+=1
    def start_network(self):
        self.active=True;self.net.start(self.pid,self.send_cb,self.receive_cb)
        if self.pid==0 and self.net.connected:
            for peer in sorted(self.peers):
                if not self.net.connected(peer):raise RuntimeError('Core refused player '+str(peer+1))
    def report(self,event,**kwargs):
        try:self.report_q.put_nowait(dict(player=self.pid+1,event=event,**kwargs))
        except queue.Full:pass
    def load_battery(self):
        try:
            if self.savefile.exists():
                raw=self.savefile.read_bytes();p=self.lib.retro_get_memory_data(0);n=self.lib.retro_get_memory_size(0)
                if p and n and len(raw)==n:C.memmove(p,raw,n)
        except OSError:pass
    def save_battery(self):
        try:
            p=self.lib.retro_get_memory_data(0);n=self.lib.retro_get_memory_size(0)
            if p and 0<n<=32*1024*1024:
                raw=C.string_at(p,n)
                if raw==getattr(self,'last_battery',None):return
                tmp=self.savefile.with_suffix('.tmp');tmp.write_bytes(raw);tmp.replace(self.savefile);self.last_battery=raw
        except Exception:pass
    def run(self,barrier,stop):
        barrier.wait(timeout=60)
        if not self.wfc:self.start_network()
        barrier.wait(timeout=20)
        self.report('linked');deadline=time.perf_counter();start=deadline;last_save=start;last_report=start;frames=0;work=[]
        while not stop.is_set() and self.running:
            work_start=time.perf_counter()
            if not self.wfc:
                self.receive()
                if self.net.poll:self.net.poll()
            if self.frame_time and self.frame_time.callback:self.frame_time.callback(round(1_000_000/self.fps))
            self.refresh_input();self.lib.retro_run();self.flush_audio();frames+=1
            if self.fatal:raise RuntimeError(self.fatal)
            now=time.perf_counter();work.append((now-work_start)*1000)
            if now-last_report>=1.0:
                durations=sorted(work);p95=durations[int((len(durations)-1)*.95)]
                self.report('stats',fps=round(frames/(now-last_report),1),sent=self.tx,received=self.rx,dropped=self.drop,coreP95=round(p95,1),coreAvg=round(sum(work)/len(work),1));frames=0;work.clear();last_report=now
            if now-last_save>=5:self.save_battery();last_save=now
            deadline+=1/self.fps
            if deadline>now:time.sleep(deadline-now)
            elif now-deadline>1/self.fps:deadline=now
    def close(self):
        if self.active:
            try:
                if self.pid==0 and self.net.disconnected:
                    for peer in sorted(self.peers):self.net.disconnected(peer)
                if self.net.stop:self.net.stop()
            except Exception:pass
            self.active=False
        if self.loaded:self.save_battery();self.lib.retro_unload_game();self.loaded=False
        if getattr(self,'inited',False):self.lib.retro_deinit();self.inited=False
        self.sock.close()
        if self.rom_mapping is not None:
            self.game_data=None;self.rom_mapping.close();self.rom_mapping=None

def worker(core,rom,pid,port,other,state,frames,reports,folder,barrier,stop,video_mode=None,download_play=False,wfc=False,audio_ring=None):
    obj=None
    try:
        if wfc:
            # Never enable external networking without the dedicated preload guard.
            if C.CDLL(None).ds_wfc_guard_active()!=1:raise RuntimeError("WFC egress guard inactive")
            os.environ.pop("WFC_ACCESS_CODE",None)
        obj=Core(core,rom,pid,port,other,state,frames,reports,folder,video_mode,download_play,wfc,audio_ring);obj.run(barrier,stop)
    except BaseException as e:
        try:reports.put(dict(player=pid+1,event='error',message=str(e)),timeout=1)
        except Exception:pass
        stop.set()
        try:barrier.abort()
        except Exception:pass
    finally:
        if obj:
            try:obj.close()
            except Exception:pass


def frame_image(frame):
    from PIL import Image
    raw,w,h,pitch,pixel=frame
    if pixel==1:return Image.frombytes('RGB',(w,h),raw,'raw','BGRX',pitch,1)
    if pixel==2:return Image.frombytes('RGB',(w,h),raw,'raw','BGR;16',pitch,1)
    return Image.frombytes('RGB',(w,h),raw,'raw','BGR;15',pitch,1)

def encode_image(frame):
    b=io.BytesIO();frame_image(frame).save(b,'JPEG',quality=88,subsampling=1);return b.getvalue()

# kbps for 1–3 consoles / 4 consoles, plus CRF (lower = sharper).
# Bound per-player traffic while avoiding the severe macroblocking of v5.
VIDEO_PROFILES={
    'high': (4800, 3800, '16', '17'),
    'balanced': (3200, 2600, '18', '19'),
    'low': (1800, 1500, '21', '22'),
}

class H264Encoder:
    """One low-latency, independent Annex B bitstream per DS screen pair."""
    def __init__(self,players=2,profile='high'):
        import av
        self.av=av;self.index=0
        self.codec=av.CodecContext.create('libx264','w')
        c=self.codec;c.width=256;c.height=384;c.pix_fmt='yuv420p';c.time_base=Fraction(1,60)
        c.framerate=Fraction(60,1);c.gop_size=30;c.max_b_frames=0;c.thread_count=1
        a,b,c1,c2=VIDEO_PROFILES.get(profile,VIDEO_PROFILES['high']);maxrate=b if players>=4 else a;crf=c2 if players>=4 else c1
        # More efficient motion prediction and a less restrictive VBV burst budget preserve detail.
        # Zero lookahead, no B-frames and one encoder thread keep output immediate.
        c.options={'preset':'superfast','tune':'zerolatency','profile':'baseline','level':'3.1','forced-idr':'1','crf':crf,'x264-params':f'repeat-headers=1:annexb=1:scenecut=0:open-gop=0:vbv-maxrate={maxrate}:vbv-bufsize={maxrate//5}:rc-lookahead=0:sync-lookahead=0'}
        c.open()
    def encode(self,frame,force_keyframe=False):
        raw,w,h,pitch,pixel=frame
        # Direct raw frame -> FFmpeg conversion, avoiding Pillow's intermediate RGB copy.
        if (w,h)==(256,384) and pixel in (0,1,2):
            fmt={0:'rgb555le',1:'bgr0',2:'rgb565le'}[pixel]
            f=self.av.VideoFrame(w,h,format=fmt);plane=f.planes[0];row=w*(4 if pixel==1 else 2)
            if pitch==plane.line_size and len(raw)==plane.buffer_size:plane.update(raw)
            elif pitch>=row and len(raw)>=pitch*h:
                padded=bytearray(plane.buffer_size)
                for y in range(h):padded[y*plane.line_size:y*plane.line_size+row]=raw[y*pitch:y*pitch+row]
                plane.update(padded)
            else:raise ValueError('Incomplete raw video frame')
        else:
            from PIL import Image
            im=frame_image(frame).resize((256,384),Image.Resampling.NEAREST);f=self.av.VideoFrame.from_image(im)
        f.pts=self.index;f.time_base=Fraction(1,60);self.index+=1
        if force_keyframe:f.pict_type=self.av.video.frame.PictureType.I
        return [(bool(p.is_keyframe),bytes(p)) for p in self.codec.encode(f)]

class Room:
    def __init__(self,states,frames,reports,stop,video_modes=None,idle_video=False):
        self.states=states;self.frames=frames;self.reports=reports;self.stop=stop;self.keys=[secrets.token_urlsafe(24) for _ in states];self.count=len(states);self.images=[None]*self.count;self.stats=[{} for _ in states];self.versions=[0]*self.count;self.cv=threading.Condition()
        self.video_modes=video_modes;self.idle_video=idle_video;self.modes=[-1 if idle_video else 0]*self.count;self.stream_epoch=[0]*self.count
        if self.video_modes is not None:
            for value,mode in zip(self.video_modes,self.modes):value.value=mode
        self.profiles=['high']*self.count;self.jpeg_timing=[(0,0,0) for _ in states];self.h264_packets=[deque(maxlen=16) for _ in states];self.h264_seq=[0]*self.count;self.force_key=[False]*self.count
        # For negotiated paced streams the encoder consumes credit, not the network.
        # Raw frames are overwritten in the mailbox while all encoded references are retained.
        self.paced=[False]*self.count;self.video_acked=[0]*self.count;self.video_credit=[4]*self.count
        for i in range(self.count):threading.Thread(target=self.encode_loop,args=(i,),daemon=True).start()
        threading.Thread(target=self.report_loop,daemon=True).start()
    def select_stream(self,i,mode,expected=None,profile='high',paced=False):
        # The epoch ensures an older socket cannot reset a newer connection.
        with self.cv:
            if expected is not None and self.stream_epoch[i]!=expected:return None
            self.stream_epoch[i]+=1;mode=-1 if mode<0 and self.idle_video else int(bool(mode>0 and self.video_modes is not None));self.modes[i]=mode
            if self.video_modes is not None:self.video_modes[i].value=mode
            self.paced[i]=bool(paced and mode==1);self.video_acked[i]=self.h264_seq[i];self.video_credit[i]=4
            self.profiles[i]=profile if profile in ('high','balanced','low') else 'high';self.h264_packets[i].clear();self.force_key[i]=mode==1;self.images[i]=None;self.jpeg_timing[i]=(0,0,0);self.cv.notify_all()
            return self.stream_epoch[i]
    def ensure_jpeg(self,i):
        with self.cv:
            if self.modes[i]<0:self.select_stream(i,0)
    def capture_rate(self,i,fps,epoch):
        with self.cv:
            if self.stream_epoch[i]!=epoch or self.modes[i]!=1:return None
            self.video_modes[i].value=1 if fps==60 else 2
            return fps
    def capture_profile(self,i,profile,epoch):
        with self.cv:
            if self.stream_epoch[i]!=epoch or self.modes[i]!=1 or profile not in ('high','balanced','low'):return None
            if self.profiles[i]!=profile:
                self.profiles[i]=profile
                # Keep previously encoded references for paced clients. The new
                # encoder begins with an IDR, but sequence IDs stay contiguous.
                if not self.paced[i]:self.h264_packets[i].clear()
                self.force_key[i]=True;self.cv.notify_all()
            return profile
    def acknowledge_video(self,i,seq,epoch,credit):
        with self.cv:
            if self.stream_epoch[i]!=epoch or not self.paced[i]:return
            self.video_acked[i]=max(self.video_acked[i],min(seq,self.h264_seq[i]))
            self.video_credit[i]=max(2,min(12,credit))
            while self.h264_packets[i] and self.h264_packets[i][0][0]<=self.video_acked[i]:self.h264_packets[i].popleft()
            self.cv.notify_all()
    def encoding_blocked(self,i):
        return self.modes[i]==1 and self.paced[i] and self.h264_seq[i]-self.video_acked[i]>=self.video_credit[i]
    def request_keyframe(self,i,epoch):
        with self.cv:
            if self.stream_epoch[i]==epoch and self.modes[i]==1:self.force_key[i]=True
    def encode_loop(self,i):
        encoder=None;encoder_epoch=-1;encoder_profile=None
        while not self.stop.is_set():
            with self.cv:
                if self.encoding_blocked(i):
                    self.cv.wait(timeout=.1);continue
            try:
                mailbox=self.frames[i]
                if hasattr(mailbox,'get_timed'):frame,timing=mailbox.get_timed(timeout=.25)
                else:frame=mailbox.get(timeout=.25);timing=(0,0,int(time.monotonic()*1000))
            except queue.Empty:continue
            except (ValueError,OSError,EOFError):return
            with self.cv:
                if self.encoding_blocked(i):continue
                mode,epoch=self.modes[i],self.stream_epoch[i];profile=self.profiles[i];force=self.force_key[i];self.force_key[i]=False
            if mode<0:
                encoder=None;continue
            try:
                if mode==1:
                    if encoder is None or encoder_epoch!=epoch or encoder_profile!=profile:
                        encoder=H264Encoder(self.count,profile);encoder_epoch=epoch;encoder_profile=profile;force=True
                    packets=encoder.encode(frame,force_keyframe=force)
                    with self.cv:
                        if self.stream_epoch[i]!=epoch or self.modes[i]!=1 or self.profiles[i]!=profile:continue
                        for key,data in packets:
                            self.h264_seq[i]+=1;self.h264_packets[i].append((self.h264_seq[i],key,data,timing[2]/1000,timing))
                        self.cv.notify_all()
                else:
                    encoder=None
                    img=encode_image(frame)
                    with self.cv:
                        if self.stream_epoch[i]!=epoch or self.modes[i]!=0:continue
                        self.images[i]=img;self.jpeg_timing[i]=timing;self.versions[i]+=1;self.cv.notify_all()
            except Exception as e:
                print('Frame error:',e,flush=True)
                if mode==1:
                    encoder=None
                    with self.cv:
                        if self.stream_epoch[i]==epoch:
                            self.modes[i]=0
                            if self.video_modes is not None:self.video_modes[i].value=0
                            self.h264_packets[i].clear();self.cv.notify_all()
    def report_loop(self):
        while True:
            try:r=self.reports.get(timeout=.25)
            except queue.Empty:
                if self.stop.is_set():break
                continue
            except (ValueError,OSError,EOFError):return
            i=r['player']-1;self.stats[i].update(r)
            if r['event']!='stats':print(json.dumps(r),flush=True)
    def player(self,key):
        for i,k in enumerate(self.keys):
            if secrets.compare_digest(k,key):return i
        return None

class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*args):pass
    def parse(self):
        u=urlsplit(self.path);k=parse_qs(u.query).get('key',[''])[0];return u.path,self.server.room.player(k)
    def reply(self,code,data=b'',content='text/plain; charset=utf-8'):
        self.send_response(code);self.send_header('Content-Type',content);self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self.send_header('Referrer-Policy','no-referrer');self.send_header('X-Content-Type-Options','nosniff');self.end_headers()
        if data:self.wfile.write(data)
    def do_GET(self):
        path,i=self.parse();room=self.server.room
        if i is None:return self.reply(403,b'Use the private player link printed by DS Library Host.')
        try:
            if path=='/':return self.reply(200,(ROOT/'player.html').read_bytes(),'text/html; charset=utf-8')
            if path=='/frame':
                if room.images[i] is None:return self.reply(204)
                return self.reply(200,room.images[i],'image/jpeg')
            if path=='/status':return self.reply(200,json.dumps({'player':i+1,'stats':room.stats[i],'peer':room.stats[1-i],'stopped':room.stop.is_set()}).encode(),'application/json')
            return self.reply(404)
        except (BrokenPipeError,ConnectionResetError):pass
    def do_POST(self):
        path,i=self.parse();room=self.server.room
        if i is None or path!='/input':return self.reply(403)
        try:
            size=int(self.headers.get('Content-Length','0'))
            if not 1<=size<=512 or self.headers.get('Content-Type','').split(';')[0]!='application/json':return self.reply(400)
            data=json.loads(self.rfile.read(size));mask=int(data.get('mask',0))&0xFFF;x=max(-32767,min(32767,int(data.get('x',0))));y=max(-32767,min(32767,int(data.get('y',0))));touch=1 if data.get('touch') else 0
            with room.states[i].get_lock():room.states[i][:]=[mask,x,y,touch,int(time.monotonic()*1000)]
            self.reply(204)
        except (ValueError,TypeError,AttributeError,OverflowError):self.reply(400)
        except (BrokenPipeError,ConnectionResetError):pass


def local_ip():
    s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
    try:s.connect(('192.0.2.1',9));return s.getsockname()[0]
    except OSError:return '127.0.0.1'
    finally:s.close()

def free_ports(count=2):
    sockets=[socket.socket(socket.AF_INET,socket.SOCK_DGRAM) for _ in range(count)]
    try:
        for s in sockets:s.bind(('127.0.0.1',0))
        return [s.getsockname()[1] for s in sockets]
    finally:
        for s in sockets:s.close()

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('rom',nargs='?',help='your own .nds file');p.add_argument('--core',help='existing native melonDS DS libretro library');p.add_argument('--bind',default=None,help='your computer local Wi-Fi address');p.add_argument('--port',default=8768,type=int);args=p.parse_args()
    try:import PIL
    except ImportError:raise SystemExit('Install Pillow first: python3 -m pip install Pillow')
    if not args.rom:
        print('Drag your .nds file into this Terminal window, then press Enter: ',end='',flush=True)
        import shlex
        s=input().strip()
        try:parts=shlex.split(s);args.rom=parts[0] if len(parts)==1 else s
        except ValueError:args.rom=s
        if not Path(args.rom).is_file():args.rom=s.strip('"\'')
    rom=Path(args.rom).expanduser().resolve()
    if not rom.is_file() or rom.suffix.lower()!='.nds' or not 512<=rom.stat().st_size<=512*1024*1024:raise SystemExit('Choose a valid .nds file. No ROM is included.')
    core=Path(args.core).expanduser().resolve() if args.core else download_core()
    if not core.is_file():raise SystemExit('Native core not found.')
    with rom.open('rb') as f:
        digest=hashlib.sha256()
        for block in iter(lambda:f.read(1024*1024),b''):digest.update(block)
    folder=ROOT/'multiplayer-saves'/digest.hexdigest()[:20];folder.mkdir(parents=True,exist_ok=True)
    addr=args.bind or local_ip()
    if addr in ('0.0.0.0','::'):raise SystemExit('Use a specific local network IP, not all network interfaces.')
    print('Local private multiplayer only. Keep this computer running. Close with Ctrl+C. No Firebase changes.',flush=True)
    ctx=mp.get_context('spawn');stop=ctx.Event();states=[ctx.Array('q',[0,0,0,0,0],lock=True) for _ in range(2)];frames=[ctx.Queue(2) for _ in range(2)];reports=ctx.Queue(100);barrier=ctx.Barrier(2);ports=free_ports();room=Room(states,frames,reports,stop)
    server=ThreadingHTTPServer((addr,args.port),Handler);server.daemon_threads=True;server.room=room
    players=[ctx.Process(target=worker,args=(str(core),str(rom),i,ports[i],ports[1-i],states[i],frames[i],reports,str(folder),barrier,stop),daemon=False) for i in range(2)]
    try:
        for proc in players:proc.start()
        print('\nOPEN ON SEPARATE PHONES (same Wi-Fi):',flush=True)
        for i,k in enumerate(room.keys):print(f'Player {i+1}: http://{addr}:{args.port}/?key={k}',flush=True)
        print('Keep the links private. No port forwarding. Start Mario vs. Luigi on both once the screens appear.\n',flush=True)
        server.timeout=.25
        while not stop.is_set():
            server.handle_request()
            if any(proc.exitcode is not None for proc in players):
                for i,proc in enumerate(players):
                    if proc.exitcode not in (None,0):print(f'Player {i+1} native process exited with code {proc.exitcode}',flush=True)
                stop.set()
        time.sleep(.25)
        for i,s in enumerate(room.stats):
            if s.get('event')=='error':print(f'Player {i+1}: {s.get("message")}',flush=True)
    except KeyboardInterrupt:pass
    finally:
        stop.set();server.server_close()
        for proc in players:
            if proc.pid is None:continue
            proc.join(3)
            if proc.is_alive():proc.terminate();proc.join()
        print('Host stopped. Multiplayer battery saves are separate from DS Library.',flush=True)

if __name__=='__main__':mp.freeze_support();main()
