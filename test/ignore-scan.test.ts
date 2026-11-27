import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import glob from "fast-glob";
import { buildGlobIgnore } from "../src/utils.js";

/**
 * 扫描层集成测试：真实建一棵源文档树，用与 runGen 相同的 glob 形状扫描，
 * 验证 ignore 声明的子树确实不进待翻译清单（不触网）。
 */
test("ignore 声明的子树不进待翻译清单", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpi-ignore-"));
  try {
    await fs.outputFile(path.join(root, "src", "guide", "start.md"), "# start\n");
    await fs.outputFile(path.join(root, "src", "reference", "error-code", "index.md"), "# gen\n");
    await fs.outputFile(path.join(root, "src", "reference", "error-code", "E0xxx.md"), "# gen\n");
    await fs.outputFile(path.join(root, "src", "reference", "stdlib", "index.md"), "# hand\n");
    await fs.outputFile(path.join(root, "src", "en", "guide", "start.md"), "# translated\n");

    const files = await glob("src/**/*.md", {
      cwd: root,
      ignore: buildGlobIgnore("src", ["en"], ["reference/error-code"]),
    });

    const rel = files.map((f) => f.split(path.sep).join("/")).sort();
    assert.deepEqual(rel, ["src/guide/start.md", "src/reference/stdlib/index.md"]);
    assert.ok(
      !rel.some((f) => f.includes("error-code")),
      "生成页不应进入待翻译清单"
    );
  } finally {
    await fs.remove(root);
  }
});

test("未声明 ignore 时生成页照旧进入清单（不改变既有行为）", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpi-ignore-"));
  try {
    await fs.outputFile(path.join(root, "src", "reference", "error-code", "index.md"), "# gen\n");

    const files = await glob("src/**/*.md", {
      cwd: root,
      ignore: buildGlobIgnore("src", ["en"]),
    });

    assert.deepEqual(
      files.map((f) => f.split(path.sep).join("/")),
      ["src/reference/error-code/index.md"]
    );
  } finally {
    await fs.remove(root);
  }
});
