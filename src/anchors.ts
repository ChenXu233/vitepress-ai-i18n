/**
 * 锚点跨语言重映射。
 *
 * 翻译产物里的行内链接被提示词约束为逐字复制（保证路径不被 AI 破坏），
 * 于是 `#锚` 片段仍指向**源语言**标题的 slug，对目标语言页面悬空——目标页
 * 标题已被翻译。本模块在全部翻译产物落盘后做一次**全树后处理**：把产物页
 * 里每个链接的锚片段，在「源页标题 slug → 标题序号」表里定位，按两侧标题
 * 的位置对位改写为目标语言标题的 slug。
 *
 * 为什么是全树、且每次 gen 都跑：gen 按源文件 hash 缓存跳过未变更文件，
 * 跨页锚（A 页的锚 → B 页标题改名）在 A 未变时不会被逐文件路径重新处理。
 *
 * slug 算法与 VitePress 1.x dist 产物逐字对齐（NFKD → 去组合符/控制符 →
 * 特殊字符转连字符 → 折叠 → 去首尾连字符 → 首位数字加 `_` → 小写）；同名
 * 标题的去重后缀按 markdown-it-anchor 语义（首个无后缀，其后 -1/-2…）。
 *
 * 标题对位：源页与产物页的标题按**顺序位置**配对（翻译提示词要求保持
 * Markdown 结构）；两侧数目不一致视为翻译结构漂移嫌疑，该页整页跳过并上报，
 * 不猜。匹配不到源标题的锚片段原样保留并计入清单——它可能是显式 HTML 锚
 * （本就该逐字复制）或真坏链，只报告，不猜。
 *
 * 幂等：bot 每次推送都重跑 gen，上一轮已改写成目标语言 slug 的锚靠「目标页
 * slug 表」按位置重新解析（见 remapAnchorFragments），重复运行零误报。
 *
 * 已知不处理面（有意为之，原样保留）：根相对路径（`/a/b#frag`）在多语言
 * 站点里指向默认语言页面，锚必须与那个页面的语言保持一致，这里不重写；
 * 逃出目标树的外部页面没有对位资料，不重写。
 */
import glob from "fast-glob";
import fs from "fs-extra";
import path from "path";

/** VitePress 1.x 默认 slugify 的三段正则（逐字取自 dist 产物）。 */
const rCombining = /[\u0300-\u036F]/g;
const rControl = /[\u0000-\u001f]/g;
const rSpecial = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'<>,.?/]+/g;

/** VitePress 1.x 默认 slugify。 */
export function slugifyHeading(text: string): string {
  return text
    .normalize("NFKD")
    .replace(rCombining, "")
    .replace(rControl, "")
    .replace(rSpecial, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^(\d)/, "_$1")
    .toLowerCase();
}

/** 行内链接（带锚片段）：路径可为空串（同页锚 `](#frag)`）。 */
const FRAGMENT_LINK_RE = /\]\(([^)\s]*)(#[^)\s]+)\)/g;

/** 围栏状态：开栏字符与长度（关闭围栏须同字符且不短于开栏）。 */
interface Fence {
  char: string;
  len: number;
}

/** 不在围栏代码块内的行号集合（CommonMark：开栏允许 ≤3 空格缩进）。 */
function nonFencedLines(lines: string[]): Set<number> {
  const keep = new Set<number>();
  let fence: Fence | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len)
        fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
      continue;
    }
    keep.add(i);
  }
  return keep;
}

/**
 * 标题行 → 参与入 slug 的文本。链接只留文本、HTML 标签剥除——这两类在渲染
 * 产物里确实消失；反引号与强调标记**不剥**：slugify 本就把它们当特殊字符
 * 去掉，剥与不剥对 slug 等价（少一层猜测）。
 */
function headingText(raw: string): string {
  return raw
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim();
}

