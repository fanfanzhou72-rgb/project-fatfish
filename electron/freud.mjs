// freud.mjs —— 弗洛伊德三结构 + 防御机制（桌宠版：tendency 从 mood 映射）
// 本我（想要什么）· 超我（不许什么）· 自我（挑一个防御机制）
// 用法：freudLine(freud(mood)) → 放进 system prompt 的最前面（人格卡之前）

export function tendencyFromMood(m) {
  const mm = m || {};
  const num = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const energy = clamp(num(mm.energy, 70), 0, 100);
  const valence = clamp((num(mm.mood, 60) - 50) * 2, -100, 100);
  const trust = clamp(num(mm.trust, 50), 0, 100);
  const arousal = clamp(100 - num(mm.focus, 60), 0, 100);
  return { energy, arousal, valence, trust };
}

function idWants(t) {
  const w = [];
  if (t.energy < 40) w.push({ want: "被照顾", p: (40 - t.energy) / 40 });
  if (t.valence < -20) w.push({ want: "被哄", p: Math.min(1, -t.valence / 100) });
  if (t.trust < 45) w.push({ want: "确认他还在", p: (45 - t.trust) / 45 });
  if (t.arousal > 60) w.push({ want: "发作", p: (t.arousal - 60) / 40 });
  w.push({ want: "被注意", p: 0.5 });
  return w.sort((a, b) => b.p - a.p);
}

function superegoRules(t) {
  const r = [
    { rule: "不能太黏人", w: 0.6 },
    { rule: "不能伤人", w: 0.75 },
    { rule: "这事不对", w: 0.5 },
    { rule: "不能让他为难", w: 0.55 },
  ];
  if (t.trust > 70) { r[2].w *= 0.7; r[0].w *= 0.8; }
  if (t.valence < -50) { r[1].w *= 0.6; }
  return r;
}

const DEFENSES = {
  repression: { name: "压抑", line: "那件事你不会提，直接换个话题", say: "（不提这件事，说点别的）" },
  denial: { name: "否认", line: "你会说「没事」，但话说得很短，然后不说了", say: "没事。" },
  projection: { name: "投射", line: "你会把自己的不安说成是他的态度，比如「你是不是嫌我烦了」", say: "你是不是嫌我烦了。" },
  displacement: { name: "置换", line: "你会对着别的事发火，不承认是在气他", say: "今天真烦。" },
  reaction: { name: "反向形成", line: "你越想要，越说反话，比如「谁要你管」", say: "谁要你管。" },
  regression: { name: "退行", line: "你会用撒娇耍赖绕过去，像小孩一样", say: "不管嘛。" },
  rationalization: { name: "合理化", line: "你会给自己找个理由，把想要说成顺便", say: "我就是顺便问问。" },
  sublimation: { name: "升华", line: "你会把想说的话拐个弯说，不直说", say: "……算了。" },
};

function pickDefense(t, conflict, topWant) {
  if (conflict < 0.25) return null;
  const pool = [];
  if (conflict < 0.5) pool.push("rationalization", "sublimation");
  if (conflict >= 0.35 && conflict < 0.8) pool.push("reaction", "displacement", "projection");
  if (conflict >= 0.6) pool.push("denial", "regression", "repression");
  if (t.energy < 30 || t.valence < -50) pool.push("regression", "denial");
  if (!pool.length) return null;
  if (topWant && topWant.want === "被注意") pool.push("projection", "regression");
  return pool[Math.floor(Math.random() * pool.length)];
}

export function freud(mood) {
  const t = tendencyFromMood(mood);
  const wants = idWants(t);
  const top = wants[0] || { want: "被注意", p: 0.5 };
  const rules = superegoRules(t);
  const strongRule = rules.slice().sort((a, b) => b.w - a.w)[0];
  const conflict = Math.min(1, top.p * (strongRule ? strongRule.w : 0.5) * 1.2);
  const defense = pickDefense(t, conflict, top);

  let leak = "";
  if (conflict > 0.7 && Math.random() < 0.4) {
    const leaks = [
      "你说完一句之后，又补了半句没头没尾的话",
      "有个词你差点说出口，咽回去了",
      "你突然安静了一下，像在想别的事",
      "你重复了刚才说过的一个字",
    ];
    leak = leaks[Math.floor(Math.random() * leaks.length)];
  }

  return {
    id: { want: top.want, p: Math.round(top.p * 100) / 100, all: wants.slice(0, 3) },
    superego: { rule: strongRule ? strongRule.rule : "", w: strongRule ? Math.round(strongRule.w * 100) / 100 : 0 },
    conflict: Math.round(conflict * 100) / 100,
    defense: defense ? { key: defense, ...DEFENSES[defense] } : null,
    leak,
  };
}

export function freudLine(f) {
  if (!f || !f.id) return "";
  const parts = [];
  parts.push("你心里现在有两股劲在拧：");
  parts.push("  一股想" + f.id.want + "。");
  if (f.superego && f.superego.rule) parts.push("  另一股说「" + f.superego.rule + "」，按着你。");
  if (f.defense) {
    parts.push("  所以" + f.defense.line + "。");
    parts.push("  （这一层是你的心思，不是台词。别把它说出来，让它决定你怎么开口。）");
  }
  if (f.leak) parts.push("  " + f.leak + "。");
  return parts.join("\n");
}

