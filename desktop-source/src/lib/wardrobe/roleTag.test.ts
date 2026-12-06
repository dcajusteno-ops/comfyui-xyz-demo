import { beforeAll, describe, expect, it } from "vitest";
import { outfitItem, outfitRec, roleTagOf } from "./characters";
import { primeWardrobeData } from "./testData";

/**
 * v6.29.1：角色库 trigger → tag 反查 + 前缀兜底取「括号最少、键最短」。
 *
 * 真机联调踩到的坑：库里同时有基础角色 `chisa_(wuthering_waves)` 与换装版
 * `chisa_(peach_parfait)_(wuthering_waves)`，而引擎拿到的是 trigger
 * `chisa, wuthering waves` —— 原版前缀兜底取字典里第一个 `chisa_(` 开头的键，
 * 撞上换装版（enabled 为空）→ 服装预设静默不生效。
 */
describe("roleTagOf / outfitRec v6.29.1", () => {
  beforeAll(() => {
    primeWardrobeData();
  });

  it("trigger 能反查到角色库里的 tag", () => {
    expect(roleTagOf("chisa, wuthering waves")).toBe("chisa_(wuthering_waves)");
    expect(roleTagOf("Chisa, Wuthering Waves")).toBe("chisa_(wuthering_waves)");
    expect(roleTagOf("chisa")).toBe("chisa_(wuthering_waves)");
    expect(roleTagOf("hatsune miku, vocaloid")).toBe("hatsune_miku");
  });

  it("查不到的名字返回空串（不猜）", () => {
    expect(roleTagOf("no such role, nowhere")).toBe("");
    expect(roleTagOf("")).toBe("");
  });

  it("trigger 与 tag 两种写法拿到同一条预设（不再撞换装版）", () => {
    const byTrigger = outfitRec("chisa, wuthering waves");
    const byTag = outfitRec("chisa_(wuthering_waves)");
    expect(byTrigger).toEqual(byTag);
    expect(byTrigger.enabled).toBe("peach_parfait");
    // 换装版是另一条（enabled 空），不能被误命中
    const costume = outfitRec("chisa_(peach_parfait)_(wuthering_waves)");
    expect(costume.enabled).toBe("");
    expect(costume).not.toEqual(byTrigger);
    expect(outfitItem("chisa, wuthering waves")?.id).toBe("peach_parfait");
  });

  it("前缀兜底命中多个时取基础角色条目", () => {
    // `artoria_pendragon` 前缀下有 6 条（含 `_lancer_` / `_swimsuit_` 等换装版）
    expect(outfitRec("artoria pendragon").enabled).toBe("default");
    expect(outfitRec("artoria_pendragon").enabled).toBe("default");
    expect(outfitItem("artoria pendragon, fate")?.id).toBe("default");
    // 带后缀的那条按自己的名字命中，不受兜底影响
    expect(outfitRec("saber_(honkai:_star_rail)_(fate)").enabled).toBeDefined();
  });

  it("resetRoleIndexes 之后仍能重建索引", async () => {
    const { resetRoleIndexes } = await import("./characters");
    resetRoleIndexes();
    expect(roleTagOf("chisa, wuthering waves")).toBe("chisa_(wuthering_waves)");
    expect(outfitRec("chisa, wuthering waves").enabled).toBe("peach_parfait");
  });
});
