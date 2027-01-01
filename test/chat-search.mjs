import test from "node:test";
import assert from "node:assert/strict";
import {searchIntent,searchChat} from "../electron/chat-search.mjs";

test("群昵称不参与搜索，正常聊天和本机操作保留",()=>{
  for (const s of ["小白：发张小猫的图片","小白：帮我找一张小猫照片","小白：/图 小猫","小白：给我一张小猫的图","小白：发个小猫图片"]) {
    assert.deepEqual(searchIntent(s,true),{image:true,query:"小猫"});
  }
  for (const s of ["今天开心吗","查一下C盘剩余空间","给我发张表情包","看看我的照片","搜索一下我的聊天记录","查看一下内存","搜狗输入法很好用"]) assert.equal(searchIntent(s),null);
  assert.equal(searchIntent("搜一下密码123456").query,"");
  assert.deepEqual(searchIntent("帮我联网搜索一下蓝鲸"),{image:false,query:"蓝鲸"});
});
test("网页提取并过滤无效来源",async t=>{
  t.mock.method(globalThis,"fetch",async url=>{
    assert.equal(new URL(url).searchParams.get("q"),"蓝鲸");
    return new Response("<item><title>无效</title><link>file:///test</link></item><item><title>蓝鲸</title><link>https://example.org/</link><description>海洋&amp;生物</description></item>");
  });
  const r=await searchChat(searchIntent("/搜 蓝鲸"));
  assert.equal(r.sources.length,1);
  assert.equal(r.sources[0].desc,"海洋&生物");
});
test("图片仅从固定服务取回，不访问结果中的任意地址",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    calls.push(url);
    if(calls.length===1) return new Response(' m="{&quot;turl&quot;:&quot;https://example.org/?id=OIP.abcdefghijk&quot;,&quot;purl&quot;:&quot;https://example.org/&quot;}"');
    return new Response(Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(900),Buffer.from([255,217])]));
  });
  const r=await searchChat(searchIntent("/图 蓝鲸"));
  assert.equal(calls.length,2);
  assert.ok(calls.every(u=>new URL(u).hostname==="cn.bing.com"));
  assert.ok(r.images[0].dataUrl.startsWith("data:image/jpeg;base64,"));
});
test("断网和取消分别处理",async t=>{
  t.mock.method(globalThis,"fetch",async ()=>{throw Error("模拟离线")});
  const query=searchIntent("搜一下鲸鱼");
  assert.match((await searchChat(query)).text,/没连上/);
  const c=new AbortController();
  c.abort();
  await assert.rejects(searchChat(query,c.signal),{name:"AbortError"});
});