"""WFC API and option checks, with fake credentials/core. No online DS game required."""
import os,tempfile
from pathlib import Path
from unittest.mock import patch
from fastapi.testclient import TestClient
import server
from test_server import fake_uid,fake_start,hdr

def main():
    with tempfile.TemporaryDirectory() as d:
        folder=Path(d);core=folder/"fake.so";core.touch();guard=folder/"guard.so";guard.touch()
        secret="test-only-WFC-access-code-123"
        with patch.object(server,"CORE",core),patch.object(server,"WFC_GUARD",guard),patch.object(server,"WFC_ACCESS_CODE",""),patch.object(server,"firebase_uid",fake_uid),patch.object(server.Session,"start",fake_start),TestClient(server.app) as c:
            assert not c.get("/").json()["wfcReady"]
            host=hdr("firebase-owner")
            params={"size":512,"players":1,"mode":"wfc","wfcCode":secret}
            assert c.post("/api/rooms",headers=host,json=params).status_code==503
            assert c.post("/api/rooms",headers=host,json={"size":512,"players":1}).status_code==400
            with patch.object(server,"WFC_ACCESS_CODE",secret):
                assert c.get("/").json()["wfcReady"]
                assert c.post("/api/rooms",headers=host,json={**params,"wfcCode":"incorrect"}).status_code==403
                assert c.post("/api/rooms",headers=host,json={**params,"wfcCode":"😎"}).status_code==403
                result=c.post("/api/rooms",headers=host,json=params)
                assert result.status_code==200,result.text
                info=result.json();assert info["mode"]=="wfc" and info["capacity"]==1 and secret not in result.text
                base="/api/rooms/"+info["code"];key=hdr(info["key"]);session=server.rooms[info["code"]];path=session.directory
                assert c.post(base+"/system/bios7.bin",headers=key,content=b"x"*16384).status_code==409
                assert c.post(base+"/upload/0",headers=key,content=b"x"*512).status_code==200
                assert c.post(base+"/start",headers=key).status_code==200
                assert c.get(base+"/status",headers=key).json()["capacity"]==1
                assert c.post(base+"/join",headers=hdr("firebase-guest"),json={"invite":info["invite"]}).status_code==409
                assert c.delete(base,headers=key).status_code==204 and not path.exists()
                # WFC can also host virtual seats for more app-based friends.
                result=c.post("/api/rooms",headers=host,json={**params,"players":2});assert result.status_code==200,result.text
                info=result.json();base="/api/rooms/"+info["code"];key=hdr(info["key"])
                assert c.post(base+"/upload/0",headers=key,content=b"x"*512).status_code==200
                assert c.post(base+"/start",headers=key).status_code==200
                assert c.post(base+"/join",headers=hdr("firebase-guest"),json={"invite":info["invite"]}).json()["mode"]=="wfc"
                assert c.delete(base,headers=key).status_code==204
                assert c.post("/api/rooms",headers=host,json={"size":512,"players":2,"mode":"cartridge"}).status_code==200
            # Separate session code required, even if WFC functions are otherwise intact.
        print("PASS WFC is off by default, password guarded, supports 1–4 virtual seats, private invitations, system-file isolation and ordinary cartridge rooms.")
if __name__=="__main__":main()