/** 收集页面标题文本（围栏外；`#`~`######`；兼容行尾闭合井号）。 */
export function collectHeadings(md: string): string[] {
  const lines = md.split("\n");
  const keep = nonFencedLines(lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!keep.has(i)) continue;
    const m = lines[i]!.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+\s*)?$/);
    if (m && m[1]!.trim() !== "") out.push(headingText(m[1]!));
  }
  return out;
}

/**
 * slug 序列 → 定位资料：`index`（slug → 序号，供查锚）与 `anchors`（每个
 * 序号最终该用的锚，含重名后缀，供改写）。重名按 markdown-it-anchor 语义：
 * 首个无后缀，其后 -1、-2……
 */
export function buildSlugMaps(slugs: string[]): {
  index: Map<string, number>;
  anchors: string[];
} {
  const index = new Map<string, number>();
  const anchors: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < slugs.length; i++) {
    const base = slugs[i]!;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const anchor = n === 0 ? base : `${base}-${n}`;
    index.set(anchor, i);
    anchors.push(anchor);
  }
  return { index, anchors };
}

/** 一页的锚定位资料：源页 slug → 序号；目标页 slug → 序号；目标页各序号的最终锚。 */
export interface AnchorPageInfo {
  sourceIndex: Map<string, number>;
  targetIndex: Map<string, number>;
  targetAnchors: string[];
}

/**
 * 对正文重写锚片段。resolvePage 按链接路径给出目标页的对位资料；返回
 * undefined 表示该链接不处理（外部页 / 无源文件 / 无标题资料）。
 *
 * 片段解析顺序：先查**源页 slug 表**（作者对着源语言写的锚），miss 再查
 * **目标页 slug 表**（上一轮重映射的产物，或作者对着译文写的锚）——这一步
 * 让遍**幂等**：bot 每次推送都重跑 gen，已改写成 en slug 的锚按位置重新
 * 落到当前锚上，不误报 unmatched。两表都 miss 才计 unmatched。改写结果与
 * 原文相同（已是最新锚）不计入 remapped。
 */
export function remapAnchorFragments(
  md: string,
  resolvePage: (linkPath: string) => AnchorPageInfo | undefined,
): { content: string; remapped: number; unmatched: string[] } {
  const lines = md.split("\n");
  const keep = nonFencedLines(lines);
  let remapped = 0;
  const unmatched: string[] = [];
  const content = lines
    .map((line, i) => {
      if (!keep.has(i)) return line;
      return line.replace(
        FRAGMENT_LINK_RE,
        (match, linkPath: string, frag: string) => {
          const page = resolvePage(linkPath);
          if (!page) return match;
          const raw = frag.slice(1);
          let hit = page.sourceIndex.get(raw) ?? page.targetIndex.get(raw);
          if (hit === undefined && raw.includes("%")) {
            // 源里也可能写百分号编码形态；解码后再查一次
            try {
              const decoded = decodeURIComponent(raw);
              hit =
                page.sourceIndex.get(decoded) ?? page.targetIndex.get(decoded);
            } catch {
              /* 非法编码：按未匹配处理 */
            }
          }
          if (hit === undefined) {
            unmatched.push(raw);
            return match;
          }
          const next = `](${linkPath}#${page.targetAnchors[hit]})`;
          if (next === match) return match; // 已是最新锚：幂等，不计数
          remapped++;
          return next;
        },
      );
    })
    .join("\n");
  return { content, remapped, unmatched };
}

export interface AnchorRemapOutcome {
  filesChanged: number;
  remapped: number;
  /** 未匹配到源标题的锚（可能是显式 HTML 锚或坏链）——只报告。 */
  unmatched: { file: string; fragment: string }[];
  /** 源/产物标题数目不一致（翻译结构漂移嫌疑）而整页跳过的文件。 */
  mismatched: string[];
}

/** 一页标题对位资料的加载结果。 */
type PageLoad =
  | { kind: "ok"; info: AnchorPageInfo }
  | { kind: "no-source" }
  | { kind: "mismatch" };

