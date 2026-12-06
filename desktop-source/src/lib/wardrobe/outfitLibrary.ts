/**
 * 全局服装库（`library_*` / `effective_outfit` 的移植，插件 v5.1.0 起 / V6 135 套）。
 *
 * 优先级（用户拍板）：**角色预设 > 服装库 > 随机**。
 *   · 角色启用了自己的预设 → 用它（档位不够就留空，**不拿服装库顶**）；
 *   · 角色没启用 → 用服装库启用中的那一套；
 *   · 服装库也没启用 → 空三元组，随机路径逐字节不变。
 *
 * ⚠️ 插件里 `active / overrides / scene_override` 是**服务端文件状态**；本项目
 *    没有后端，所以这三项存在 `WardrobeUiState.outfitLibrary`（localStorage），
 *    由 `applyLibraryOverlay()` 写进这里的模块状态供引擎读取。
 */
import { outfitItem } from "./characters";
import { anchorOf } from "./outfitStyle";
import { outfitTriplet } from "./outfitTriplet";
import { WardrobeRandom } from "./rng";
import { requireWardrobeData } from "./store";
import type {
  WardrobeOutfitLibrary,
  WardrobeOutfitLibraryCategory,
  WardrobeOutfitLibraryItem,
  WardrobeOutfitLibraryState,
  WardrobeOutfitPoolState,
} from "./types";

export type OutfitTriplet = [string[], string[], Record<string, string>];

/** 池化随机的一次解析结果（`resolve_library_pick()` 的移植，v6.23.0）。 */
export type LibraryPick = {
  on: boolean;
  /** `on` 且 `item` 为 null = 池子没有可用套 → 本次不套用服装（不是回落 active） */
  item: WardrobeOutfitLibraryItem | null;
  why: string;
};

const POOL_DEFAULTS: WardrobeOutfitPoolState = { enabled: false, cats: [], maxLevel: 4, ids: [] };

/** 历史分类 id → 当前 id（插件 `CAT_ALIASES`；未知值原样小写返回）。 */
const CAT_ALIASES: Record<string, string> = { nsfw: "nsfw_outfit" };

let state: WardrobeOutfitLibraryState = {
  active: "",
  overrides: { socks: "", shoes: "" },
  sceneOverride: false,
  pool: { ...POOL_DEFAULTS, cats: [], ids: [] },
  last: "",
};

/** 池化"上次抽到"的落盘回调（面板注册；引擎只负责算出值）。 */
let lastSink: ((id: string) => void) | null = null;

export function defaultLibraryState(): WardrobeOutfitLibraryState {
  const doc = requireWardrobeData("outfitLibrary");
  const meta = doc?._meta ?? {};
  return {
    active: String(meta.active ?? "").trim().toLowerCase(),
    overrides: {
      socks: String(meta.overrides?.socks ?? "").trim().toLowerCase(),
      shoes: String(meta.overrides?.shoes ?? "").trim().toLowerCase(),
    },
    sceneOverride: meta.scene_override === true,
    pool: normalizePool(meta.pool as WardrobeOutfitPoolState | undefined),
    last: "",
  };
}

/** UI 状态 → 引擎模块状态（切换启用 / 袜鞋覆盖 / 场景覆盖后都要调）。 */
export function applyLibraryOverlay(next: WardrobeOutfitLibraryState | null | undefined): void {
  if (!next) return;
  state = {
    active: String(next.active ?? "").trim().toLowerCase(),
    overrides: {
      socks: String(next.overrides?.socks ?? "").trim().toLowerCase(),
      shoes: String(next.overrides?.shoes ?? "").trim().toLowerCase(),
    },
    sceneOverride: next.sceneOverride === true,
    pool: normalizePool(next.pool),
    last: String(next.last ?? "").trim().toLowerCase(),
  };
}

export function libraryState(): WardrobeOutfitLibraryState {
  return state;
}

export function libraryDoc(): WardrobeOutfitLibrary | null {
  return requireWardrobeData("outfitLibrary");
}

export function libraryCategories(): WardrobeOutfitLibraryCategory[] {
  return libraryDoc()?._meta?.categories ?? [];
}

export function libraryItems(): WardrobeOutfitLibraryItem[] {
  return libraryDoc()?.outfits ?? [];
}

/** 启用中的那一套；没启用 / id 对不上 → null。 */
export function libraryActiveItem(): WardrobeOutfitLibraryItem | null {
  const active = String(state.active ?? "").trim().toLowerCase();
  if (!active) return null;
  return libraryItems().find((item) => String(item.id ?? "").toLowerCase() === active) ?? null;
}

