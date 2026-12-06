/**
 * 场景 / 服装预览图（v6.19.0 / v6.21.0 / v6.25.0）。
 *
 * 磁盘上是 `public/data/wardrobe/scene-thumbs/<id>.webp` 与
 * `public/data/wardrobe/outfit-thumbs/<id>.webp`；`thumbs/` 那一套是角色头像。
 *
 * 有没有图以 `manifest.json` 的 id 清单为准（导入脚本把目录里真实存在的文件
 * 列进去）：插件侧同样是后端先判存在再下发 `thumb: true/false`，否则补图前会有
 * 562 + 120 条里缺的那几条每次刷新都必然 404 的往返。
 */
import { getWardrobeData } from "./store";

const SCENE_BASE = "/data/wardrobe/scene-thumbs";
const OUTFIT_BASE = "/data/wardrobe/outfit-thumbs";

type IdCache = { manifest: unknown; ids: Set<string> };

let sceneCache: IdCache | null = null;
let outfitCache: IdCache | null = null;

function idsFromManifest(field: "sceneThumbIds" | "outfitThumbIds", current: IdCache | null): IdCache {
  // manifest 还没加载完 / 加载失败时不做预览图，绝不抛（否则整页错误边界）。
  const manifest = getWardrobeData("manifest");
  if (!manifest) return current ?? { manifest: null, ids: new Set<string>() };
  if (current && current.manifest === manifest) return current;
  const raw = (manifest.counts as Record<string, unknown>)[field];
  const ids = new Set<string>();
  if (Array.isArray(raw)) {
    for (const value of raw) {
      const id = String(value ?? "").trim();
      if (id) ids.add(id);
    }
  }
  return { manifest, ids };
}

export function sceneThumbIds(): Set<string> {
  const next = idsFromManifest("sceneThumbIds", sceneCache);
  sceneCache = next;
  return next.ids;
}

export function outfitThumbIds(): Set<string> {
  const next = idsFromManifest("outfitThumbIds", outfitCache);
  outfitCache = next;
  return next.ids;
}

export function hasSceneThumb(sceneId: string): boolean {
  return sceneThumbIds().has(String(sceneId ?? "").trim());
}

export function hasOutfitThumb(outfitId: string): boolean {
  return outfitThumbIds().has(String(outfitId ?? "").trim());
}

export function sceneThumbUrl(sceneId: string): string {
  return `${SCENE_BASE}/${encodeURIComponent(String(sceneId ?? "").trim())}.webp`;
}

export function outfitThumbUrl(outfitId: string): string {
  return `${OUTFIT_BASE}/${encodeURIComponent(String(outfitId ?? "").trim())}.webp`;
}

/** 数据改盘后清缓存（`resetRoleIndexes()` 同款用途）。 */
export function resetThumbIndexes(): void {
  sceneCache = null;
  outfitCache = null;
}
