"""API tests with a fake native core. No commercial ROMs or live Firebase credentials needed."""
import os, tempfile, time, threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from fastapi.testclient import TestClient
import server

def fake_uid(req):
    return server.auth_header(req).removeprefix("firebase-")

def fake_start(self):
    if self.received!=self.size:raise server.HTTPException(409,"Game upload incomplete")
    self.stop_event=server.CTX.Event()
    self.video_modes=[server.CTX.Value('i',0) for _ in range(2)]
    self.room=server.Room([server.CTX.Array("q",[0]*5),server.CTX.Array("q",[0]*5)],[server.LatestFrameMailbox(server.CTX),server.LatestFrameMailbox(server.CTX)],server.CTX.Queue(),self.stop_event,self.video_modes,idle_video=True)
    # Fake initial images are supplied only after selecting JPEG for tests.
    self.room.ensure_jpeg(0);self.room.ensure_jpeg(1)
    with self.room.cv:
        self.room.images=[b"one",b"two"];self.room.versions=[1,1];self.room.stats=[{"fps":60},{"fps":60}]

def hdr(k):return {"Authorization":"Bearer "+k}

def mailbox_writer(mailbox):
    for i in range(3):mailbox.put((bytes([i])*16,2,2,8,1))

def main():
    mailbox=server.LatestFrameMailbox(server.CTX,1024);p=server.CTX.Process(target=mailbox_writer,args=(mailbox,));p.start();p.join(5)
    assert p.exitcode==0
    assert mailbox.get(timeout=1)==(bytes([2])*16,2,2,8,1)
    with tempfile.TemporaryDirectory() as d:
        core=Path(d)/"fake.so";core.touch()
        with patch.object(server,"CORE",core),patch.object(server,"MAX_ROOMS",1),patch.object(server,"firebase_uid",fake_uid),patch.object(server.Session,"start",fake_start),TestClient(server.app) as c:
            assert c.get("/").json()["coreReady"]
            assert c.post("/api/rooms",json={"size":512}).status_code==401
            assert c.post("/api/rooms",headers=hdr("firebase-player1"),json={"size":10}).status_code==400
            r=c.post("/api/rooms",headers=hdr("firebase-player1"),json={"size":512})
            assert r.status_code==200,r.text
            info=r.json();base="/api/rooms/"+info["code"];host=hdr(info["key"])
            sess=server.rooms[info["code"]];folder=sess.directory
            assert c.post("/api/rooms",headers=hdr("firebase-other"),json={"size":512}).status_code==503
            assert c.post(base+"/start",headers=host).status_code==409
            assert c.post(base+"/upload/1",headers=host,content=b"a"*512).status_code==409
            assert c.post(base+"/upload/0",headers=hdr("invalid"),content=b"a"*512).status_code==403
            assert c.post(base+"/upload/0",headers=host,content=b"a"*512).json()["received"]==512
            assert c.post(base+"/start",headers=host).status_code==200
            assert c.post(base+"/join",headers=hdr("firebase-player2"),json={"invite":"wrong"}).status_code==403
            assert c.post(base+"/join",headers=hdr("firebase-player1"),json={"invite":info["invite"]}).status_code==409
            g=c.post(base+"/join",headers=hdr("firebase-player2"),json={"invite":info["invite"]})
            assert g.status_code==200,g.text
            guest=hdr(g.json()["key"])
            assert c.post(base+"/join",headers=hdr("firebase-player3"),json={"invite":info["invite"]}).status_code==409
            assert c.get(base+"/frame",headers=host).content==b"one"
            assert c.get(base+"/frame",headers=guest).content==b"two"
            # Streaming authenticates before exposing the correct player's frame.
            with c.websocket_connect(base+"/stream",headers={"origin":server.ORIGIN}) as ws:
                ws.send_json({"key":info["key"]})
                assert ws.receive_json()=={"ready":True}
                with sess.room.cv:sess.room.images[0]=b"one";sess.room.versions[0]+=1
                assert ws.receive_bytes()==b"one"
                ws.send_json({"mask":32,"x":0,"y":0,"touch":False})
                for _ in range(20):
                    if sess.room.states[0][0]==32:break
                    time.sleep(.01)
                assert sess.room.states[0][0]==32
                with sess.room.cv:sess.room.images[0]=b"new";sess.room.versions[0]+=1
                assert ws.receive_bytes()==b"new"
            with c.websocket_connect(base+"/stream",headers={"origin":server.ORIGIN}) as ws:
                ws.send_json({"key":g.json()["key"]})
                assert ws.receive_json()=={"ready":True}
                with sess.room.cv:sess.room.images[1]=b"two";sess.room.versions[1]+=1
                assert ws.receive_bytes()==b"two"
            # Real encoder, synthetic color frame. Check Annex B keyframe and delta transport.
            import av
            raw=(bytes([0,0,255,0])*256*192+bytes([255,0,0,0])*256*192,256,384,1024,1)
            decoder=av.CodecContext.create('h264','r')
            with c.websocket_connect(base+"/stream",headers={"origin":server.ORIGIN}) as ws:
                ws.send_json({"key":info["key"],"codec":"h264"})
                assert ws.receive_json()=={"ready":True,"codec":"h264"}
                assert sess.video_modes[0].value==1
                sess.room.frames[0].put(raw,timeout=1)
                packet=ws.receive_bytes()
                assert packet[0]==1
                decoded=decoder.decode(av.Packet(packet[1:]));assert len(decoded)==1
                image=decoded[0].to_image();assert image.getpixel((100,100))[0]>200 and image.getpixel((100,280))[2]>200
                ws.send_json({'type':'ping','id':1234});assert ws.receive_json()=={'pong':1234}
                ws.send_json({'type':'rate','fps':30});assert ws.receive_json()=={'rate':30}
                assert sess.video_modes[0].value==2
                sess.room.frames[0].put(raw,timeout=1)
                packet=ws.receive_bytes()
                assert len(decoder.decode(av.Packet(packet[1:])))==1
                ws.send_json({'type':'keyframe'})
                for _ in range(50):
                    with sess.room.cv:requested=sess.room.force_key[0]
                    if requested:break
                    time.sleep(.01)
                assert requested
                sess.room.frames[0].put(raw,timeout=1)
                packet=ws.receive_bytes();assert packet[0]==1
                assert len(decoder.decode(av.Packet(packet[1:])))==1
            # Disconnected video is completely idle, not JPEG encoding.
            for _ in range(100):
                if sess.video_modes[0].value==-1:break
                time.sleep(.01)
            assert sess.video_modes[0].value==-1
            before=sess.room.versions[0];sess.room.frames[0].put(raw,timeout=1);time.sleep(.1)
            assert sess.room.versions[0]==before and sess.room.images[0] is None
            # New browser negotiates bounded in-flight video and acknowledges frame receipt.
            decoder=av.CodecContext.create('h264','r')
            with c.websocket_connect(base+'/stream',headers={'origin':server.ORIGIN}) as ws:
                ws.send_json({'key':info['key'],'codec':'h264','flow':1})
                assert ws.receive_json()=={'ready':True,'codec':'h264','flow':1}
                for j in range(12):
                    sess.room.frames[0].put(raw,timeout=1)
                    packet=ws.receive_bytes();seq=int.from_bytes(packet[1:5],'big')
                    assert len(decoder.decode(av.Packet(packet[5:])))==1
                    ws.send_json({'type':'video_ack','seq':seq})
                ws.send_json({'type':'ping','id':100});assert ws.receive_json()=={'pong':100}
            with c.websocket_connect(base+"/stream",headers={"origin":server.ORIGIN}) as ws:
                ws.send_json({"key":"wrong"})
                assert ws.receive()["type"]=="websocket.close"
            from starlette.websockets import WebSocketDisconnect
            try:
                with c.websocket_connect(base+"/stream",headers={"origin":"https://wrong.invalid"}):raise AssertionError("Origin check failed")
            except WebSocketDisconnect:pass
            with sess.mutex:sess.last_input[0]=0.
            assert c.get(base+"/frame",headers=hdr("invalid")).status_code==403
            for headers,mask in [(host,256),(guest,1)]:
                r=c.post(base+"/input",headers=headers,json={"mask":mask,"x":0,"y":0,"touch":False})
                assert r.status_code==204,r.text
            assert sess.room.states[0][0]==256 and sess.room.states[1][0]==1
            # A changed release immediately after a press must not be throttled.
            sess.last_input[0]=time.monotonic()
            server.apply_input(sess,0,{'mask':0,'x':0,'y':0,'touch':False},info['key'])
            assert sess.room.states[0][0]==0
            # Dedicated controller socket works independently from video, and rejects stale fallback messages.
            with c.websocket_connect(base+"/controls",headers={"origin":server.ORIGIN}) as ctrl, c.websocket_connect(base+"/controls",headers={"origin":server.ORIGIN}) as ctrl2:
                ctrl.send_json({"key":info["key"]});assert ctrl.receive_json()=={"ready":True}
                ctrl2.send_json({"key":g.json()["key"]});assert ctrl2.receive_json()=={"ready":True}
                press={"mask":256,"x":0,"y":0,"touch":False,"seq":10}
                release={**press,"mask":0,"seq":11}
                ctrl.send_json(press);assert ctrl.receive_json()=={"ack":10}
                assert sess.room.states[0][0]==256
                ctrl2.send_json({**press,"mask":2});assert ctrl2.receive_json()=={"ack":10}
                assert sess.room.states[1][0]==2 and sess.room.states[0][0]==256
                ctrl.send_json(release);assert ctrl.receive_json()=={"ack":11}
                assert sess.room.states[0][0]==0
                assert c.post(base+"/input",headers=host,json=press).status_code==204
                assert sess.room.states[0][0]==0
                assert c.post(base+"/input",headers=host,json={**press,"seq":12}).status_code==204
                assert sess.room.states[0][0]==256
                ctrl.send_json({**release,"seq":13});assert ctrl.receive_json()=={"ack":13}
                assert sess.room.states[0][0]==0 and sess.room.states[1][0]==2
            # Disconnect while holding a button: the controller lease immediately clears it.
            with c.websocket_connect(base+'/controls',headers={'origin':server.ORIGIN}) as ctrl:
                ctrl.send_json({'key':info['key']});assert ctrl.receive_json()=={'ready':True}
                ctrl.send_json({'mask':256,'x':0,'y':0,'touch':False,'seq':14});assert ctrl.receive_json()=={'ack':14}
                assert sess.room.states[0][0]==256
            for _ in range(50):
                if sess.room.states[0][0]==0:break
                time.sleep(.01)
            assert sess.room.states[0][0]==0
            # The native per-frame watchdog also clears stale inputs when no network events arrive.
            from native_host import Core
            probe=Core.__new__(Core);probe.state=sess.room.states[0]
            with probe.state.get_lock():probe.state[:]=[256,0,0,1,int(time.monotonic()*1000)-400]
            probe.refresh_input();assert probe.cached_input[0]==0 and probe.cached_input[3]==0
            with c.websocket_connect(base+"/controls",headers={"origin":server.ORIGIN}) as ctrl:
                ctrl.send_json({"key":"wrong"});assert ctrl.receive()["type"]=="websocket.close"
            try:
                with c.websocket_connect(base+"/controls",headers={"origin":"https://wrong.invalid"}):raise AssertionError("Control origin check failed")
            except WebSocketDisconnect:pass
            assert c.get(base+"/status",headers=guest).json()["player"]==2
            assert c.delete(base,headers=guest).status_code==204
            assert folder.exists() and not c.get(base+"/status",headers=host).json()["guest"]
            assert c.get(base+"/status",headers=guest).status_code==403
            assert sess.room.states[1][0]==0 and sess.video_modes[1].value==-1
            next_guest=c.post(base+"/join",headers=hdr("firebase-player3"),json={"invite":info["invite"]})
            assert next_guest.status_code==200,next_guest.text
            guest2=hdr(next_guest.json()["key"])
            assert guest2!=guest
            assert sess.last_input_seq[1]==-1
            with sess.mutex:sess.seen[1]=time.monotonic()-server.GUEST_IDLE-1
            server.sweep()
            assert c.get(base+"/status",headers=guest2).status_code==403
            assert not c.get(base+"/status",headers=host).json()["guest"]
            assert c.post(base+"/join",headers=hdr("firebase-player4"),json={"invite":info["invite"]}).status_code==200
            assert c.delete(base,headers=host).status_code==204
            assert not folder.exists() and not server.rooms
            assert c.get(base+"/status",headers=host).status_code==404
    print("PASS: shared-memory mailbox, H.264/JPEG stream, real codec decode, target FPS, RTT ping, keyframe recovery, immediate input release, independent controller sockets, input ordering, idle video, video credits, release watchdog, distinct screen colors, auth and cleanup.")
if __name__=="__main__":main()