// 袜子 / 鞋子的判定词根 —— 覆盖时必须同时从 extras 剔除，否则正文里两双袜子
const SOCK_WORDS = [
  "thighhigh",
  "pantyhose",
  "sock",
  "stocking",
  "garter",
  "tights",
  "barefoot",
  "leg warmer",
  "kneehigh",
];
const SHOE_WORDS = [
  "heel",
  "boot",
  "shoe",
  "loafer",
  "sneaker",
  "sandal",
  "mary jane",
  "slipper",
  "geta",
  "uwabaki",
  "bare feet",
  "barefoot",
];

/** 这个标签属于 socks / shoes / 都不是。 */
export function tagClass(tag: string): "" | "socks" | "shoes" {
  const t = String(tag ?? "").trim().toLowerCase();
  if (!t) return "";
  if (SOCK_WORDS.some((w) => t.includes(w))) return "socks";
  if (SHOE_WORDS.some((w) => t.includes(w))) return "shoes";
  return "";
}

export function libraryOverrides(): { socks: string; shoes: string } {
  return { socks: state.overrides.socks, shoes: state.overrides.shoes };
}

export function librarySceneOverride(): boolean {
  return state.sceneOverride;
}

/* ------------------------------------------------------------------ *
 * v6.23.0：池化随机（`library_pool` / `resolve_library_pick` 的移植）
 * ------------------------------------------------------------------ */

/** 把历史分类 id 归一到当前 id；未知值原样小写返回。 */
export function normalizeCat(value: unknown): string {
  const c = String(value ?? "").trim().toLowerCase();
  return CAT_ALIASES[c] ?? c;
}

/** `_meta.pool` 的规整视图。缺键 / 脏数据一律回落默认值（旧文件零迁移）。 */
export function normalizePool(raw: WardrobeOutfitPoolState | null | undefined): WardrobeOutfitPoolState {
  if (!raw || typeof raw !== "object") return { ...POOL_DEFAULTS, cats: [], ids: [] };
  const cats: string[] = [];
  for (const value of raw.cats ?? []) {
    const cat = normalizeCat(value);
    if (cat && !cats.includes(cat)) cats.push(cat);
  }
  const ids: string[] = [];
  for (const value of raw.ids ?? []) {
    const id = String(value ?? "").trim().toLowerCase();
    if (id && !ids.includes(id)) ids.push(id);
  }
  const rawCap = Number(raw.maxLevel ?? 4);
  const cap = Number.isFinite(rawCap) ? Math.trunc(rawCap) : 4;
  return { enabled: raw.enabled === true, cats, maxLevel: Math.max(0, Math.min(4, cap)), ids };
}

/** 当前池子配置（引擎读取的唯一入口）。 */
export function libraryPool(): WardrobeOutfitPoolState {
  return normalizePool(state.pool);
}

/** 上一轮池化抽到的套 id（面板「上次抽到：XX」）。 */
export function libraryPoolLast(): string {
  return String(state.last ?? "").trim().toLowerCase();
}

/**
 * 注册"上次抽到"的落盘回调 —— 本项目没有后端，`_last` 存在 localStorage，
 * 引擎算出值以后交给 UI 层去持久化（插件里是 `set_library_pool_last()` 写小文件）。
 */
export function setLibraryPoolLastHook(fn: ((id: string) => void) | null): void {
  lastSink = fn;
}

/** 记下这一轮抽到的套。值没变就不通知（避免每张图都写一次盘）。 */
export function setLibraryPoolLast(outfitId: unknown): string {
  const id = String(outfitId ?? "").trim().toLowerCase();
  if (!id) return "";
  if (libraryPoolLast() === id) return id;
  state.last = id;
  try {
    lastSink?.(id);
  } catch {
    // 展示用信息：写盘失败不能毁掉一次出图
  }
  return id;
}

/** 泳装判定词根（`_SWIM_TAG_WORDS`）—— 锚点不是泳装时整套剔除。 */
const SWIM_TAG_WORDS = ["bikini", "swimsuit", "one-piece", "swim brief", "monokini"];

export function isSwimSuit(item: WardrobeOutfitLibraryItem | null | undefined): boolean {
  const blob = (item?.tags ?? []).map((x) => String(x ?? "").toLowerCase()).join(" ");
  return SWIM_TAG_WORDS.some((w) => blob.includes(w));
}

/** 当前锚点不是泳装 → 池子里剔除整套泳装（`st` 空 / 异常按非泳装，保守）。 */
function poolAnchorNotSwim(
  st: Record<string, unknown> | null | undefined,
  outfitStyle: string,
): boolean {
  try {
    return anchorOf((st ?? {}) as Record<string, unknown>, outfitStyle)[0] !== "swim";
  } catch {
    return true;
  }
}

/**
 * 池化随机落点（`resolve_library_pick()` 的移植）。
 *
 * ⚠️ 必须在**所有字段抽完之后**调用：`anchor_of()` 要的是已落定的 place 与
 *    n_canon，否则泳装剔除按随机 place 算（v6.16.0 的坑）。
 * ⚠️ `seed >= 0` 时必须可复现 —— 插件用的是 `random.Random(seed)` 的**独立**
 *    实例（不消耗主序列），所以这里也新建一个 `WardrobeRandom(seed)`。
 */
