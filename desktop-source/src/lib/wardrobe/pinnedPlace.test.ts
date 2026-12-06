/**
 * v6.16.0：显式套用的场景 → 它的 `place` 才是服装风格锚点。
 *
 * 坑：`n_canon` 在段序末尾，抽整套服装时 `state.n_canon` 永远是空的 —— 只能用
 * 「抽取开始前就拍板的事实」提前算（`pinnedSceneId()`），否则显式套用「图书室」
 * 时锚点还是随机预抽的 place（可能是 beach），泳装硬禁失效。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { draw } from "./draw";
import { pinnedSceneId, scenePlace } from "./scenes";
import { primeWardrobeData } from "./testData";
import { emptyWeights } from "./weights";
import type { WardrobeWeights } from "./types";

beforeAll(() => primeWardrobeData());

describe("V6.16：pinnedSceneId() 只看已拍板的事实", () => {
  it("forced.n_canon 直接算数", () => {
    expect(pinnedSceneId(emptyWeights(), { n_canon: "sc_library_quiet" })).toBe("sc_library_quiet");
  });

  it("权重袋里恰好一个 3.0 才算，两个以上不确定", () => {
    const one: WardrobeWeights = {
      sections: {},
      fields: {},
      options: { n_canon: { sc_library_quiet: 3 } },
    };
    expect(pinnedSceneId(one)).toBe("sc_library_quiet");
    const two: WardrobeWeights = {
      sections: {},
      fields: {},
      options: { n_canon: { sc_library_quiet: 3, sc_rooftop_stretch: 3 } },
    };
    expect(pinnedSceneId(two)).toBe("");
    const weak: WardrobeWeights = {
      sections: {},
      fields: {},
      options: { n_canon: { sc_library_quiet: 2 } },
    };
    expect(pinnedSceneId(weak)).toBe("");
  });

  it("档位不到的显式场景不算锚点（它会被档位闸门换掉）", () => {
    // sc_ccc_afterglow 是 nsfw L3 法典场景，sfw 档下实际落地的一定是别的场景
    expect(pinnedSceneId(emptyWeights(), { n_canon: "sc_ccc_afterglow" }, 1)).toBe("");
    expect(pinnedSceneId(emptyWeights(), { n_canon: "sc_ccc_afterglow" }, 3)).toBe("sc_ccc_afterglow");
  });

  it("scenePlace() 取场景写死的 place", () => {
    expect(scenePlace("sc_library_quiet")).toBe("library");
    expect(scenePlace("sc_beach_midsummer")).toBe("beach");
    expect(scenePlace("nope")).toBe("");
  });
});

describe("V6.16：抽取时用场景 place 做服装锚点", () => {
  it("显式套用非泳装场景 → 剔除泳装并写明锚点", () => {
    const result = draw({
      level: "suggestive",
      seed: 11,
      weights: emptyWeights(),
      forced: { n_canon: "sc_library_quiet" },
    });
    expect(result.state.n_canon).toBe("sc_library_quiet");
    expect(result.notes.join(" ")).toContain("场景锚点（library）→ 整套服装剔除");
  });

  it("不显式套用（随机 place）时不写锚点报告", () => {
    const result = draw({ level: "suggestive", seed: 11, weights: emptyWeights() });
    expect(result.notes.join(" ")).not.toContain("场景锚点（");
  });
});