/**
 * 全树遍：对 `sourceDir/<target>/**.md` 逐页重写锚片段。页资料（两侧标题
 * 对位）**先全量加载**——标题数目不一致（翻译漂移）要对全部页普查上报，
 * 不只查被引用到的页；资料进缓存后重写阶段纯内存同步执行。
 */
export async function retargetAnchorFragments(
  sourceDir: string,
  target: string,
): Promise<AnchorRemapOutcome> {
  const srcRoot = path.resolve(sourceDir);
  const tgtRoot = path.join(srcRoot, target);
  // glob 在 Windows 返回正斜杠路径；页缓存与 resolveEnTarget 的键统一走
  // path.resolve 规范形（反斜杠），否则缓存全 miss
  const files = (await glob(`${tgtRoot.replace(/\\/g, "/")}/**/*.md`)).map(
    (f) => path.resolve(f),
  );
  const outcome: AnchorRemapOutcome = {
    filesChanged: 0,
    remapped: 0,
    unmatched: [],
    mismatched: [],
  };
  const pageCache = new Map<string, PageLoad>();

  const loadPage = async (enFile: string): Promise<PageLoad> => {
    const cached = pageCache.get(enFile);
    if (cached) return cached;
    let result: PageLoad;
    const zhFile = path.join(srcRoot, path.relative(tgtRoot, enFile));
    if (!(await fs.pathExists(zhFile))) {
      result = { kind: "no-source" };
    } else {
      const zhHeadings = collectHeadings(await fs.readFile(zhFile, "utf-8"));
      const tgtHeadings = collectHeadings(await fs.readFile(enFile, "utf-8"));
      if (zhHeadings.length !== tgtHeadings.length) {
        result = { kind: "mismatch" };
        outcome.mismatched.push(enFile);
      } else {
        const source = buildSlugMaps(zhHeadings.map(slugifyHeading));
        const target = buildSlugMaps(tgtHeadings.map(slugifyHeading));
        result = {
          kind: "ok",
          info: {
            sourceIndex: source.index,
            targetIndex: target.index,
            targetAnchors: target.anchors,
          },
        };
      }
    }
    pageCache.set(enFile, result);
    return result;
  };

  // 全量加载（漂移普查对全部页生效），重写阶段纯内存
  for (const file of files) await loadPage(file);

  for (const file of files) {
    const content = await fs.readFile(file, "utf-8");
    const resolver = (linkPath: string): AnchorPageInfo | undefined => {
      const enTarget = resolveEnTarget(file, linkPath, tgtRoot);
      if (!enTarget) return undefined;
      const loaded = pageCache.get(enTarget);
      return loaded && loaded.kind === "ok" ? loaded.info : undefined;
    };
    const {
      content: next,
      remapped,
      unmatched,
    } = remapAnchorFragments(content, resolver);
    outcome.remapped += remapped;
    for (const fragment of unmatched)
      outcome.unmatched.push({ file, fragment });
    if (next !== content) {
      await fs.writeFile(file, next);
      outcome.filesChanged++;
    }
  }
  return outcome;
}

/**
 * 链接路径 → 目标语言树内的产物文件。同页锚（空路径）返回链接所在文件；
 * 相对路径从链接所在目录解析；**根相对路径（`/a/b`）有意不处理**——多语言
 * 站点里它指向默认语言页面，锚须与那个页面的语言一致；非 .md 目标与逃出
 * 目标树的外部页面没有对位资料，同样返回 null。
 */
function resolveEnTarget(
  fromFile: string,
  linkPath: string,
  tgtRoot: string,
): string | null {
  if (linkPath === "") return fromFile;
  if (linkPath.startsWith("/")) return null;
  const cleaned = linkPath.split("#")[0]!;
  const resolved = path.resolve(path.dirname(fromFile), cleaned);
  if (!resolved.toLowerCase().endsWith(".md")) return null;
  const rel = path.relative(tgtRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}
