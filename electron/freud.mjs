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
