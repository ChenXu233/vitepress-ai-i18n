import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGlobIgnore } from "../src/utils.js";

test("默认 ignore：目标语言目录 + 固定排除项", () => {
  const ignore = buildGlobIgnore("docs", ["en"]);
  assert.ok(ignore.includes("docs/en/**"), "目标语言目录不能当源再翻");
  assert.ok(ignore.includes("**/node_modules/**"));
  assert.ok(ignore.includes("**/.vitepress/**"));
  assert.equal(ignore.length, 3, "未声明 ignore 时不应有额外项");
});

test("多个目标语言都排除", () => {
  const ignore = buildGlobIgnore("docs", ["en", "ja"]);
  assert.ok(ignore.includes("docs/en/**"));
  assert.ok(ignore.includes("docs/ja/**"));
});

test("用户 ignore：相对 source 的目录补 ** 表示整棵子树", () => {
  const ignore = buildGlobIgnore("docs", ["en"], ["reference/error-code"]);
  assert.ok(ignore.includes("docs/reference/error-code/**"));
});

test("用户 ignore：带 glob 元字符的模式按原样使用", () => {
  const ignore = buildGlobIgnore("docs", ["en"], ["reference/error-code/*.md"]);
  assert.ok(ignore.includes("docs/reference/error-code/*.md"));
  assert.ok(!ignore.includes("docs/reference/error-code/*.md/**"), "不该再补 **");
});

test("用户 ignore：去掉前导 ./ 与尾部 /", () => {
  const ignore = buildGlobIgnore("docs", ["en"], ["./draft/", "  reference/old  "]);
  assert.ok(ignore.includes("docs/draft/**"));
  assert.ok(ignore.includes("docs/reference/old/**"));
});

test("用户 ignore：空串与空白项被丢弃", () => {
  const ignore = buildGlobIgnore("docs", ["en"], ["", "   "]);
  assert.equal(ignore.length, 3);
});

test("用户 ignore：非字符串项被丢弃（配置写错时不崩）", () => {
  const ignore = buildGlobIgnore("docs", ["en"], [null, 42, "ok/**"] as any);
  assert.ok(ignore.includes("docs/ok/**"));
  assert.equal(ignore.length, 4);
});
