import { afterEach, describe, expect, it } from "vitest";
import {
  applySceneAspectOverlay,
  nextSceneAspect,
  sceneAspect,
  sceneAspectIsUser,
  sceneAspects,
} from "./scenes";
import { primeWardrobeData } from "./testData";

/**
 * v6.28.0：场景画幅用户覆盖层。换算顺序与插件 `scene_aspect()` 一致：
 * 用户覆盖（`ui.aspectOverride`）→ 旁挂表生成值 → `both`。
 */
describe("场景画幅用户覆盖层 v6.28.0", () => {
  primeWardrobeData();

  afterEach(() => {
    applySceneAspectOverlay(null);
  });

  it("没有覆盖时读旁挂表的生成值", () => {
    const gen = sceneAspects()["sc_beach_midsummer"]?.a ?? "both";
    expect(sceneAspect("sc_beach_midsummer")).toBe(gen === "portrait" || gen === "landscape" ? gen : "both");
    expect(sceneAspectIsUser("sc_beach_midsummer")).toBe(false);
  });

  it("覆盖后压过生成值；清空后回落到生成值", () => {
    const before = sceneAspect("sc_beach_midsummer");
    applySceneAspectOverlay({ sc_beach_midsummer: "portrait" });
    expect(sceneAspect("sc_beach_midsummer")).toBe("portrait");
    expect(sceneAspectIsUser("sc_beach_midsummer")).toBe(true);
    applySceneAspectOverlay(null);
    expect(sceneAspect("sc_beach_midsummer")).toBe(before);
  });

  it("非法值一律丢弃（与 scene_aspect_user() 的归一化同口径）", () => {
    applySceneAspectOverlay({
      sc_beach_midsummer: "竖",
      sc_shrine_walk: "Portrait",
      "": "landscape",
      sc_library_quiet: "  landscape  ",
    });
    expect(sceneAspect("sc_beach_midsummer")).not.toBe("竖");
    expect(sceneAspect("sc_shrine_walk")).toBe("portrait");
    expect(sceneAspect("sc_library_quiet")).toBe("landscape");
    expect(sceneAspectIsUser("")).toBe(false);
  });

  it("未知场景 id 也能覆盖（插件同样不做场景存在性校验）", () => {
    applySceneAspectOverlay({ custom_scene_xxx: "landscape" });
    expect(sceneAspect("custom_scene_xxx")).toBe("landscape");
  });

  it("三态循环：竖 → 横 → 通 → 竖", () => {
    expect(nextSceneAspect("portrait")).toBe("landscape");
    expect(nextSceneAspect("landscape")).toBe("both");
    expect(nextSceneAspect("both")).toBe("portrait");
    expect(nextSceneAspect("")).toBe("portrait");
  });
});
