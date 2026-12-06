/**
 * v6.30.0「官方服装预设最高权重」的定点回归。
 *
 * 口径：官方预设启用后，场景自带的推荐服装一律失效；两种例外让路 ——
 *   ① 场景点名裸体（`stateIsNude()`）；
 *   ② 场景主体就是那块布料（`sceneClothingIsSubject()`：换装 / 丝袜 / 鞋跟特写…）。
 * 预设赢下时还要把场景文本里的服装描述一并清掉，否则正文里两套衣服打架。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { outfitRec } from "./characters";
import { draw } from "./draw";
import { applyOutfitOverlay } from "./outfits";
import {
  GARMENT_SUBJECT_SCENES,
  NUDE_STATES,
  mentionsClothing,
  sceneClothingIsSubject,
  stateIsNude,
  stripSceneClothing,
} from "./sceneClothing";
import { primeWardrobeData } from "./testData";

beforeAll(() => primeWardrobeData());

/** 甘雨的官方那套（角 / 黑手套 / 弓）。上游把多套角色的 enabled 清空了，
 *  所以测试里显式启用，用完还原。 */
function withGanyuDefault<T>(body: () => T): T {
  const rec = outfitRec("ganyu, genshin impact");
  applyOutfitOverlay({
    version: 1,
    roles: { "ganyu_(genshin_impact)": { enabled: "default", list: rec.list ?? [] } },
  });
  try {
    return body();
  } finally {
    applyOutfitOverlay(null);
  }
}

/** 面板显式套用一个场景（与 pickPool 的 forced.n_canon 同一个入口）。 */
function sceneWeights(id: string) {
  return {
    sections: {},
    fields: { n_canon: 3 },
    options: { n_canon: { [id]: 3 } },
  };
}

describe("V6.30：裸体与「衣服是主体」的判据", () => {
  it("四个裸体档才算不穿，半脱不算", () => {
    expect(NUDE_STATES.size).toBe(4);
    for (const value of NUDE_STATES) expect(stateIsNude({ n_state: value })).toBe(true);
    expect(stateIsNude({ n_state: "partially undressed" })).toBe(false);
    expect(stateIsNude({ n_state: "Completely Nude" })).toBe(true);
    expect(stateIsNude({})).toBe(false);
    expect(stateIsNude(null)).toBe(false);
  });

  it("白名单 / sc_sock_ 前缀 / near 组三类场景都算「衣服是主体」", () => {
    expect(GARMENT_SUBJECT_SCENES.has("sc_changing_room")).toBe(true);
    expect(sceneClothingIsSubject("sc_changing_room")).toBe(true);
    expect(sceneClothingIsSubject("sc_sock_change_legup")).toBe(true);
    // 前缀规则：不在白名单里的丝袜场景也命中
    expect(sceneClothingIsSubject("sc_sock_whatever_new")).toBe(true);
    // near 组（特写）整体命中
    expect(sceneClothingIsSubject("sc_near_foot_heel")).toBe(true);
    expect(sceneClothingIsSubject("sc_under_shower")).toBe(false);
    expect(sceneClothingIsSubject("")).toBe(false);
    expect(sceneClothingIsSubject(null)).toBe(false);
  });

  it("服装词只看词边界（shorts 不能命中 short hair）", () => {
    expect(mentionsClothing("black shorts")).toBe(true);
    expect(mentionsClothing("short hair")).toBe(false);
    expect(mentionsClothing("bath towel")).toBe(true);
    expect(mentionsClothing("(swimsuit")).toBe(true);
    expect(mentionsClothing("steam, tiles")).toBe(false);
    expect(mentionsClothing("")).toBe(false);
  });
});

describe("V6.30：清掉场景文本里的服装描述", () => {
  it("n_extra 逐项清、scene_nl 逐句清，改过的句子登记 _nl_dynamic", () => {
    const state: Record<string, unknown> = {
      n_extra: "steam, tiles, bath towel, wet hair",
      _scene_nl: "She stands under the water. The bath towel slips down. Steam fills the room.",
    };
    const removed = stripSceneClothing(state);
    expect(state.n_extra).toBe("steam, tiles, wet hair");
    expect(String(state._scene_nl)).toBe("She stands under the water. Steam fills the room.");
    expect(removed).toContain("bath towel");
    expect(removed).toContain("场景句");
    const dynamic = state._nl_dynamic as Set<string>;
    expect(dynamic.has("she stands under the water. steam fills the room.")).toBe(true);
  });

  it("没有服装词时原样不动", () => {
    const state: Record<string, unknown> = { n_extra: "steam, tiles" };
    expect(stripSceneClothing(state)).toEqual([]);
    expect(state.n_extra).toBe("steam, tiles");
  });
});

describe("V6.30：抽取链路里的让路与压过", () => {
  it("推荐服装场景 → 官方预设赢下，场景文本里的浴巾被清掉", () => {
    const result = withGanyuDefault(() =>
      draw({
        level: "explicit",
        seed: 7,
        weights: sceneWeights("sc_under_shower"),
        selectedRoles: ["ganyu, genshin impact"],
      }),
    );
    expect(result.state.n_canon).toBe("sc_under_shower");
    expect(String(result.state._outfit_tags ?? "")).toContain("goat horns");
    expect(result.text).not.toContain("bath towel");
    expect(result.notes.join(" ")).toContain("官方预设压过场景推荐服装");
  });

  it("点名裸体的场景 → 官方预设让路", () => {
    const result = withGanyuDefault(() =>
      draw({
        level: "explicit",
        seed: 7,
        weights: sceneWeights("sc_ccc_afterglow"),
        selectedRoles: ["ganyu, genshin impact"],
      }),
    );
    // 场景写死 completely nude，后面档位/密度重试可能改成 bottomless —— 都算裸
    expect(NUDE_STATES.has(String(result.state.n_state ?? ""))).toBe(true);
    expect(result.notes.join(" ")).toContain("角色服装预设让路");
    // 预设标签（goat horns 也可能是 char_feat 的固定特征，只能看 _outfit_tags）
    expect(result.state._outfit_tags).toBeUndefined();
  });

  it("围裙只身（衣服是主体）→ 官方预设让路", () => {
    const result = withGanyuDefault(() =>
      draw({
        level: "explicit",
        seed: 7,
        weights: sceneWeights("sc_kitchen_apron"),
        selectedRoles: ["ganyu, genshin impact"],
      }),
    );
    expect(result.state.n_canon).toBe("sc_kitchen_apron");
    expect(result.notes.join(" ")).toContain("角色服装预设让路");
    expect(result.state._outfit_tags).toBeUndefined();
  });

  it("没启用预设时场景推荐服装原样生效", () => {
    const result = draw({
      level: "explicit",
      seed: 7,
      weights: sceneWeights("sc_under_shower"),
    });
    expect(result.state.outfit).toBe("bath towel");
    expect(result.text).toContain("bath towel");
  });
});
