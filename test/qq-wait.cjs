// 在临时目录和本地 OneBot 模拟服务中复现慢回复、排队、取消和早到的错误。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),http=require("node:http");
const {setTimeout:wait}=require("node:timers/promises");
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
test("QQ 慢回复不丢失，忙碌重试，停用取消提醒",async t=>{
  const tmp=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"pet-wait-"));
  fs.mkdirSync(path.join(tmp,"大肥鱼桌宠"));
  process.env.APPDATA=tmp;
  process.env.QQ_BRIDGE_NOTICE_MS="150";
  process.env.QQ_BRIDGE_ASK_TIMEOUT_MS="3000";
  const sent=[],calls=[];
  const mock=http.createServer((req,res)=>{
    let body="";
    req.on("data",c=>body+=c);
    req.on("end",()=>{
      if(req.url.startsWith("/send_"))sent.push(JSON.parse(body));
      res.end(JSON.stringify({status:"ok",data:{user_id:333,nickname:"测试"}}));
    });
  });
  const url="http://127.0.0.1:"+await listen(mock);
  const temp=http.createServer(),port=await listen(temp);
  await new Promise(resolve=>temp.close(resolve));
  const plugin=require("../plugins/qq-bridge/index.js");
  t.after(async()=>{await plugin.stop();mock.close()});
  const cfg={enabled:true,allowUsers:"111",allowGroups:"222",groupRequireAt:true,onebotUrl:url,napcatWebui:url,port};
  let event,seq=0;
  await plugin.start({
    config:{get:async()=>cfg,set:async patch=>Object.assign(cfg,patch)},
    log(){},warn(){},notify(){},menu:{register(){}},
    onEvent(kinds,fn){assert.ok(kinds.includes("chat-error"));event=fn},
    async chat(text){
      const id="pp-"+(calls.push(text));
      if(text==="繁忙" && calls.filter(x=>x===text).length===1)event("chat-error",{id,code:"BUSY"});
      if(text==="未配置")event("chat-error",{id,code:"NO_KEY"});
      return {id};
    },
  });
  async function post(text,group=false){
    const b={post_type:"message",message_type:group?"group":"private",user_id:111,group_id:222,message_id:++seq,
      message:[{type:"at",data:{qq:"333"}},{type:"text",data:{text}}]};
    const r=await fetch("http://127.0.0.1:"+port,{method:"POST",body:JSON.stringify(b)});
    await r.text();
  }
  const until=async fn=>{for(let n=0;n<150&&!fn();n++)await wait(15);assert.ok(fn())};
  const reply=(n,text)=>event("chat",{id:"pp-"+n,text});
  const texts=()=>sent.map(x=>x.message.at(-1).data.text);
  await post("第一条",true);await post("第二条");
  await until(()=>sent.length===1);
  assert.equal(sent[0].group_id,222);assert.equal(sent[0].message[0].type,"at");
  assert.equal(calls.length,1);
  reply(1,"慢答案");await until(()=>calls.length===2);
  reply(1,"旧答案");reply(2,"快答案");
  await until(()=>sent.length===3);
  assert.deepEqual(texts().slice(1),["慢答案","快答案"]);
  assert.equal(sent[2].user_id,111);
  await post("繁忙");await until(()=>calls.length===4);
  reply(4,"重试成功");await until(()=>sent.length===5);
  assert.equal(texts()[4],"重试成功");
  await post("未配置");await until(()=>sent.length===6);
  assert.match(texts()[5],/配置/);
  await post("停用");await until(()=>calls.length===6);
  event("menu",{id:"toggle"});await wait(250);reply(6,"过期");
  await wait(80);assert.equal(sent.length,6);
});