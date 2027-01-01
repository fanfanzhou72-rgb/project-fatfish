// Project Fatfish · 只用临时文件与模拟响应，不连接外部服务。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { openMemory, summarizeChat } from "../electron/memory.mjs";
import { ragSearch, ragLine } from "../electron/rag.mjs";
import { cmpVer, downloadUpdate, checkUpdate } from "../electron/updater.mjs";
import { createLlm, parseSentinel } from "../electron/llm.mjs";
import { createTts } from "../electron/tts.mjs";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fatfish-test-"));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}

test("摘要后的消息连续，清空后不再拼入旧摘要", async t => {
  const m = openMemory(path.join(temp(t), "memory.sqlite"));
  try {
    for (let j=1;j<=14;j++) m.appendMessage(j%2?"user":"assistant","消息"+j);
    await summarizeChat(m,{ask:async()=>"合成的旧摘要"});
    m.appendMessage("user","第十五条");
    assert.equal(m.buildContext()[1].content,"消息7");
    m.clearMessages();
    assert.equal(m.getSummary("chat","main"),null);
  } finally { m.close(); }
});

test("短事实、单字、长行末尾和召回预算",t=>{
  const userData=temp(t);
  const hits=(query,value)=>ragSearch({userData,query,maxChars:40,facts:[{key:"喜好",value}]}).hits;
  for (const [q,v] of [["茶","奶茶"],["猫","小猫"],["紫罗兰","日记".repeat(600)+"紫罗兰"]]) {
    const h=hits(q,v);
    assert.ok(ragLine(h).includes(q));
    assert.ok(h.reduce((s,x)=>s+x.text.length,0)<=40);
  }
});

test("版本顺序和百分比",()=>{
  assert.equal(cmpVer("0.5.5-rc.1","0.5.5"),-1);
  assert.equal(cmpVer("0.5.5+9","0.5.5"),0);
  assert.equal(cmpVer("0.5.9","0.5.10"),-1);
  assert.equal(parseSentinel("[[emo:开心:1%]]").emotion.intensity,.01);
});

test("更新只信任独立记录，异常文件不落地",async t=>{
  const dir=temp(t), body=Buffer.from("测试包");
  const info={version:"0.5.5",size:body.length,sha256:createHash("sha256").update(body).digest("hex"),url:"https://example.invalid/dummy"};
  t.mock.method(globalThis,"fetch",async url=>{
    if(String(url).includes("latest.json")) return Response.json({version:info.version});
    if(String(url).startsWith("https://api.github.com/")) return Response.json(info);
    return new Response(body);
  });
  const record=await checkUpdate("0.5.4");
  assert.equal(record.sha256,info.sha256);
  await assert.rejects(downloadUpdate({...info,size:200},dir));
  await assert.rejects(downloadUpdate({...info,sha256:"0".repeat(64)},dir));
  assert.deepEqual(fs.readdirSync(dir),[]);
  assert.deepEqual(fs.readFileSync(await downloadUpdate(record,dir)),body);
});

test("流式完成和中断分别处理",async t=>{
  const llm=createLlm({getConfig:()=>({apiKey:"mock"}),limits:{maxAttempts:1,throttleMs:0}});
  const send=()=>llm.chat({messages:[{role:"user",content:"测试"}]});
  let end=false;
  t.mock.method(globalThis,"fetch",async()=>new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\n'+(end?"data: [DONE]\n\n":"")));
  await assert.rejects(send(),{code:"INCOMPLETE"});
  end=true;
  assert.equal((await send()).text,"收到");
});

test("非音频响应不缓存，合法 WAV 可命中缓存",async t=>{
  const refAudio=path.join(temp(t),"sample.wav");
  const b=Buffer.alloc(16044);
  b.write("RIFF"); b.writeUInt32LE(b.length-8,4); b.write("WAVEfmt ",8);
  b.writeUInt32LE(16,16); b.writeUInt16LE(1,20); b.writeUInt16LE(1,22);
  b.writeUInt32LE(8000,24); b.writeUInt32LE(16000,28); b.writeUInt16LE(2,32);
  b.writeUInt16LE(16,34); b.write("data",36); b.writeUInt32LE(16000,40);
  fs.writeFileSync(refAudio,b);
  const tts=createTts({getConfig:()=>({refAudio,rvcEnabled:false}),log(){}});
  let good=false;
  t.mock.method(globalThis,"fetch",async()=>new Response(good?b:"无效"));
  assert.equal((await tts.synthesize("测试")).ok,false);
  good=true;
  assert.equal((await tts.synthesize("测试")).ok,true);
  assert.equal((await tts.synthesize("测试")).cached,true);
});
