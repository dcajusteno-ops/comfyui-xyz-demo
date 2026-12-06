/**
 * v6.30.0（作者 2026-11-23 13:39 口径）：「官方服装预设」启用后**最高权重** ——
 * 场景自带的推荐服装（浴衣 / 婚纱 / 校服 / 泳装 / 浴巾 / 只穿一件）一律失效。
 *
 * 为什么不能沿用 v6.6.1 的旧判据「场景闭麦了 outfit/top/bottom」：那条判据把
 * 两件完全不同的事混成一件 ——
 *   · `sc_under_shower` → `outfit=bath towel`，是**推荐服装**（该让给预设）；
 *   · `sc_ccc_afterglow` → `n_state=completely nude`，是**不穿**（不能让，否则
 *     正文里「全裸」与「白裙」会同时出现，实测出图一半穿一半裸）。
 * 所以让路判据改成「点名裸体 + 场景主体就是某件衣物」两种，其余全部让给预设。
 *
 * 与 `anima_v4_rules.py` 的 `NUDE_STATES` / `CLOTHING_WORDS` /
 * `GARMENT_SUBJECT_SCENES` / `state_is_nude()` / `scene_clothing_is_subject()` /
 * `mentions_clothing()` / `strip_scene_clothing()` 一一对应（tests 里逐条对拍）。
 */
import { sceneIndex } from "./scenes";

/** 真正「不穿」的裸体档。⚠️ `partially undressed`（半脱）**不算**：半脱与
 *  「穿着一套」可以同时成立，把它算成裸会把用户显式选的预设整批废掉。 */
export const NUDE_STATES: ReadonlySet<string> = new Set([
  "completely nude",
  "topless",
  "bottomless",
  "nude with accessories only",
]);

/** 场景文本（`n_extra` / `scene_nl`）里的服装词。只在「预设压过场景」时用，
 *  目的是把描述衣服的部分清掉 —— 漏一个词就等于正文里两套衣服并存。
 *  宁可宽：被误删的最多是「snow on boots」这种细节，留着的是「两件衣服打架」。 */
export const CLOTHING_WORDS: readonly string[] = [
  "dress", "skirt", "shirt", "blouse", "jacket", "coat", "cape", "cloak",
  "kimono", "yukata", "hanfu", "qipao", "china dress", "swimsuit", "bikini",
  "uniform", "towel", "veil", "apron", "leotard", "bodysuit", "lingerie",
  "pantyhose", "thighhighs", "stockings", "socks", "boots", "heels",
  "shoes", "sneakers", "sandals", "sarong", "robe", "gown", "clothes",
  "clothing", "outfit", "attire", "undress", "stripped", "half off",
  "sweater", "cardigan", "hoodie", "jersey", "tracksuit", "pajamas",
  "nightgown", "shorts", "pants", "jeans", "gloves", "scarf", "necktie",
  "armor", "corset", "negligee", "babydoll",
];

/** 「场景主体就是某件衣物」的场景。这类场景的**画面主体就是那块布料**，
 *  清掉之后场景本身就不成立（鞋跟特写只剩脚脖子 / 丝袜组没了主体 / 换装中
 *  的动作对象就是那件衣服），所以与「裸体场景」同档：官方预设让路。
 *  判据 = 白名单 + 两条机械规则（`sc_sock_` 前缀、`near` 组），避免漏。 */
export const GARMENT_SUBJECT_SCENES: ReadonlySet<string> = new Set([
  // 换装 / 更衣（动作对象 = 那件衣服）
  "sc_changing_room", "sc_changing_room_peek", "sc_fitting_room",
  "sc_n2_fitting_undressing", "sc_sock_change_legup",
  // 衣着 / 湿衣 / 围裙（服装本身是情节点）
  "sc_msb_clothed", "sc_ccc_clothed_sex", "sc_msb_office_night",
  "sc_rain_wetshirt", "sc_kitchen_apron", "sc_balcony_laundry",
  // 制服 / 睡衫 / 丝袜（场景名就写着那件衣服）
  "sc_nurse_rounds", "sc_bedroom_sleepshirt", "sc_ccc_footjob",
  "sc_sock_hallway_nopanty",
  // 掀裙 / 踩裙角（裙摆是主体）
  "sc_pose_skirt_lift_disdain", "sc_pose_sole_stomp_disdain",
]);

/** 这一轮是不是真的「不穿」（只认 `n_state` 的四个裸体档）。 */
export function stateIsNude(state: Record<string, unknown> | null | undefined): boolean {
  const value = String((state ?? {}).n_state ?? "").trim().toLowerCase();
  return NUDE_STATES.has(value);
}

/** 这个场景的**主体**是不是某件衣物（是 → 官方预设让路，与裸体场景同一档）。 */
export function sceneClothingIsSubject(presetId: unknown): boolean {
  const sid = String(presetId ?? "").trim();
  if (!sid) return false;
  if (GARMENT_SUBJECT_SCENES.has(sid)) return true;
  if (sid.startsWith("sc_sock_")) return true;
  return String(sceneIndex().get(sid)?.group ?? "").trim() === "near";
}

/** 这段文本里有没有服装词（只看词边界，避免 `shorts` 命中 `short hair`）。 */
export function mentionsClothing(text: unknown): boolean {
  const t = ` ${String(text ?? "").toLowerCase()} `;
  for (const word of CLOTHING_WORDS) {
    if (t.includes(` ${word}`) || t.includes(`(${word}`)) return true;
  }
  return false;
}

/**
 * 把场景文本里的服装描述清掉（结构化字段由调用方的 drops 负责）。
 * 改动过 `_scene_nl` 必须登记 `_nl_dynamic`，否则 F11 报「超长未登记标签」。
 * 返回被清掉的东西（标签原文，或「场景句」/「场景整句」）。
 */
export function stripSceneClothing(state: Record<string, unknown>): string[] {
  const removed: string[] = [];
  const extra = String(state.n_extra ?? "");
  if (extra) {
    const items = extra.split(",").map((t) => t.trim()).filter(Boolean);
    const keep = items.filter((t) => !mentionsClothing(t));
    const drop = items.filter((t) => mentionsClothing(t));
    if (drop.length) {
      state.n_extra = keep.join(", ");
      removed.push(...drop);
    }
  }
  const nl = String(state._scene_nl ?? "").trim();
  if (nl && mentionsClothing(nl)) {
    const parts = nl.split(/(?<=[.!?])\s+/).filter((p) => p.trim());
    const keep = parts.filter((p) => !mentionsClothing(p));
    if (keep.length !== parts.length) {
      const next = keep.join(" ").trim();
      state._scene_nl = next;
      removed.push(next ? "场景句" : "场景整句");
      if (next) {
        const dynamic = new Set<string>((state._nl_dynamic as Set<string> | undefined) ?? []);
        dynamic.add(next.toLowerCase());
        state._nl_dynamic = dynamic;
      }
    }
  }
  return removed;
}
