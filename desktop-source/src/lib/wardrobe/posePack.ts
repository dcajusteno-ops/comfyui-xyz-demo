/**
 * 姿势库「按档内容包」（`anima_v4_rules.py` v6.12.0–v6.14.0 的移植）。
 *
 * 为什么单独成一个内容包而不是沿用「高等级保底补 1 个锚点」：
 *   保底只会补一个词（`n_act=upright straddle`），画面还是穿得整整齐齐，而且
 *   常和场景写死的 `pose_base` 打架。姿势库要的是**状态层跟着档位走**：
 *   L1 弓背 → L2 透视内衣 → L3 情趣内衣+道具 → L4 全裸/半脱+BDSM，
 *   并在 L3/L4 让整套日常服装闭麦，再配一句自然语言。
 *
 * 三个踩过的坑（都写进了下游注释）：
 *   ① 触发条件是「**场景自身档位 < 所选档**」，不看 `effectiveLevel()` ——
 *      随机填充可能已经补了个 `n_act` 把数字凑够，画面却没变。
 *   ② 只有**场景自己写死的字段**才不能覆盖；随机填充进来的值优先级低于内容包。
 *   ③ 追加句必须登记进 `nlSentences()`，否则 F11 把整串当「超长未登记标签」。
 */
import { blockedByWeight } from "./characters";
import { optionLevel } from "./levels";
import { sceneIndex } from "./scenes";
import type { WardrobeRandom } from "./rng";
import type { WardrobeWeights } from "./types";

export const POSE_TRI_REAR =
  "both of them are inside the frame, the man stands behind her, " +
  "his body against her back, only his hips and forearms show, " +
  "she fills most of the frame, faceless male";

/** 姿势 → 双人正戏动作。映射不到的姿势（W坐 / 盘腿 / 托腮…）一律保持单人。 */
export const POSE_ACT_MAP: Record<string, string> = {
  standing: "standing sex",
  "standing on one leg": "standing sex",
  "standing split": "standing sex",
  contrapposto: "standing sex",
  "against wall": "standing sex",
  "all fours": "doggystyle",
  "on stomach": "prone bone",
  "on side": "sex from behind",
  "on floor": "sex from behind",
};

export const ACT_FRAMING: Record<string, string> = {
  "standing sex": POSE_TRI_REAR,
  "sex from behind": POSE_TRI_REAR,
  doggystyle: POSE_TRI_REAR,
  "prone bone": POSE_TRI_REAR,
};

export const POSE_THEMES_L3 = ["vibrator", "dildo", "butt plug"];
export const POSE_THEMES_L4 = ["nipple clamps", "sex toys"];
export const POSE_FABRIC_L4 = ["black silk", "corset", "latex"];

/** 所有可能追加的整句 —— `nlSentences()` 必须登记，否则 F11 报「超长未登记标签」。 */
export const POSE_PACK_NL = [
  "the thin fabric over her chest has gone see through and her nipples show through it.",
  "he takes her without changing her pose and her breath catches in her throat.",
  "the toy rests against her thigh without changing her pose.",
  "the last of her clothes is gone and he takes her without changing her pose.",
  "the last of her clothes is gone and the toy stays against her thigh.",
  "the lace is pulled aside and he keeps the collar in his fist.",
  "the lace is pulled aside and the collar sits tight around her throat.",
  "her clothes are shoved aside and he takes her without changing her pose.",
  "her clothes are shoved aside and the toy stays against her thigh.",
  "her back arches a little and her breathing gets shallow.",
];

export type PoseLevelPlan = {
  tags: Record<string, string>;
  extra: string;
  nl: string;
  /** 只在 `n_state` 让位（被 sanitize 清掉）时用 */
  alt: string;
  duo: boolean;
};

function posePick(rng: WardrobeRandom | null, seq: string[]): string {
  if (!rng) return seq[0];
  return seq[Math.min(Math.trunc(rng.random() * seq.length), seq.length - 1)];
}