export function resolveLibraryPick(
  lv: number,
  seed: number | undefined,
  st: Record<string, unknown> | null | undefined,
  outfitStyle = "随机",
): LibraryPick {
  const pool = libraryPool();
  if (!pool.enabled) return { on: false, item: null, why: "" };
  const cap = pool.maxLevel;
  const top = Math.min(Number(lv), cap);
  const dropSwim = poolAnchorNotSwim(st, outfitStyle);
  const cand = libraryItems().filter((item) => {
    if ((Number(item.level ?? 0) || 0) > top) return false;
    const id = String(item.id ?? "").toLowerCase();
    if (pool.ids.length) return pool.ids.includes(id);
    if (pool.cats.length) return pool.cats.includes(normalizeCat(item.cat));
    return true;
  }).filter((item) => !(dropSwim && isSwimSuit(item)));
  if (!cand.length) {
    return {
      on: true,
      item: null,
      why:
        `服装池：该档位/分类无可用套（lv=${Math.trunc(Number(lv))} cap=${cap}）→ 本次不套用服装` +
        (dropSwim ? "；已剔除泳装套（当前锚点非泳装）" : ""),
    };
  }
  const rng = seed !== undefined && seed >= 0 ? new WardrobeRandom(Math.trunc(seed)) : new WardrobeRandom();
  const item = cand[rng.randrange(cand.length)];
  return {
    on: true,
    item,
    why: `服装池 ${cand.length} 套 → 本次抽到「${item.zh || item.id}」`,
  };
}


/**
 * 把用户指定的袜子 / 鞋子盖到服装库那套上：① 从 extras 剔同类 ② 加进 drops
 * ③ 在 sets 写死。换鞋还要连 `n_shoes_keep` 一起清（"高潮后保留哪双鞋"）。
 */
export function applyLibraryOverrides(
  extras: string[],
  drops: string[],
  sets: Record<string, string>,
): OutfitTriplet {
  const ov = libraryOverrides();
  if (!ov.socks && !ov.shoes) return [extras, drops, sets];
  const nextExtras = [...extras];
  const nextDrops = [...drops];
  const nextSets = { ...sets };
  for (const key of ["socks", "shoes"] as const) {
    const value = String(ov[key] ?? "").trim().toLowerCase();
    if (!value) continue;
    for (let i = nextExtras.length - 1; i >= 0; i -= 1) {
      if (tagClass(nextExtras[i]) === key) nextExtras.splice(i, 1);
    }
    if (!nextDrops.includes(key)) nextDrops.push(key);
    nextSets[key] = value;
    if (key === "shoes") {
      if (!nextDrops.includes("n_shoes_keep")) nextDrops.push("n_shoes_keep");
      delete nextSets.n_shoes_keep;
    }
  }
  return [nextExtras, nextDrops, nextSets];
}

/** 服装库启用中的那一套 → 三元组；档位不够时**整套不生效**（也不许只盖袜鞋）。 */
export function libraryOutfit(
  lv = 99,
  /** `undefined` = 用启用中的那套；`null` = 池子明确说"本次不套用" */
  item: WardrobeOutfitLibraryItem | null | undefined = undefined,
): OutfitTriplet {
  const chosen = item === undefined ? libraryActiveItem() : item;
  const tri = outfitTriplet(chosen, lv);
  if (!tri[0].length && !tri[1].length) return tri;
  return applyLibraryOverrides(tri[0], tri[1], tri[2]);
}

/**
 * 「这个角色现在穿什么」——角色预设优先，服装库兜底。
 *
 * 判据是 `outfitItem()` **有没有启用**，不是三元组空不空：角色启用了 L3 套装、
 * 当前 SFW 档时三元组也是空，若拿"空"去判兜底就会悄悄换成服装库那一套。
 *
 * `sceneHasOutfit` = 本轮场景**实际写入**了衣物字段。此时若「覆盖场景推荐服装」
 * 关闭（默认），服装库整套让路（含袜鞋覆盖），让场景推荐服装原样生效。
 *
 * `pick` = 池化随机的一次解析结果（v6.23.0）：`pick.on` 时**只**用池子抽到的
 * 那套（`item` 为 null = 整套让路），不再回落 active —— 否则"池子抽到 A、正文
 * 穿 B"。
 */
export function effectiveOutfit(
  roleTrigger: string,
  lv = 99,
  sceneHasOutfit = false,
  pick: LibraryPick | null = null,
): OutfitTriplet {
  const item = outfitItem(roleTrigger);
  if (item) return outfitTriplet(item, lv);
  if (pick && pick.on) return libraryOutfit(lv, pick.item ?? null);
  if (sceneHasOutfit && !librarySceneOverride()) return [[], [], {}];
  return libraryOutfit(lv);
}
