import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import {
  slugifyHeading,
  collectHeadings,
  buildSlugMaps,
  remapAnchorFragments,
  retargetAnchorFragments,
} from "../src/anchors.js";

// ---------- slugify：与 VitePress 1.x dist 语义对齐 ----------

test("slugifyHeading：CJK 保留、空格转连字符、小写化", () => {
  assert.equal(slugifyHeading("DateTime 字段访问"), "datetime-字段访问");
});

test("slugifyHeading：连续特殊字符折叠为单个连字符、去首尾", () => {
  assert.equal(slugifyHeading("A -- B"), "a-b");
  assert.equal(slugifyHeading("  Hello,  World!  "), "hello-world");
});

test("slugifyHeading：首位数字加下划线前缀", () => {
  assert.equal(slugifyHeading("1. 概述"), "_1-概述");
});

test("slugifyHeading：反引号与强调标记由 slugify 本身剥除（与渲染等价）", () => {
  assert.equal(slugifyHeading("`Box` 类型"), "box-类型");
  assert.equal(slugifyHeading("**Bold** intro"), "bold-intro");
});

// ---------- collectHeadings ----------

test("collectHeadings：围栏内的 # 行不算标题", () => {
  const md = [
    "# Real",
    "",
    "```yx",
    "# not a heading",
    "](#not-a-link)",
    "```",
    "",
    "## Also real",
  ].join("\n");
  assert.deepEqual(collectHeadings(md), ["Real", "Also real"]);
});

test("collectHeadings：链接标题只留文本、行尾闭合井号剥除；反引号保留（slugify 本身剥除，与渲染等价）", () => {
  const md = "## [Guide](./guide.md) ##\n### `Deep` dive";
  assert.deepEqual(collectHeadings(md), ["Guide", "`Deep` dive"]);
  assert.equal(
    slugifyHeading("`Deep` dive"),
    slugifyHeading("Deep dive"),
    "含反引号与渲染文本的 slug 必须相等",
  );
});

// ---------- buildSlugMaps：重名后缀 ----------

test("buildSlugMaps：首个无后缀、重名追加 -1/-2", () => {
  const { index, anchors } = buildSlugMaps(["a", "b", "a", "a"]);
  assert.deepEqual(anchors, ["a", "b", "a-1", "a-2"]);
  assert.equal(index.get("a"), 0);
  assert.equal(index.get("a-1"), 2);
  assert.equal(index.get("a-2"), 3);
  assert.equal(index.get("b"), 1);
});

// ---------- remapAnchorFragments：纯函数核心 ----------

function pagePair(zhHeadings: string[], enHeadings: string[]) {
  const src = buildSlugMaps(zhHeadings.map(slugifyHeading));
  const tgt = buildSlugMaps(enHeadings.map(slugifyHeading));
  return {
    sourceIndex: src.index,
    targetIndex: tgt.index,
    targetAnchors: tgt.anchors,
  };
}

test("remapAnchorFragments：同页与跨页锚按对位改写", () => {
  const page = pagePair(
    ["概览", "快速开始", "字段访问"],
    ["Overview", "Quick Start", "Field Access"],
  );
  const md = [
    "见 [概览](#概览) 与 [另一页](./other.md#快速开始)。",
    "还有 ](./other.md#字段访问) 形态。",
  ].join("\n");
  const r = remapAnchorFragments(md, (p) =>
    p === "./other.md" || p === "" ? page : undefined,
  );
  assert.equal(r.remapped, 3);
  assert.equal(r.unmatched.length, 0);
  assert.ok(r.content.includes("](#overview)"), r.content);
  assert.ok(r.content.includes("](./other.md#quick-start)"), r.content);
  assert.ok(r.content.includes("](./other.md#field-access)"), r.content);
});

test("remapAnchorFragments：围栏内的链接不动", () => {
  const page = pagePair(["概览"], ["Overview"]);
  const md = ["```yx", 'x = "see ](#概览)"', "```", "", "text ](#概览)"].join(
    "\n",
  );
  const r = remapAnchorFragments(md, () => page);
  assert.equal(r.remapped, 1);
  assert.ok(r.content.includes('"see ](#概览)"'), r.content);
});

test("remapAnchorFragments：未匹配片段原样保留并计入 unmatched", () => {
  const page = pagePair(["概览"], ["Overview"]);
  const r = remapAnchorFragments("x ](#不存在)", () => page);
  assert.equal(r.remapped, 0);
  assert.deepEqual(r.unmatched, ["不存在"]);
  assert.ok(r.content.includes("](#不存在)"), r.content);
});

test("remapAnchorFragments：resolvePage 返回 undefined 的链接不动", () => {
  const r = remapAnchorFragments(
    "x ](https://a.example/#top) y ](#z)",
    () => undefined,
  );
  assert.equal(r.content, "x ](https://a.example/#top) y ](#z)");
});

test("remapAnchorFragments：路径未知的链接（resolver undefined）与已是最新的锚不计数", () => {
  const page = pagePair(["概览"], ["Overview"]);
  const md = "x ](#overview) y ](#未知)";
  const r = remapAnchorFragments(md, (p) => (p === "" ? page : undefined));
  assert.equal(r.remapped, 0, "#overview 已经是最新锚——幂等不计数");
  assert.deepEqual(r.unmatched, ["未知"]);
  assert.equal(r.content, md);
});