/** 按档给出 (tags, extra, nl, nl_alt, duo)。 */
export function poseLevelPlan(lv: number, poseBase: string, rng: WardrobeRandom | null): PoseLevelPlan {
  const act = POSE_ACT_MAP[String(poseBase ?? "").trim().toLowerCase()];
  const duo = Boolean(act);
  if (lv <= 1) {
    return { tags: { pose_risque: "arched back" }, extra: "", nl: POSE_PACK_NL[9], alt: "", duo: false };
  }
  if (lv === 2) {
    // 只写两个：solo 的 tag_cap 是 30，L2 场景本身已接近上限
    // （实测写 4 个会让 32 个标签越过 F1 上限）。`see-through` 已表达「透视」。
    return {
      tags: { n_fabric: "lingerie", n_state: "see-through" },
      extra: "",
      nl: POSE_PACK_NL[0],
      alt: "",
      duo: false,
    };
  }
  if (lv === 3) {
    const tags: Record<string, string> = {
      n_fabric: "garter belt",
      n_state: "partially undressed",
      n_theme: posePick(rng, POSE_THEMES_L3),
      n_orgasm: "aroused",
    };
    if (duo) {
      tags.n_act = act;
      return { tags, extra: ACT_FRAMING[act] ?? POSE_TRI_REAR, nl: POSE_PACK_NL[1], alt: "", duo: true };
    }
    return { tags, extra: "", nl: POSE_PACK_NL[2], alt: "", duo: false };
  }
  if (!rng || rng.random() < 0.5) {
    // L4-A 全裸
    const tags: Record<string, string> = {
      n_state: "completely nude",
      n_theme: posePick(rng, POSE_THEMES_L4),
      n_orgasm: "squirting",
    };
    if (duo) {
      tags.n_act = act;
      return {
        tags,
        extra: ACT_FRAMING[act] ?? POSE_TRI_REAR,
        nl: POSE_PACK_NL[3],
        alt: POSE_PACK_NL[7],
        duo: true,
      };
    }
    return { tags, extra: "", nl: POSE_PACK_NL[4], alt: POSE_PACK_NL[8], duo: false };
  }
  // L4-B 半脱 + 情趣服装 + BDSM
  const tags: Record<string, string> = {
    n_state: "partially undressed",
    n_fabric: posePick(rng, POSE_FABRIC_L4),
    n_theme: "collar and leash",
    n_orgasm: "squirting",
  };
  if (duo) {
    tags.n_act = act;
    return { tags, extra: ACT_FRAMING[act] ?? POSE_TRI_REAR, nl: POSE_PACK_NL[5], alt: "", duo: true };
  }
  return { tags, extra: "", nl: POSE_PACK_NL[6], alt: "", duo: false };
}

function textOf(state: Record<string, unknown>, key: string): string {
  return String(state[key] ?? "").trim();
}

/** 档位闸门：补进来的值本身不能越档（`n_canon` 是场景键，永远放行）。 */
function fieldOkUnder(fieldKey: string, en: string, lv: number): boolean {
  if (fieldKey === "n_canon") return true;
  return optionLevel(fieldKey, en) <= lv;
}

/**
 * 姿势库按档内容包。命中返回报告说明，不命中返回 `null`（交给通用保底）。
 *
 * 准入沿用通用保底那套「显式 > 预设 > 随机」：被锁定 / 被闭麦 / 被权重点名 /
 * 场景已写死的字段一律不碰；补的每个值都要过档位闸门，不越档。
 */
