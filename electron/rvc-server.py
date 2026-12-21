# -*- coding: utf-8 -*-
# RVC 常驻服务：启动时加载一次模型，之后 /convert 只跑推理（约 1-2 秒）
import sys, os, io, traceback
_argv = sys.argv[1:]
sys.argv = sys.argv[:1]

R = r"D:\RVC\RVC1006Nvidia"
os.chdir(R)
sys.path.insert(0, R)
os.environ["weight_root"] = os.path.join(R, "assets", "weights")
os.environ["index_root"] = os.path.join(R, "logs")
os.environ["outside_index_root"] = os.path.join(R, "logs")
os.environ["rmvpe_root"] = os.path.join(R, "assets", "rmvpe")

F0_METHOD = os.environ.get("RVC_F0", "pm")   # pm 比 rmvpe 快约 11%
PORT = int(_argv[0]) if _argv else 7866
VOICE = _argv[1] if len(_argv) > 1 else "feiyu.pth"
INDEX = _argv[2] if len(_argv) > 2 else "feiyu.index"

from configs.config import Config
from infer.modules.vc.modules import VC
import soundfile as sf
import numpy as np
import uvicorn
from fastapi import FastAPI, Request, Response

app = FastAPI()
vc = VC(Config())
print("[rvc] 加载模型", VOICE, flush=True)
vc.get_vc(VOICE)
print("[rvc] 模型就绪，监听", PORT, flush=True)

@app.get("/health")
def health():
    return {"ok": True, "voice": VOICE, "sr": getattr(vc, "tgt_sr", None)}

@app.post("/convert")
async def convert(req: Request):
    import time as _t
    t0 = _t.time()
    raw = await req.body()
    t_read = _t.time()
    tmp_in = os.path.join(R, "TEMP", "_rvc_in.wav")
    tmp_out = os.path.join(R, "TEMP", "_rvc_out.wav")
    os.makedirs(os.path.dirname(tmp_in), exist_ok=True)
    with open(tmp_in, "wb") as f:
        f.write(raw)
    try:
        t_infer = _t.time()
        info, opt = vc.vc_single(0, tmp_in, 0, None, F0_METHOD, INDEX, "", 0.75, 3, 0, 0.25, 0.33)
        t_done = _t.time()
        sr, audio = opt
        if sr is None or audio is None:
            return Response(content=info or "convert failed", status_code=500, media_type="text/plain; charset=utf-8")
        sf.write(tmp_out, audio, int(sr))
        t_write = _t.time()
        with open(tmp_out, "rb") as f:
            data = f.read()
        print(f"[timing] 读请求 {t_read-t0:.2f}s | 推理 {t_done-t_infer:.2f}s | 写盘 {t_write-t_done:.2f}s | 读回 {_t.time()-t_write:.2f}s | 总 {_t.time()-t0:.2f}s", flush=True)
        return Response(content=data, media_type="audio/wav")
    except Exception:
        return Response(content=traceback.format_exc(), status_code=500, media_type="text/plain; charset=utf-8")

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
