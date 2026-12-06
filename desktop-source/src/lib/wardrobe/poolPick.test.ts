/**
 * v6.23.0 服装库池化随机（`resolve_library_pick` / `library_pool` / `_last` 的移植）。
 *
 * 三条必须守住的语义：
 *   ① 池子关 → 完全走旧路径（`on: false`，零漂移）；
 *   ② 锚点不是泳装 → 整套泳装剔除，候选被剔空时**让路**而不是回落 active；
 *   ③ `seed >= 0` 必须可复现（独立 rng，不消耗主序列）。
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { draw } from "./draw";
import {
  applyLibraryOverlay,
  effectiveOutfit,
  libraryItems,
  libraryPool,
  libraryPoolLast,
  normalizePool,
  resolveLibraryPick,
  setLibraryPoolLast,
  setLibraryPoolLastHook,
} from "./outfitLibrary";
import { primeWardrobeData } from "./testData";
import type { WardrobeOutfitLibraryState } from "./types";

beforeAll(() => primeWardrobeData());

const OFF: WardrobeOutfitLibraryState = {
  active: "",
  overrides: { socks: "", shoes: "" },
  sceneOverride: false,
};

afterEach(() => {
  applyLibraryOverlay(OFF);
  setLibraryPoolLastHook(null);
});

const itemById = (id: string) => libraryItems().find((item) => item.id === id)!;

describe("pool 规整（normalizePool）", () => {
  it("缺键 / 脏数据回落默认值（关闭、不限分类、上限 4）", () => {
    expect(normalizePool(undefined)).toEqual({ enabled: false, cats: [], maxLevel: 4, ids: [] });
  });

  it("分类归一（nsfw → nsfw_outfit）去重、档位 clamp 0–4", () => {
    const pool = normalizePool({ enabled: true, cats: ["NSFW", "nsfw_outfit", "swim"], maxLevel: 9, ids: [" A ", "a", ""] });
    expect(pool.cats).toEqual(["nsfw_outfit", "swim"]);
    expect(pool.maxLevel).toBe(4);
    expect(pool.ids).toEqual(["a"]);
    expect(normalizePool({ enabled: false, cats: [], maxLevel: -3, ids: [] }).maxLevel).toBe(0);
  });
});

describe("resolveLibraryPick", () => {
  it("池子关 → on:false（旧路径，零漂移）", () => {
    expect(resolveLibraryPick(4, 7, {}, "随机")).toEqual({ on: false, item: null, why: "" });
  });

  it("显式 ids → 只在这些里抽，且同 seed 可复现", () => {
    applyLibraryOverlay({ ...OFF, pool: { enabled: true, cats: [], maxLevel: 4, ids: ["ol_knit_pleated", "ol_hoodie_shorts"] } });
    const a = resolveLibraryPick(4, 12345, { place: "street" }, "随机");
    const b = resolveLibraryPick(4, 12345, { place: "street" }, "随机");
    expect(a.on).toBe(true);
    expect(["ol_knit_pleated", "ol_hoodie_shorts"]).toContain(a.item?.id);
    expect(b.item?.id).toBe(a.item?.id);
    expect(a.why).toContain("服装池 2 套");
  });

  it("档位闸门：maxLevel=1 时 L4 只从 ≤1 的套里抽", () => {
    applyLibraryOverlay({ ...OFF, pool: { enabled: true, cats: ["casual"], maxLevel: 1, ids: [] } });
    for (const seed of [0, 1, 2, 3, 4, 5]) {
      const picked = resolveLibraryPick(4, seed, { place: "street" }, "随机");
      expect(picked.on).toBe(true);
      expect(Number(picked.item?.level ?? 0)).toBeLessThanOrEqual(1);
      expect(picked.item?.cat).toBe("casual");
    }
  });

  it("非泳装锚点剔除整套泳装；池子只剩泳装时让路（item 为 null，不回落 active）", () => {
    // ⚠️ 泳装分类里混着「非泳装标签」的套（`sw_lingerie_white` 是白蕾丝内衣）——
    // 插件也按**标签词**判定（`_is_swim_suit`），所以这里只断"泳装词不会出现"。
    applyLibraryOverlay({ ...OFF, active: "ol_knit_pleated", pool: { enabled: true, cats: ["swim"], maxLevel: 4, ids: [] } });
    for (const seed of [0, 3, 9, 27]) {
      const dry = resolveLibraryPick(4, seed, { place: "street" }, "随机");
      expect(dry.on).toBe(true);
      const tags = (dry.item?.tags ?? []).join(" ").toLowerCase();
      expect(dry.item).not.toBeNull();
      expect(tags).not.toMatch(/bikini|swimsuit|one-piece|swim brief|monokini/);
    }
    // 池子只剩真泳装 → 整套让路
    applyLibraryOverlay({ ...OFF, active: "ol_knit_pleated", pool: { enabled: true, cats: [], maxLevel: 4, ids: ["sw_bikini_black", "sw_onepiece"] } });
    const dry = resolveLibraryPick(4, 9, { place: "street" }, "随机");
    expect(dry.on).toBe(true);
    expect(dry.item).toBeNull();
    expect(dry.why).toContain("已剔除泳装套");
    // 泳装锚点（beach）→ 保留泳装
    const wet = resolveLibraryPick(4, 9, { place: "beach" }, "随机");
    expect(wet.item?.cat).toBe("swim");
  });

  it("池子配置经 applyLibraryOverlay 进入模块状态", () => {
    applyLibraryOverlay({ ...OFF, pool: { enabled: true, cats: ["SWIM"], maxLevel: 2, ids: [] } });
    expect(libraryPool()).toMatchObject({ enabled: true, cats: ["swim"], maxLevel: 2 });
  });
});

describe("effectiveOutfit 的 pick 透传", () => {
  it("pick.on + item=null → 空三元组（不回落启用中的那套）", () => {
    applyLibraryOverlay({ ...OFF, active: "ol_knit_pleated" });
    expect(effectiveOutfit("hatsune miku, vocaloid", 4, false, { on: true, item: null, why: "" })).toEqual([[], [], {}]);
  });

  it("pick.on + item → 用抽到的那套（而不是 active）", () => {
    applyLibraryOverlay({ ...OFF, active: "ol_knit_pleated" });
    const [extras] = effectiveOutfit("hatsune miku, vocaloid", 4, false, {
      on: true,
      item: itemById("ol_hoodie_shorts"),
      why: "",
    });
    expect(extras).toContain("grey oversized hoodie");
    expect(extras).not.toContain("white off-shoulder sweater");
  });
});

describe("_last 展示值", () => {
  it("只通知一次；值没变不重复通知", () => {
    const seen: string[] = [];
    setLibraryPoolLastHook((id) => seen.push(id));
    expect(setLibraryPoolLast("OL_Knit_Pleated")).toBe("ol_knit_pleated");
    expect(setLibraryPoolLast("ol_knit_pleated")).toBe("ol_knit_pleated");
    expect(seen).toEqual(["ol_knit_pleated"]);
    expect(libraryPoolLast()).toBe("ol_knit_pleated");
  });
});

describe("抽出层：池子开启时才出「服装池」报告", () => {
  it("开启 + 显式 ids → 本轮抽到那套并写进 state._lib_pick", () => {
    applyLibraryOverlay({ ...OFF, pool: { enabled: true, cats: [], maxLevel: 4, ids: ["ol_knit_pleated"] } });
    const res = draw({ seed: 20261206, level: "suggestive" });
    const picked = res.state._lib_pick as { on: boolean; item: { id: string } } | undefined;
    expect(picked?.on).toBe(true);
    expect(picked?.item.id).toBe("ol_knit_pleated");
    expect(res.notes.some((n) => n.includes("服装池 1 套 → 本次抽到「"))).toBe(true);
  });

  it("关闭时报告里没有「服装池」字样（旧行为零漂移）", () => {
    const res = draw({ seed: 20261206, level: "suggestive" });
    expect(res.state._lib_pick).toBeUndefined();
    expect(res.notes.some((n) => n.includes("服装池"))).toBe(false);
  });
});
