import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {loginImage} from "../electron/qq-qr.mjs";
test("扫码仅接受当前登录阶段的本地新二维码", t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"QQ 测试 "));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const launcher=path.join(root,"NapCatWinBootMain.exe");
  fs.writeFileSync(launcher,"");
  const cache=path.join(root,"versions","9.9.33-52230","resources","app","napcat","cache");
  fs.mkdirSync(cache,{recursive:true});
  const qr=path.join(cache,"qrcode.png"),status={enabled:true,listening:true,ts:Date.now(),connectStep:"login"};
  fs.writeFileSync(qr,"abc".repeat(15));
  assert.equal(loginImage(launcher,status),null);
  fs.writeFileSync(qr,Buffer.from("89504e470d0a1a0a"+"00".repeat(34),"hex"));
  assert.match(loginImage(launcher,status),/^data:image\/png;base64,/);
  for(const patch of [{onebotOk:true},{connectStep:"ready"},{enabled:false},{listening:false},{ts:1}])
    assert.equal(loginImage(launcher,{...status,...patch}),null);
  fs.utimesSync(qr,1,1);
  assert.equal(loginImage(launcher,status),null);
});
