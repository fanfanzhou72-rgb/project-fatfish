import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {configure,makeRuntime,rootFor} from "../electron/qq-runtime.mjs";
import {loginImage} from "../electron/qq-qr.mjs";

function sandbox(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"Fatfish-QQ-"));
  const old=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=dir;
  t.after(()=>{
    if(old)process.env.LOCALAPPDATA=old;else delete process.env.LOCALAPPDATA;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return dir;
}

test("首次自动配置独立端口，认证分离，保留现有设置",async t=>{
  const dir=sandbox(t);
  const dest=rootFor(path.join(dir,"中文用户"));
  const link=await configure(dest);
  assert.equal(new Set([link.web,link.api,link.report]).size,3);
  const read=name=>JSON.parse(fs.readFileSync(path.join(dest,"napcat","config",name+".json")));
  const web=read("webui"), network=read("onebot11").network;
  assert.equal(web.host,"127.0.0.1");
  assert.equal(network.httpServers[0].host,web.host);
  assert.equal(network.httpServers[0].enableCors,false);
  assert.equal(network.httpServers[0].token,link.access);
  assert.equal(network.httpClients[0].token,link.sign);
  assert.equal(network.httpClients[0].url,"http://127.0.0.1:"+link.report+"/");
  assert.equal(new Set([link.sign,link.access,web.token]).size,3);
  await assert.rejects(configure(dest),{code:"EEXIST"});
  assert.deepEqual(web,read("webui"));
  const cache=path.join(dest,"napcat","cache");
  fs.mkdirSync(cache);fs.writeFileSync(path.join(cache,"qrcode.png"),Buffer.from("89504e470d0a1a0a"+"00".repeat(40),"hex"));
  const state={ts:Date.now(),enabled:true,listening:true,connectStep:"login"};
  assert.ok(loginImage("",state,Date.now(),path.dirname(cache)));
  assert.equal(loginImage("",{...state,onebotOk:true},Date.now(),path.dirname(cache)),null);
});

test("无效安装包不会执行或留下安装目录，重复请求合并",{skip:process.platform!=="win32"||process.arch!=="x64"},async t=>{
  const dir=sandbox(t);let downloads=0;
  const runtime=makeRuntime(dir,async()=>{downloads++;return new Response("not a zip")});
  const p=runtime.prepare();
  assert.equal(runtime.prepare(),p);
  await assert.rejects(p,/完整性/);
  assert.equal(downloads,2);
  assert.equal(fs.existsSync(runtime.root),false);
  assert.deepEqual(fs.readdirSync(path.dirname(runtime.root)),[]);
  runtime.stop();
});