// ---------- retargetAnchorFragments：全树遍（临时目录） ----------

test("retargetAnchorFragments：跨页锚重写、落盘、标题数目不一致整页跳过", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpi-anchors-"));
  try {
    const zhPage = [
      "# 指南",
      "",
      "## 概览",
      "",
      "见 [详情](./detail.md#字段)。",
    ].join("\n");
    const zhDetail = ["# 详情", "", "## 字段", "", "正文。"].join("\n");
    const enPage = [
      "# Guide",
      "",
      "## Overview",
      "",
      "See [Detail](./detail.md#字段).",
    ].join("\n");
    const enDetail = ["# Detail", "", "## Fields", "", "Body."].join("\n");
    // 漂移页：zh 两个标题、en 只有一个 → 整页跳过
    const zhDrift = ["# D", "", "## A", "", "## B"].join("\n");
    const enDrift = ["# D", "", "## A"].join("\n");
    await fs.outputFile(path.join(root, "zh-src", "page.md"), zhPage);
    await fs.outputFile(
      path.join(root, "zh-src", "detail.md", "..", "detail.md"),
      zhDetail,
    );
    await fs.outputFile(path.join(root, "zh-src", "drift.md"), zhDrift);
    await fs.outputFile(path.join(root, "zh-src", "en", "page.md"), enPage);
    await fs.outputFile(path.join(root, "zh-src", "en", "detail.md"), enDetail);
    await fs.outputFile(path.join(root, "zh-src", "en", "drift.md"), enDrift);

    const r = await retargetAnchorFragments(path.join(root, "zh-src"), "en");
    assert.equal(r.mismatched.length, 1, "漂移页必须上报");
    assert.ok(
      r.mismatched[0]!.replace(/\\/g, "/").endsWith("en/drift.md"),
      r.mismatched.join(","),
    );
    // page.md 的 ./detail.md#字段 → #fields（detail 页对位：字段=1 → Fields=1）
    const after = await fs.readFile(
      path.join(root, "zh-src", "en", "page.md"),
      "utf-8",
    );
    assert.ok(after.includes("./detail.md#fields"), after);
    assert.equal(r.remapped, 1);
    assert.equal(r.filesChanged, 1);
  } finally {
    await fs.remove(root);
  }
});

test("retargetAnchorFragments：重复运行幂等——上轮已改写成 en slug 的锚不误报", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpi-anchors2-"));
  try {
    const zhPage = ["# P", "", "见 [d](./detail.md#字段)。"].join("\n");
    const zhDetail = ["# D", "", "## 字段", "", "x"].join("\n");
    const enPage = ["# P", "", "See [d](./detail.md#字段)."].join("\n");
    const enDetail = ["# D", "", "## Fields", "", "x"].join("\n");
    await fs.outputFile(path.join(root, "src", "page.md"), zhPage);
    await fs.outputFile(path.join(root, "src", "detail.md"), zhDetail);
    await fs.outputFile(path.join(root, "src", "en", "page.md"), enPage);
    await fs.outputFile(path.join(root, "src", "en", "detail.md"), enDetail);

    const first = await retargetAnchorFragments(path.join(root, "src"), "en");
    assert.equal(first.remapped, 1);
    const after1 = await fs.readFile(
      path.join(root, "src", "en", "page.md"),
      "utf-8",
    );
    assert.ok(after1.includes("./detail.md#fields"), after1);

    // 第二轮：page.md 里的锚已是 zh slug 形态吗？——本用例 zh/en 同文，
    // 首轮把 en page 的 #字段 改写成 en detail 对位锚；再跑一遍必须零计数零误报
    const second = await retargetAnchorFragments(path.join(root, "src"), "en");
    assert.equal(second.remapped, 0, "幂等：已是最新锚不计入");
    assert.equal(
      second.unmatched.length,
      0,
      "已改写锚经目标表按位置解析，不误报",
    );
    assert.equal(second.filesChanged, 0);
  } finally {
    await fs.remove(root);
  }
});

test("retargetAnchorFragments：源里已失效的锚（指向已改名标题）只上报不猜", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpi-anchors3-"));
  try {
    // 引用方的锚指向 detail 已改名的旧标题——zh 侧同样失效（修源是源头的事）
    const zhPage = ["# P", "", "见 [d](./detail.md#旧名)。"].join("\n");
    const zhDetail = ["# D", "", "## 新名", "", "x"].join("\n");
    const enPage = ["# P", "", "See [d](./detail.md#旧名)."].join("\n");
    const enDetail = ["# D", "", "## New Name", "", "x"].join("\n");
    await fs.outputFile(path.join(root, "src", "page.md"), zhPage);
    await fs.outputFile(path.join(root, "src", "detail.md"), zhDetail);
    await fs.outputFile(path.join(root, "src", "en", "page.md"), enPage);
    await fs.outputFile(path.join(root, "src", "en", "detail.md"), enDetail);

    const r = await retargetAnchorFragments(path.join(root, "src"), "en");
    assert.equal(r.remapped, 0);
    assert.equal(r.unmatched.length, 1, "旧名两侧都无对应标题 → 上报，不猜");
    const after = await fs.readFile(
      path.join(root, "src", "en", "page.md"),
      "utf-8",
    );
    assert.ok(after.includes("./detail.md#旧名"), after);
  } finally {
    await fs.remove(root);
  }
});