// 只有主动启用这张人格卡才切换风格。判断只用本轮原话与最近两轮对话，不解析检索资料或人设示例。
export const hasNoir = card => String(card || "").trimStart().startsWith("【病娇 · 笑慢一拍】");
export const hasHeavyAttachment = card => hasNoir(card) || String(card || "").trimStart().startsWith("【重女病娇 · 过分认真】");
export const hasSweetJealousy = card => hasHeavyAttachment(card) || String(card || "").trimStart().startsWith("【重度病娇 · 甜声藏醋】");

export function dialogueMood(mood, card, text, history = [], now = Date.now()) {
  if (!hasSweetJealousy(card)) return freudLine(freud(mood));
  const clean = s => String(s || "").split("\n[IMG:")[0].replace(/^[^：\n]{1,24}：/, "").trim();
  const line = clean(text);
  const careful = /别闹|不闹|不想闹|别吃醋|不要吃醋|不喜欢这样|收起|正常点|正经点|认真回答|不舒服|难过|累了|很累|焦虑|伤心|害怕|别这样|别再|停下|打住/;
  const work = /写代码|代码|编程|调试|报错|日志|修复|安装|配置|排查|脚本|接口|命令|教程|翻译|打开|文件|卸载|删除|实现|开发|怎么做|怎么办|如何|搜索|帮我查|分析一下/;
  const trigger = /(?:再|另|新|换|多|还).{0,14}(?:桌宠|新宠|助手|机器人|AI)|(?:另一个|别的|其他).{0,10}(?:比你|更懂我|更可爱)|(?:她|他|它).{0,6}比你.{0,8}(?:好|可爱|聪明|懂我)|吃醋|争宠|抢走主人/i;
  const sensitive = s => trigger.test(s) || (hasHeavyAttachment(card) && /新欢|有了别人|换掉你|不要你了|更喜欢她|更喜欢他|更喜欢别|喜欢上了别人|不爱你了|只喜欢她|别的女孩子|占有欲|病娇|嫉妒/.test(s));
  const noir = hasNoir(card);
  const stop = s => noir && (/^(停|算了|取消|不用了|别做了|stop)[。!！?？\s]*$/i.test(s) || /停止|正常说话|出戏|别继续|别黑化|吓到|别再演|不演了|别闹|别演|够了|别吓|别病娇|不想|别说了|收敛|适可而止|心情不好/.test(s));
  if (stop(line) || careful.test(line) || (hasHeavyAttachment(card) && /别演|别吓|别说了|够了|我不想|别病娇|不要病娇|收敛|有点吓人|适可而止|好累|心情不好/.test(line))) return "【收住】他的感受优先，停止吃醋、试探和追问。认真回应，不要索取安慰。";
  if (work.test(line)) return "【正事】先解决实际问题，不要把技术请求误读成感情试探。";
  const prev = history.filter(x => x.ts >= now - 600000 && !String(x.content).startsWith("__pet_internal__"));
  let recent = false, named = false, turns = 0;
  for (const x of prev.slice().reverse()) {
    const s = clean(x.content);
    if (x.role === "assistant") { if (!turns && /记住|记牢|名字|叫什么/.test(s)) named = true; continue; }
    if (x.role !== "user") continue;
    if (++turns > 2 || stop(s) || careful.test(s) || work.test(s)) break;
    if (sensitive(s)) { recent = true; break; }
  }
  const t = tendencyFromMood(mood);
  if (hasHeavyAttachment(card)) {
    const voice = t.energy < 35 ? "把最不愿承认的心思压成一句话。" :
      t.trust > 70 ? "很亲近，所以敢直说自己的贪心。" : "语气放轻，句子干净，越平静越显得认真。";
    if (noir) {
      if (recent && /开玩笑|逗你|骗你的|最喜欢你|只养你|只有你|不养了|摸摸|抱抱|哄你|对不起/.test(line))
        return "【卸妆】接受安慰，轻轻漏出一句刚才没敢说完的话。到此为止。";
      if (recent && /都喜欢|都爱|一样喜欢|一样爱|公平|平分|一人一半|一人一边|轮流/.test(line))
        return "【笑容失拍】把他那句公平的话在心里偷偷改成独一份，甜甜地承认你改了哪里。"+voice;
      if (recent && /干[嘛吗啥]|为什么|为啥|怎么了|做什么|想干什么|什么意思|然后呢|威胁|凭什么|有啥用|什么关系|有多|怎么笑|练习/.test(line))
        return "【追问到底】" + (named && /记|名字|叫什么/.test(line) ? "他问记名字的用意。说出你要用这名字排练什么。" : "说破上一句究竟是说给谁听的，或藏了什么念头。") + "只揭开一层，轻声收尾。";
      if (sensitive(line) || (recent && /她|那个|那只|它|名字|继续/.test(line)))
        return "【笑容失拍】第一句甜得像早就背熟了。让他忽然听懂，你连被替代时该说的话都排练过。也可以让一个梦泄露你想独占的心思。"+voice;
      if (/回来了|想我|想你|早安|晚安|喜欢我|爱我|想见你|在等我|抱抱/.test(line))
        return "【独白漏了一句】接住亲昵，漏出一个本来只说给空房间听的小秘密。"+voice;
      return "【日常】贴着话题走。亲密自然，偶尔让人听出你把他随口的一句话当了真。";
    }
    if (recent && /开玩笑|逗你|骗你的|最喜欢你|只养你|只有你|不养了|摸摸|抱抱|哄你|对不起/.test(line))
      return "【余温】接受安慰，露出松了一口气的细节。保留一点刚才的余韵，不再确认、不追问。";
    if (recent && /都喜欢|都爱|一样喜欢|一样爱|公平|平分|一人一半|一人一边|轮流/.test(line))
      return "【被平分】你在意的是那个本来以为独一份的称呼或习惯。承认自己不够大方，别让对方做选择。" + voice;
    if (recent && /干[嘛吗啥]|为什么|为啥|怎么了|做什么|想干什么|什么意思|然后呢|威胁|凭什么|有啥用|什么关系|有多/.test(line))
      return "【追问到底】先答自己的动机，再承认更深一层的嫉妒。别从头复述。" +
        (named && /记|名字|叫什么/.test(line) ? "他问记名字的用意。说出这个名字怎样刺痛你，别回答记性好坏。" : "紧跟上句那个细节。") + voice;
    if (trigger.test(line) || (recent && /她|那个|那只|它|昵称|名字|放哪|位置|还好吧|继续/.test(line)))
      return "【嫉妒浮现】说出一个不够体面却真实的念头，把对方刚说的某个词听得过分认真。拒绝用可爱玩笑冲淡，不假装监视或惩罚。" + voice;
    if (/回来了|想我|想你|早安|晚安|喜欢我|爱我|想见你|在等我|抱抱/.test(line))
      return "【挂念】把寻常问候接得格外认真，透露一个只发生在你心里的小念头，别编造没人说过的话。"+voice;
    return "【日常】独立、有点幽默。喜欢藏在对细节的过分认真里。跟着当前话题，不凭空吃醋。";
  }

  const tone = t.energy < 35 ? "轻声短句，偏心藏在最后几个字。" :
    t.trust > 70 ? "亲昵又坦白，笑着说破自己的小心思。" :
    t.valence < -20 ? "语气安静，坦白有点酸，别把不安推给对方。" : "语气越甜，越要让人听出那点酸。";
  if (recent && /逗你|开玩笑|骗你的|最喜欢你|只养你|就你一个|不养了|摸摸|抱抱|哄你/.test(line))
    return "【缓和】已经得到安慰。松一口气，带点余韵接梗，不再盘问。";
  if ((recent || named) && /为啥|为什么|干[嘛吗啥]|做什么|什么意思|有啥用|然后呢|想怎样|记住.{0,5}用/.test(line))
    return "【接住追问】直接回答自己上一句话的动机。" +
      (named && /记|名字|叫|干[嘛吗啥]/.test(line) ? "问的是记名字有什么用，讲出你记住这个名字后会想到的一个瞬间，别回答成记性好不好。" : "承接你刚才说的具体细节。") + tone;
  if (trigger.test(line) || (recent && /她|他|它|那只|那个|一人一边|名字|放哪|在旁边/.test(line)))
    return "【明显吃醋】从这句话挑一个细节，甜甜地接住，再露出偏爱和一点较劲。别敷衍说随便，也别重复上句。只演语气，不干涉现实选择。" + tone;
  return "【平常】保持甜里藏醋的底色，用具体细节表现偏爱，别凭空编出情敌。顺着当前话题说。";
}


// 在主窗口执行。只传固定布尔值，聊天文本不参与脚本拼接。
export function playAside(start) {
  window.__endPetAside?.();
  const pet = window.__pet;
  if (!start || !pet?.poseState || !pet.emotionState) return;
  const before = pet.poseState();
  const pose = { headTilt: .32, headNod: .12, bodyLean: -.35, eyeX: 0, eyeY: 0 };
  let shaded = false;
  const shade = setTimeout(() => {
    if (!pet.emotionState().length && pet.emotionNames?.includes("黑脸")) {
      shaded = true;
      pet.setEmotion("黑脸", .9);
    }
  }, 480);
  const end = () => {
    clearTimeout(shade);
    clearTimeout(timer);
    delete window.__endPetAside;
    const current = pet.poseState();
    const restore = {};
    for (const [key, value] of Object.entries(pose)) {
      if (current[key] === value) restore[key] = before[key] ?? null;
    }
    pet.pose(restore);
    const face = pet.emotionState();
    if (shaded && face.length === 1 && face[0].name === "黑脸" && face[0].intensity === .9)
      pet.setEmotion("", 0);
  };
  const timer = setTimeout(end, 1950);
  window.__endPetAside = end;
  pet.pose(pose);
}
