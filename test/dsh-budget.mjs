import test from "node:test";
import assert from "node:assert/strict";
import { petSearchProfile } from "../electron/dsh-runner.mjs";

test("DSH 搜索预算独立于对话、标题和原有人设", () => {
  for (const nl of ["\n", "\r\n"]) {
    const base = ["- id: agent-default-model","  config:","    model: deepseek-flash",""].join(nl);
    const result = petSearchProfile(base);
    assert.equal(result, base + ["- id: web-search-deepseek","  config:","    maxTokens: 8192",""].join(nl));
    assert.equal(petSearchProfile(result),result);
  }
});
test("保留模板中显式设置的搜索预算", () => {
  const base = "- id: web-search-deepseek\n  config:\n    maxTokens: 16384\n";
  assert.equal(petSearchProfile(base),base);
});