export function poseLevelPack(
  state: Record<string, unknown>,
  lv: number,
  weights: WardrobeWeights,
  locks: Set<string>,
  dropped: Set<string>,
  presetId: string,
  rng: WardrobeRandom | null = null,
): string[] | null {
  const scene = sceneIndex().get(String(presetId ?? ""));
  if (!scene || scene.group !== "pose") return null;
  if (Number(scene.level ?? 0) >= Number(lv)) return null;

  const poseBase = String(scene.tags?.pose_base ?? "");
  const plan = poseLevelPlan(lv, poseBase, rng);
  const forcedKeys = new Set(
    ((state._forced_tags as Array<[string, string, string]> | undefined) ?? []).map((row) => row[0]),
  );
  // 只有**场景自己写死的字段**才不能被覆盖：随机填充写进来的值优先级比内容包低
  // （实测：`n_orgasm` 被随机填成 `after sex` 后内容包跳过它 → 整条停在 L3，
  //  追加句却写着「潮吹」）。
  const sceneKeys = new Set(Object.keys(scene.tags ?? {}));
  const wrote: string[] = [];
  for (const [key, value] of Object.entries(plan.tags)) {
    if (sceneKeys.has(key)) continue;
    if (locks.has(key) || dropped.has(key) || forcedKeys.has(key)) continue;
    if (blockedByWeight(weights, key)) continue;
    if (!fieldOkUnder(key, value, lv)) continue;
    state[key] = value;
    wrote.push(key);
  }
  if (!wrote.length) return null;

  // 双人升级：人数不改的话，带伴侣的 n_act 会被 sanitize 的人数相容过滤剔掉
  if (
    plan.duo &&
    !sceneKeys.has("count") &&
    !locks.has("count") &&
    !forcedKeys.has("count") &&
    !blockedByWeight(weights, "count")
  ) {
    state.count = "1girl, 1boy, hetero";
    wrote.push("count");
  }

  // v6.14.0：L3/L4 让整套日常服装闭麦。
  // （实测 176 张里 137 张出现「日常整套 + 情趣内衣/全裸」同框，甚至
  //  「completely nude + trench coat」—— 服装库整套闸门 weight 3.0 会赢过
  //   内容包的 n_fabric / n_state。）
  if (lv >= 2) {
    const cleared: string[] = [];
    for (const key of ["outfit", "top", "bottom", "cloth_color", "cloth_mat", "cloth_state_sfw", "cloth_nsfw"]) {
      if (sceneKeys.has(key) || locks.has(key) || forcedKeys.has(key)) continue;
      if (textOf(state, key)) {
        state[key] = "";
        cleared.push(key);
      }
    }
    if (cleared.length) wrote.push(`闭麦·${cleared.join("/")}`);
  }

  if (plan.extra) {
    const base = textOf(state, "n_extra").replace(/^,+|,+$/g, "");
    state.n_extra = base ? `${base}, ${plan.extra}`.replace(/^,+|,+$/g, "") : plan.extra;
  }

  let nl = plan.nl;
  if (!wrote.includes("n_state") && plan.alt) nl = plan.alt;
  if (nl) {
    const base = textOf(state, "_scene_nl");
    const full = base ? `${base} ${nl}` : nl;
    state._scene_nl = full;
    state._nl_dynamic = new Set([
      ...((state._nl_dynamic as Set<string> | undefined) ?? []),
      full.toLowerCase(),
    ]);
    // `n_state` 有可能在**这一步之后**才被 sanitize 让位给服装库
    // （yield_random 的「固定值留下、随机值退」）。原句与备选句一起记在 state 里，
    // 等 sanitize 跑完再校正一次（见 `poseNlResync`）。
    state._pose_nl_pack = { base, nl, alt: plan.alt };
  }

  return [
    `姿势档位适配：L${lv} 内容包补 ${wrote.join("、")}${nl ? "（含文案追加）" : ""}`,
  ];
}

/**
 * sanitize 之后校正姿势包追加句：`n_state` 被清掉就换成「衣物推到一边」那版。
 * 只改姿势包追加的那一句，不碰场景原句。没动过则返回 `null`。
 */
export function poseNlResync(state: Record<string, unknown>): string | null {
  const rec = state._pose_nl_pack as { base?: string; nl?: string; alt?: string } | undefined;
  if (!rec || typeof rec !== "object") return null;
  const cur = String(rec.nl ?? "");
  const alt = String(rec.alt ?? "");
  if (!cur || !alt || cur === alt) return null;
  if (state.n_state) return null;
  const base = String(rec.base ?? "").trim();
  const full = base ? `${base} ${alt}` : alt;
  state._scene_nl = full;
  state._nl_dynamic = new Set([...((state._nl_dynamic as Set<string> | undefined) ?? []), full.toLowerCase()]);
  rec.nl = alt;
  return "姿势档位适配：n_state 让位给服装库，追加句改为「衣物推到一边」版本";
}
