import { beforeAll, describe, expect, it } from "vitest";
import { hasOutfitThumb, hasSceneThumb, outfitThumbUrl, resetThumbIndexes, sceneThumbUrl } from "./thumbs";
import { primeWardrobeData } from "./testData";
import { resetWardrobeCache } from "./store";

/**
 * v6.19 / v6.21：场景与服装预览图的存在性判定读 manifest 的 id 清单
 * （导入脚本按目录里真实存在的 *.webp 生成），缺图条目 UI 不发请求。
 */
describe("预览图索引", () => {
  beforeAll(() => {
    primeWardrobeData();
  });

  it("清单里的 id 判存在，清单外的不存在", () => {
    expect(hasSceneThumb("sc_amusement_night")).toBe(true);
    expect(hasSceneThumb("sc_no_such_scene")).toBe(false);
    expect(hasOutfitThumb("ol_knit_pleated")).toBe(true);
    expect(hasOutfitThumb("cb_bodysuit")).toBe(true);
    expect(hasOutfitThumb("hm_babydoll")).toBe(false);
  });

  it("URL 指向 /data/wardrobe 下的预览图目录", () => {
    expect(sceneThumbUrl("sc_amusement_night")).toBe("/data/wardrobe/scene-thumbs/sc_amusement_night.webp");
    expect(outfitThumbUrl("cb_bodysuit")).toBe("/data/wardrobe/outfit-thumbs/cb_bodysuit.webp");
    expect(sceneThumbUrl("  sc_amusement_night  ")).toBe("/data/wardrobe/scene-thumbs/sc_amusement_night.webp");
  });

  it("空串不命中", () => {
    expect(hasSceneThumb("")).toBe(false);
    expect(hasOutfitThumb("")).toBe(false);
  });

  it("resetThumbIndexes 后能重建", () => {
    resetThumbIndexes();
    expect(hasSceneThumb("sc_amusement_night")).toBe(true);
  });

  it("manifest 没加载时按无图处理，不抛错（否则会打到整页错误边界）", () => {
    resetThumbIndexes();
    resetWardrobeCache();
    expect(() => hasSceneThumb("sc_amusement_night")).not.toThrow();
    expect(hasSceneThumb("sc_amusement_night")).toBe(false);
    expect(hasOutfitThumb("cb_bodysuit")).toBe(false);
    primeWardrobeData(true);
    expect(hasSceneThumb("sc_amusement_night")).toBe(true);
  });
});
