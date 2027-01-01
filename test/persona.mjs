import test from "node:test";
import assert from "node:assert/strict";
import {dialogueMood} from "../electron/freud.mjs";
import {petDialogueProfile,petSearchProfile} from "../electron/dsh-runner.mjs";
const card="【重度病娇 · 甜声藏醋】\n试验";
const user="模拟：我决定再重新养一个桌宠";
const now=Date.now();
const turns=[{role:"user",content:user,ts:now},{role:"assistant",content:"告诉我名字，我要记住它。",ts:now},{role:"assistant",content:"__pet_internal__测试",ts:now}];
const tone=(s,history=turns,mood=null)=>dialogueMood(mood,card,s,history,now);
test("用原话连续追问时接住动机",()=>{
 assert.match(tone(user,[]),/明显吃醋/);
 assert.match(tone("模拟：你记住他要干啥？"),/记名字有什么用/);
 assert.match(tone("模拟：逗你的啦"),/缓和/);
 assert.match(tone("模拟：你是不是吃醋了"),/明显吃醋/);
});
test("明确拒绝、关怀和任务优先",()=>{
 for(const s of ["别吃醋了","别闹了","今天很累了","认真回答"])assert.match(tone(s),/收住/);
 for(const s of ["帮我调试另一个桌宠","我想再开发一个桌宠","检查日志"])assert.match(tone(s),/正事/);
 assert.match(tone("明天晒太阳去吧"),/平常/);
});
test("不因档案、执行记录或过期话题误触发",()=>{
 assert.match(tone("你记住他要干啥？",turns.slice(-1)),/平常/);
 assert.match(dialogueMood({},card,"然后呢",turns,now+610000),/平常/);
 assert.match(tone("她叫什么",turns.concat({role:"user",content:"别闹了",ts:now})),/平常/);
 assert.notEqual(tone(user,[],{energy:20}),tone(user,[],{trust:95}));
});
test("按人格卡启用底层风格，保留原始模板和搜索预算",()=>{
 const base="- id: system-prompt\n  config:\n    personaPrefix: |-\n      你不是聊天机器人，是个**干活的**。\n      用户跟你说一件事，你去把它做完，回来告诉他结果。\n";
 const result=petDialogueProfile(base,card);
 assert.match(result,/甜声藏醋·底层/);
 assert.doesNotMatch(result,/干活的/);
 assert.match(result,/maxTokens: 8192/);
 assert.equal(petDialogueProfile(result,card),result);
 assert.equal(petDialogueProfile(base,""),petSearchProfile(base));
 assert.ok(!dialogueMood({},"其他人设",user).includes("明显吃醋"));
});
test("重女人格区分初次吃醋、追问、平分与安慰",()=>{
  const heavy="【重女病娇 · 过分认真】";
  const ask=(line,h=turns)=>dialogueMood({},heavy,line,h,now);
  assert.match(ask(user,[]),/嫉妒浮现/);
  assert.match(ask("你记住她干嘛"),/记名字的用意/);
  assert.match(ask("两个我都喜欢"),/被平分/);
  assert.match(ask("逗你的啦"),/余温/);
  assert.match(ask("我回来了",[]),/挂念/);
  assert.match(ask("别演了"),/收住/);
  assert.match(ask("帮我调试另一个桌宠"),/正事/);
  assert.match(ask("她放哪",[]),/日常/);
  assert.match(tone(user,[]),/明显吃醋/);
  const base="      你不是聊天机器人，是个**干活的**。\n      用户跟你说一件事，你去把它做完，回来告诉他结果。\n";
  const s=petDialogueProfile(base,heavy);
  assert.match(s,/重女病娇·底层/);
  assert.doesNotMatch(s,/甜声藏醋·底层/);
  assert.match(s,/8192/);
});

const noirCard = "【病娇 · 笑慢一拍】";
const noirTone = (s, h=turns) => dialogueMood(null, noirCard, s, h, now);
test("笑慢一拍按语境切换，不把工作和叫停当成邀请", () => {
  assert.match(noirTone("我更喜欢她", []), /笑容失拍/);
  assert.match(noirTone("两个都喜欢"), /笑容失拍/);
  assert.match(noirTone("你记名字干嘛"), /记名字的用意/);
  assert.match(noirTone("逗你的"), /卸妆/);
  assert.match(noirTone("帮我查一下病娇"), /正事/);
  for (const s of ["停", "别闹了", "正常说话", "别演了"]) {
    assert.match(noirTone(s), /收住/);
    assert.match(noirTone("继续",[...turns,{role:"user",content:s,ts:now}]), /日常/);
  }
});
test("笑慢一拍只在指定人格下替换底层", () => {
  const src = "      你不是聊天机器人，是个**干活的**。\n      用户跟你说一件事，做事";
  assert.match(petDialogueProfile(src, noirCard), /笑慢一拍·底层/);
  assert.doesNotMatch(petDialogueProfile(src, card), /笑慢一拍/);
});
