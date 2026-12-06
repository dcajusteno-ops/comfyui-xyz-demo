/**
 * 抽取总装（`draw()` 的移植）。
 *
 * ⚠️ 顺序是踩过坑定下来的，任何"优化"都会改变 RNG 消耗序列，进而破掉与插件的
 * 逐字对拍：
 *   pre_place → pre_outfit → pre_hands → 主循环 → 法典场景 → 角色 → 外貌/发型/胸围
 *   → 禁项复核 → sanitize → colorize → 密度二分（最多 8 轮）→ trim → 保底
 *   → collect → repair → 超档回滚。
 */
import {
  HAIR_LEN_TAGS,
  HAIR_PICK_AUTO,
  HAIR_STYLE_FIELDS,
  HAIR_TIE_TAGS,
  CHAR_APPEAR_FIELDS,
  MULTI_CLEAR_FIELDS,
  PARTNER_GATED_FIELDS,
  SEX_CONTENT_FIELDS,
  SOLO_OK_PARTNER_OPTS,
  GROUP_ONLY_TAGS,
  TOY_THEME_OPTS,
  TOY_YURI,
  YURI_TOY_TAGS,
  applyAppearance,
  applyHairStyle,
  applySelectedRoles,
  blockedByWeight,
  charFeatFor,
  countHasPartner,
  countIsGroup,
  countSatisfies,
  appearanceFor,
  expandRoles,
  featGoesBody,
  forcedSexCountTarget,
  girlCountFor,
  hairStyleFor,
  hasForcedSexContent,
  isYuriCount,
  outfitItem,
  pickRandomRoles,
  pickDuoPartner,
  parseSelectedRoles,
  roleShort,
  stripRoleWorks,
  termHintText,
} from "./characters";
import { collect } from "./collect";
import { duoAppearanceText, duoFeatText, duoOutfitText } from "./duo";
import { effectiveOutfit, resolveLibraryPick, setLibraryPoolLast } from "./outfitLibrary";
import type { LibraryPick } from "./outfitLibrary";
import { sceneClothingIsSubject, stateIsNude, stripSceneClothing } from "./sceneClothing";
import { GARMENT_FIELDS } from "./outfitTriplet";
import { nearSlimProfile, slimWeightsForNear } from "./near";
import { stripSkinMoisture } from "./skinMoisture";
import {
  canonLevel,
  eligibleOptions,
  effectiveLevel as effectiveLevelImpl,
  fieldByKey,
  fieldValueNum,
  levelKeyForNum,
  levelLabel,
  optionLevel,
  resolveLevel,
  tagLevel,
  targetNum,
} from "./levels";
import { bansFor, biasFor, handSlot, handSlotState } from "./link";
import { poseLevelPack, poseNlResync } from "./posePack";
import {
  allowedOutfit,
  colorize,
  fieldOptionBias,
  layerBias,
  resolveChoice,
  styleBans,
  styleBias,
  swimOutfits,
} from "./outfitStyle";
import { clampProb, deriveSeed, pyRound, WardrobeRandom } from "./rng";
import { repairTags } from "./repair";
import { sanitize } from "./sanitize";
import {
  applyBans,
  applyPreset,
  canon,
  canonPoolForDraw,
  pinnedSceneId,
  sceneLevelLayered,
  scenePlace,
  sceneSaysNoRole,
  sceneIndex,
  tagCapFor,
  tagWindow,
  trimToCap,
} from "./scenes";
import { FIELD_SLOT } from "./slots";
import { requireWardrobeData } from "./store";
import type { WardrobeDrawInput, WardrobeDrawResult, WardrobeDrawnItem, WardrobeWeights } from "./types";
import {
  DEFAULT_BASE_PROB,
  emptyWeights,
  enforceOptionMutex,
  fieldWeight,
  forcedOptionPool,
  optionWeight,
  parseWeights,
  sectionWeight,
  sweptZeroWeight,
  tunedWeightFields,
  validateWeights,
  WEIGHT_MAX,
  weightedPick,
  weightStats,
} from "./weights";

type Pick3 = [zh: string, en: string, num: number];
type Drawn5 = [field: string, zh: string, en: string, num: number, weight: number];

const LEVEL_FLOOR_ORDER = [
  "n_act",
  "n_pos",
  "n_orgasm",
  "n_cum",
  "n_theme",
  "pose_risque",
  "n_exposure",
  "n_state",
  "n_body",
  "n_fabric",
  "cloth_state_sfw",
];

/** 「姿势 / 体位 / 主题」字段（v4.3.0：只有这十组点名词条会抬档、挡自动场景） */
const POSE_WEIGHT_FIELDS = [
  "pose_base",
  "arms_hands",
  "action",
  "pose_risque",
  "n_act",
  "n_pos",
  "n_orgasm",
  "n_cum",
  "n_fluid",
  "n_theme",
];

function forcedPoseWeightFields(weights: WardrobeWeights): string[] {
  const out: string[] = [];
  for (const key of POSE_WEIGHT_FIELDS) {
    const found = fieldByKey(key);
    for (const [, en] of found?.field.opts ?? []) {
      if (optionWeight(weights, key, en) >= WEIGHT_MAX) {
        out.push(key);
        break;
      }
    }
  }
  return out;
}

/** 点名（3.0）的姿势/体位/主题词条要用的最高档位。0 = 不用抬档。 */
function forcedPoseLevel(weights: WardrobeWeights): number {
  let need = 0;
  for (const key of POSE_WEIGHT_FIELDS) {
    const found = fieldByKey(key);
    for (const [, en] of found?.field.opts ?? []) {
      if (optionWeight(weights, key, en) >= WEIGHT_MAX) need = Math.max(need, optionLevel(key, en));
    }
  }
  return need;
}

/** 用户是否自己点名了场景（显式套用 / forced / 锁定 n_canon）。 */
function userPinnedScene(
  weights: WardrobeWeights,
  forced: Record<string, string>,
  locks: Set<string>,
): boolean {
  if (Object.prototype.hasOwnProperty.call(forced, "n_canon")) return true;
  if (locks.has("n_canon")) return true;
  return Object.values(weights.options.n_canon ?? {}).some((value) => Number(value) >= WEIGHT_MAX);
}

/**
 * 人数 ↔ 穿戴式道具联动（v4.2.2）。
 *
 * 双女 + 正戏 → 补 `strap-on`；一男一女 → 清玩具类；solo/群交 → 清穿戴式。
 * 用户点名的（`_forced_tags`）优先；档位闸门与权重 0 照常生效。
 */
export function applyCountToyRule(
  state: Record<string, unknown>,
  lv: number,
  weights: WardrobeWeights,
): string[] {
  const notes: string[] = [];
  const count = String(state.count ?? "");
  const sexGoing = Boolean(state.n_act || state.n_pos);
  const forcedKeys = new Set(
    ((state._forced_tags as Array<[string, string, string]> | undefined) ?? []).map((f) => f[0]),
  );
  const current = String(state.n_theme ?? "").trim().toLowerCase();

  if (isYuriCount(count)) {
    if (!sexGoing) return notes;
    if (TOY_THEME_OPTS.has(current)) return notes;
    if (forcedKeys.has("n_theme")) return notes;
    if (blockedByWeight(weights, "n_theme")) return notes;
    if (optionLevel("n_theme", TOY_YURI) > lv) return notes;
    state.n_theme = TOY_YURI;
    state._toy_rule = true;
    notes.push(`双女正戏 → 补穿戴式道具 \`${TOY_YURI}\`（没有对方，用穿戴式才立得住）`);
  } else if (countHasPartner(count)) {
    if (!TOY_THEME_OPTS.has(current)) return notes;
    if (forcedKeys.has("n_theme")) {
      notes.push(`⚠️ 一男一女正戏但「主题元素」点名了 \`${current}\` —— 显式指令优先，保留（画面会同时有道具）`);
    } else {
      state.n_theme = "";
      notes.push(`一男一女 → 清空穿戴式道具 \`${current}\`（不需要）`);
    }
  } else if (YURI_TOY_TAGS.has(current)) {
    if (forcedKeys.has("n_theme")) {
      notes.push(`⚠️ 单人/群交但点名了 \`${current}\` —— 显式指令优先，保留`);
    } else {
      state.n_theme = "";
      notes.push(`单人/群交 → 清空 \`${current}\`（穿戴式需要另一名女性承受）`);
    }
  }
  return notes;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function enabledOrDefault(value: string[] | null | undefined): Set<string> {
  if (value === null || value === undefined) {
    return new Set(requireWardrobeData("pools").sections.map((s) => s.id));
  }
  return new Set(value);
}

export function draw(input: WardrobeDrawInput = {}): WardrobeDrawResult {
  let weights: WardrobeWeights = input.weights ? parseWeights(input.weights) : emptyWeights();
  let levelKey = resolveLevel(input.level ?? "suggestive");
  let lv = targetNum()[levelKey] ?? 1;
  const locks = new Set(input.locks ?? []);
  const forced: Record<string, string> = { ...(input.forced ?? {}) };
  const notes: string[] = [];
  const seeded = input.seed !== null && input.seed !== undefined && Number(input.seed) >= 0;
  const seed = seeded ? Math.trunc(Number(input.seed)) : undefined;
  const rolePick = input.rolePick !== false;
  const scenePick = input.scenePick === true;
  const duoRoleFill = input.duoRoleFill !== false;
  const drySkinFilter = input.drySkinFilter === true;
  const drySkinGroups = String(input.drySkinGroups ?? "");
  const drySkinTags = String(input.drySkinTags ?? "");

  // 勾选池会清空/锁定角色，所以这两个必须在它之前就绪（纯函数，不动 RNG 序列）
  const selectedRaw = typeof input.selectedRoles === "string"
    ? parseSelectedRoles(input.selectedRoles)
    : (input.selectedRoles ?? []);
  let selectedRoles = selectedRaw.filter(Boolean);
  let forceRole = String(input.forceRole ?? "").trim();

  // ── v6.7.0：勾选池「每次运行自动随机」─────────────────────────────
  // 勾了若干条（姿势 / 艺术 / 特写 / 武器）并打开总开关后，**每一次 draw** 从这里
  // 换一条 —— 等价于"手动套用那一条"。必须在所有场景逻辑之前落成
  // `forced["n_canon"]`：forced 是最高优先，scene_pick（整库随机）天然让路。
  // ⚠️ 用户自己给了 forced["n_canon"] 时不动（显式 > 面板勾选池）。
  // ⚠️ 用独立 RNG（seed >= 0 时同 seed 同一条），不改动主序列的抽取轨迹。
  const pickPoolMode = String(input.pickPoolMode ?? "").trim();
  const pickPoolIds = String(input.pickPoolIds ?? "").trim();
  if (pickPoolMode && pickPoolIds && !("n_canon" in forced)) {
    const ids = pickPoolIds.split(",").map((s) => s.trim()).filter(Boolean);
    const valid = ids.filter((id) => sceneIndex().has(id));
    if (valid.length) {
      const prng = seeded ? new WardrobeRandom(seed!) : new WardrobeRandom();
      const picked = valid[prng.randrange(valid.length)];
      forced.n_canon = picked;
      const scene = sceneIndex().get(picked);
      const labels: Record<string, string> = { pose: "姿势库", art: "艺术构图", near: "特写搭配", weapon: "武器场景" };
      notes.push(
        `勾选池随机（${labels[pickPoolMode] ?? pickPoolMode} ${valid.length} 条）→ 本次抽到「${scene?.zh ?? picked}」`,
      );
      // 档位对齐：只升不降（否则勾选池里放 L3 特写、档位停在 sfw 会被闸门静默拦掉）
      const needLv = Number(scene?.level ?? 0) || 0;
      if (needLv > lv) {
        const oldKey = levelKey;
        lv = needLv;
        levelKey = resolveLevel(levelKeyForNum(lv) || oldKey);
        notes.push(
          `勾选池：该场景要求 L${lv} → 档位已从 ${levelLabel(oldKey)} 升到 ${levelLabel(levelKey)}（只升不降）`,
        );
      }
      const profile = nearSlimProfile(scene);
      if (profile) {
        weights = slimWeightsForNear(weights, scene ?? null);
        notes.push(
          `特写收紧取景：关 ${profile.sections.length} 段 / 清 ${profile.fields.length} 个字段 / 人数钉死「${
            String(scene?.count_lock ?? "1girl, solo")
          }」`,
        );
        if (profile.dropRole) {
          selectedRoles = [];
          forceRole = "";
          locks.add("role");
          notes.push("特写收紧取景：画框里没有脸 → 已清空角色并锁住 role");
        }
      }
    } else {
      notes.push("⚠️ 勾选池里的 id 全都不在场景库（可能删过）→ 本次忽略勾选池");
    }
  }

  // v5.0.1：同字段只能有一个「必现」—— 必须在 forcedPoseLevel 之前降级
  notes.push(...enforceOptionMutex(weights));

  // v4.3.0：点名越档词 → 整张图按该词档位抽（档位闸门本身不拆）
  const needLv = forcedPoseLevel(weights);
  if (needLv > lv) {
    const oldLv = lv;
    const oldKey = levelKey;
    lv = needLv;
    levelKey = resolveLevel(levelKeyForNum(lv) || oldKey);
    notes.push(
      `档位按点名词条自动上调：L${oldLv} ${levelLabel(oldKey)} → L${lv} ${levelLabel(levelKey)}` +
        "（词条档位高于所选档位，本张整体按新档抽取）",
    );
  }

  // v4.2.1：点名了性内容 → 本次不自动套场景（自动场景的人数/闭麦会覆盖点名项）
  const forcedPoseFields = forcedPoseWeightFields(weights);
  const blockAutoScene = forcedPoseFields.length > 0 && !userPinnedScene(weights, forced, locks);

  const baseProb =
    typeof input.baseProb === "number" && Number.isFinite(input.baseProb) && input.baseProb > 0
      ? input.baseProb
      : DEFAULT_BASE_PROB;
  const rawCap = input.tagCap;
  const autoCap =
    rawCap === undefined || rawCap === null || rawCap === "自动" || String(rawCap).trim() === "";
  const fixedCap = autoCap ? 0 : Math.trunc(Number(rawCap)) || 0;

  const enabled = enabledOrDefault(input.enabledSections);
  if (!enabled.has("count")) notes.push("①数量与身份段已关闭 —— 正文不含人数标签，请确认上游是否补齐");

  const badWeights = validateWeights(weights);
  if (badWeights.length) notes.push(...badWeights.slice(0, 6));

  const roleFavOnly = Boolean(input.roleFavOnly);
  const favorites = input.favorites ?? [];
  const favoritesCount = favorites.length;
  const appearanceFollow = input.appearanceFollow !== false;
  const hairFollow = input.hairFollow !== false;
  const hairPicks = input.hairPicks ?? {};
  const outfitStyle = input.outfitStyle ?? "随机";
  const worksFilter = input.roleWorks
    ? Array.isArray(input.roleWorks)
      ? input.roleWorks
      : String(input.roleWorks).split(/[|;\n,，]/).map((s) => s.trim()).filter(Boolean)
    : [];
  const worksResolved = worksFilter.length
    ? (() => {
        const known = new Set<string>();
        for (const work of requireWardrobeData("characters").works) {
          for (const key of [work.id, work.en, work.zh]) known.add(String(key ?? "").toLowerCase());
        }
        return worksFilter.map((raw) => {
          const key = raw.trim().toLowerCase();
          const match = requireWardrobeData("characters").works.find(
            (w) => w.id.toLowerCase() === key || w.en.toLowerCase() === key || w.zh.toLowerCase() === key,
          );
          return match?.id ?? (known.has(key) ? key : "");
        }).filter(Boolean);
      })()
    : [];
  if (worksFilter.length && worksResolved.length === 0) {
    notes.push(`⚠️ 作品串没认出来：\`${worksFilter.join("|")}\`（可用作品 slug / 英文名 / 中文名）`);
  }

  const sceneCoin = new WardrobeRandom(
    deriveSeed(seeded ? seed! : Math.floor(Math.random() * 0x3fffffff) + 1, "scene_level", 0),
  ).random();
  const variantSeed = seeded ? seed! : Math.floor(Math.random() * 0x3fffffff) + 1;
  const variantPick = seeded
    ? new WardrobeRandom(deriveSeed(seed!, "variant", 0)).random()
    : Math.random();

  let rng = seeded ? new WardrobeRandom(seed!) : new WardrobeRandom();

  const onePass = (
    passRng: WardrobeRandom,
    effP: number,
    variantPickValue: number | undefined,
    variantSeedValue: number,
  ): [Record<string, unknown>, Drawn5[], string[]] => {
    // v4.4.6：点名了正戏动作 / 主题 → 闭麦「动态动作」与「情绪」
    // （日常动作词在 CLIP 里权重更高，会把点名的长尾动作抢走）
    const skipFields = hasForcedSexContent(weights) ? new Set(["action", "emotion"]) : new Set<string>();
    const st: Record<string, unknown> = {};
    const dr: Drawn5[] = [];
    const nt: string[] = [];
    const pre = new Map<string, Pick3>();
    const F = forced;
    const preRng = passRng.clone();
    // v4.3.0：被调过权重的字段一律必抽（中间值才有意义）
    const tuned = tunedWeightFields(weights);
    // v6.16.0：`n_canon` 在段序末尾（canon 段），而 `outfit` 在 ⑥ cloth_sfw ——
    // 抽整套服装时 `st.n_canon` **永远是空的**。显式套用（面板 / 勾选池 /
    // 权重 3.0）的场景要**提前**算出 place 锚点，否则泳装硬禁按随机 place 算
    // （实测显式「修道院回廊」时锚点算成 beach → 泳装硬禁失效）。
    const pinnedPlace = scenePlace(pinnedSceneId(weights, F, lv));
    /** 服装风格判据用的 state 视图：有显式场景就换成场景自带的 place。 */
    const anchorSt = (s: Record<string, unknown>): Record<string, unknown> => {
      if (!pinnedPlace) return s;
      if (String(s.place ?? "") === pinnedPlace) return s;
      return { ...s, place: pinnedPlace };
    };

    const prePlace = () => {
      const key = "place";
      const found = fieldByKey(key);
      if (!found) return;
      const { section, field } = found;
      if (!enabled.has(section) || locks.has(key)) return;
      if (has(F, key)) {
        const en = F[key];
        const zh = (field.opts ?? []).find(([, e]) => e === en)?.[0] ?? en;
        pre.set(key, [zh, en, optionLevel(key, en)]);
        st[key] = en;
        return;
      }
      const sw = sectionWeight(weights, section);
      const fw = fieldWeight(weights, key);
      if (sw <= 0 || fw <= 0) return;
      const pool = eligibleOptions(key, lv);
      if (!pool.length) return;
      const forcedPool =
        rolePick && CHAR_APPEAR_FIELDS.has(key) ? [] : forcedOptionPool(pool, key, weights);
      if (!(field.req || fw >= WEIGHT_MAX || forcedPool.length || tuned.has(key))) {
        if (!(passRng.random() < clampProb(effP * sw * fw))) return;
      }
      const pick = weightedPick(passRng, forcedPool.length ? forcedPool : pool, (it) =>
        optionWeight(weights, key, it[1]) * sw * fw * fieldOptionBias(key, outfitStyle, it[1]),
      );
      if (!pick) return;
      pre.set(key, pick);
      st[key] = pick[1];
      if (forcedPool.length) {
        const list = (st._forced_tags as Array<[string, string, string]> | undefined) ?? [];
        list.push([key, pick[0], pick[1]]);
        st._forced_tags = list;
      }
    };

    const preOutfit = () => {
      for (const key of ["outfit", "top", "bottom"]) {
        if (has(st, key) || locks.has(key)) continue;
        const found = fieldByKey(key);
        if (!found) continue;
        const { section, field } = found;
        if (!enabled.has(section)) continue;
        if (has(F, key)) {
          const en = F[key];
          const zh = (field.opts ?? []).find(([, e]) => e === en)?.[0] ?? en;
          pre.set(key, [zh, en, optionLevel(key, en)]);
          st[key] = en;
          continue;
        }
        const sw = sectionWeight(weights, section);
        const fw = fieldWeight(weights, key);
        if (sw <= 0 || fw <= 0) continue;
        let pool = eligibleOptions(key, lv);
        const forcedPool =
          rolePick && CHAR_APPEAR_FIELDS.has(key) ? [] : forcedOptionPool(pool, key, weights);
        // 显式指令 > 风格收敛：有必现项时不再做风格收窄/剔除
        // v6.16.0：整套服装走 `anchorSt()` —— 显式场景的 place 才是锚点
        // （抽服装时 state 里还没有 n_canon）。
        const ast = key === "outfit" ? anchorSt(st) : st;
        if (!forcedPool.length) {
          if (key === "outfit") pool = allowedOutfit(pool, outfitStyle);
          const sbans = styleBans(ast, key, outfitStyle);
          if (sbans.size) {
            const kept = pool.filter((it) => !sbans.has(it[1]));
            if (kept.length && kept.length !== pool.length) {
              if (key === "outfit") {
                const swim = swimOutfits();
                const nSwim = pool.filter((it) => sbans.has(it[1]) && swim.has(it[1])).length;
                if (nSwim && pinnedPlace) {
                  nt.push(`场景锚点（${pinnedPlace}）→ 整套服装剔除 ${nSwim} 项泳装（非泳装场景硬禁）`);
                }
              }
              pool = kept;
            } else if (kept.length) {
              pool = kept;
            }
          }
        }
        if (!pool.length) continue;
        const lb = layerBias(st, key, outfitStyle);
        if (!(field.req || fw >= WEIGHT_MAX || forcedPool.length || tuned.has(key))) {
          if (!(preRng.random() < clampProb(effP * sw * fw * lb))) continue;
        }
        const pick = weightedPick(preRng, forcedPool.length ? forcedPool : pool, (it) =>
          optionWeight(weights, key, it[1]) * sw * fw * styleBias(ast, key, it[1], outfitStyle),
        );
        if (!pick) continue;
        pre.set(key, pick);
        st[key] = pick[1];
        if (forcedPool.length) {
          const list = (st._forced_tags as Array<[string, string, string]> | undefined) ?? [];
          list.push([key, pick[0], pick[1]]);
          st._forced_tags = list;
        }
      }
    };

    const preHands = () => {
      for (const key of ["arms_hands", "pose_risque"]) {
        if (has(st, key) || locks.has(key)) continue;
        const found = fieldByKey(key);
        if (!found) continue;
        const { section, field } = found;
        if (!enabled.has(section)) continue;
        if (has(F, key)) {
          const en = F[key];
          const zh = (field.opts ?? []).find(([, e]) => e === en)?.[0] ?? en;
          pre.set(key, [zh, en, optionLevel(key, en)]);
          st[key] = en;
          continue;
        }
        const sw = sectionWeight(weights, section);
        const fw = fieldWeight(weights, key);
        if (sw <= 0 || fw <= 0) continue;
        let pool = eligibleOptions(key, lv);
        if (!pool.length) continue;
        const forcedPool =
          rolePick && CHAR_APPEAR_FIELDS.has(key) ? [] : forcedOptionPool(pool, key, weights);
        const bans = forcedPool.length
          ? new Set<string>()
          : new Set([...bansFor(st, key), ...styleBans(st, key, outfitStyle)]);
        if (bans.size) {
          const kept = pool.filter((it) => !bans.has(it[1]));
          if (kept.length && kept.length !== pool.length) {
            nt.push(`上肢单槽：${field.lab || key} 剔除 ${pool.length - kept.length} 项（手已被占用）`);
            pool = kept;
          }
        }
        const take = field.req || fw >= WEIGHT_MAX || forcedPool.length || tuned.has(key)
          ? true
          : preRng.random() < clampProb(effP * sw * fw * layerBias(st, key, outfitStyle));
        if (!take) continue;
        const pick = weightedPick(preRng, forcedPool.length ? forcedPool : pool, (it) =>
          optionWeight(weights, key, it[1]) *
          sw *
          fw *
          biasFor(st, key, it[1]) *
          styleBias(st, key, it[1], outfitStyle) *
          fieldOptionBias(key, outfitStyle, it[1]),
        );
        if (!pick) continue;
        pre.set(key, pick);
        st[key] = pick[1];
        if (forcedPool.length) {
          const list = (st._forced_tags as Array<[string, string, string]> | undefined) ?? [];
          list.push([key, pick[0], pick[1]]);
          st._forced_tags = list;
        }
      }
    };

    prePlace();
    preOutfit();
    preHands();

    for (const section of requireWardrobeData("pools").sections) {
      if (!enabled.has(section.id)) continue;
      const sw = sectionWeight(weights, section.id);
      if (sw <= 0) continue;
      for (const field of section.fields) {
        const key = field.key;
        if (key === "role") continue;
        if (locks.has(key)) continue;
        if (skipFields.has(key)) {
          if (!st._action_muted) {
            st._action_muted = true;
            nt.push("动作优先：已点名性行为/主题 → 本次不随机抽「动态动作」与「情绪」（日常动作词会压掉点名的动作）");
          }
          continue;
        }
        if (pre.has(key)) {
          const [zh, en, num] = pre.get(key)!;
          st[key] = en;
          dr.push([key, zh, en, num, optionWeight(weights, key, en)]);
          continue;
        }
        if (has(F, key)) {
          st[key] = F[key];
          continue;
        }
        if (field.type === "text" || !field.opts?.length) continue;

        const fw = fieldWeight(weights, key);
        if (fw <= 0) continue;

        let pool = eligibleOptions(key, lv);
        // v4.2.1：点名性行为 → 先把人数抬到能成立的下限（在人数相容过滤之前）
        if (SEX_CONTENT_FIELDS.includes(key) && !st._sex_count_fix) {
          st._sex_count_fix = true;
          const target = forcedSexCountTarget(weights);
          const current = String(st.count ?? "");
          const countForced = ((st._forced_tags as Array<[string, string, string]> | undefined) ?? []).some(
            (row) => row[0] === "count",
          );
          const curOk = countForced || countSatisfies(current, target);
          if (target && !curOk) {
            if (countForced) {
              nt.push(`⚠️ 性行为已点名必现，但人数被点名成 \`${current}\` —— 两者矛盾，本次按人数走（性行为可能立不起来）`);
            } else {
              st.count = target;
              nt.push(`性行为已点名必现 → 人数由 \`${current || "(空)"}\` 抬到 \`${target}\``);
            }
          }
        }
        if (
          PARTNER_GATED_FIELDS.includes(key) &&
          !(selectedRoles.length || forceRole) &&
          !countHasPartner(String(st.count ?? ""))
        ) {
          const kept = pool.filter((it) => SOLO_OK_PARTNER_OPTS.has(String(it[1]).trim().toLowerCase()));
          if (kept.length !== pool.length) {
            nt.push(`人数相容：${field.lab || key} 剔除 ${pool.length - kept.length} 项需要伴侣的选项（当前 solo）`);
            pool = kept;
          }
          if (!pool.length) continue;
        }
        // v4.5.43：穿戴式 / 扶她只在双女里抽取（用户显式点名时例外）
        const toyNamed = pool.some(
          (it) => optionWeight(weights, key, String(it[1])) >= WEIGHT_MAX && YURI_TOY_TAGS.has(String(it[1]).trim().toLowerCase()),
        );
        if (key === "n_theme" && !toyNamed && !isYuriCount(String(st.count ?? ""))) {
          const kept = pool.filter((it) => !YURI_TOY_TAGS.has(String(it[1]).trim().toLowerCase()));
          if (kept.length !== pool.length) {
            nt.push(
              `穿戴式只在双女里抽取：${field.lab || key} 剔除 ${pool.length - kept.length} 项（当前 ${String(st.count ?? "") || "(空)"}）`,
            );
            pool = kept;
          }
          if (!pool.length) continue;
        }
        if (key === "outfit") pool = allowedOutfit(pool, outfitStyle);
        if (key === "n_canon") {
          if (blockAutoScene) {
            if (!st._auto_scene_skipped) {
              st._auto_scene_skipped = true;
              const labels = forcedPoseFields
                .map((k) => fieldByKey(k)?.field.lab || k)
                .join("、");
              nt.push(
                `已点名 ${labels}（权重 3.0）→ 本次不自动套场景（自动场景的人数/闭麦/写死值会覆盖点名项；要场景请在面板显式套用）`,
              );
            }
            continue;
          }
          pool = canonPoolForDraw(pool, lv, weights);
          const [layered, note] = sceneLevelLayered(pool, lv, weights, sceneCoin);
          pool = layered;
          if (note) nt.push(note);
        }
        if (!pool.length) continue;

        // v6.16.0：整套服装走同一个 `anchorSt()`（显式场景的 place 为锚点）。
        // 旧写法读 `st.n_canon` —— `canon` 段在段序末尾，抽服装时它永远是空的，
        // 等于没生效。
        const bst = key === "outfit" ? anchorSt(st) : st;
        let bans = new Set([...bansFor(bst, key), ...styleBans(bst, key, outfitStyle)]);
        // 点名了「体位」时，动作候选还要额外避让那一条（以及它避让的动作）
        if (key === "n_act") {
          const forcedPos = forcedOptionPool(fieldByKey("n_pos")?.field.opts ?? [], "n_pos", weights);
          if (forcedPos.length === 1) {
            bans = new Set([...bans, ...bansFor({ ...st, n_pos: forcedPos[0][1] }, key)]);
            for (const it of pool) {
              if (bansFor({ ...st, n_act: it[1] }, "n_pos").has(forcedPos[0][1])) bans.add(it[1]);
            }
          }
        }
        if (bans.size) {
          const lostForced = pool
            .filter((it) => bans.has(it[1]) && optionWeight(weights, key, it[1]) >= WEIGHT_MAX)
            .map((it) => it[1]);
          const kept = pool.filter((it) => !bans.has(it[1]));
          if (kept.length && kept.length !== pool.length) {
            nt.push(`联动：${field.lab || key} 剔除 ${pool.length - kept.length} 项矛盾的候选`);
            if (lostForced.length) {
              nt.push(`⚠️ 「${field.lab || key}」点名的 ${lostForced.join("、")} 与当前状态矛盾，本次未生效`);
            }
            pool = kept;
          }
        }

        const forcedPool =
          rolePick && CHAR_APPEAR_FIELDS.has(key) ? [] : forcedOptionPool(pool, key, weights);

        let take: boolean;
        if (field.req || fw >= WEIGHT_MAX || forcedPool.length || tuned.has(key)) take = true;
        else if (key === "n_canon") {
          // v5.0.1：概率抽签改为明确开关；这里仍然消耗一次随机数，保持序列一致
          passRng.random();
          take = scenePick;
        } else if (
          (key === "outfit" || key === "makeup") &&
          !["", "auto"].includes(resolveChoice(outfitStyle))
        ) {
          take = true;
        } else {
          take = passRng.random() < clampProb(effP * sw * fw * layerBias(st, key, outfitStyle));
        }
        if (!take) continue;

        // v6.16.0：整套服装的锚点换成显式场景的 place（与剔除同一视图）
        const sst = key === "outfit" ? anchorSt(st) : st;
        const pick = weightedPick(passRng, forcedPool.length ? forcedPool : pool, (it) =>
          optionWeight(weights, key, it[1]) *
          sw *
          fw *
          biasFor(st, key, it[1]) *
          styleBias(sst, key, it[1], outfitStyle) *
          fieldOptionBias(key, outfitStyle, it[1]),
        );
        if (!pick) {
          nt.push(`字段「${field.lab}」候选权重全为 0，本次未抽取`);
          continue;
        }
        st[key] = pick[1];
        dr.push([key, pick[0], pick[1], pick[2], optionWeight(weights, key, pick[1])]);
        if (forcedPool.length) {
          const list = (st._forced_tags as Array<[string, string, string]> | undefined) ?? [];
          list.push([key, pick[0], pick[1]]);
          st._forced_tags = list;
        }
      }
    }

    const presetId = String(st.n_canon ?? "");
    if (presetId && canon().has(presetId)) {
      const fl = new Set<string>([...locks, ...Object.keys(forced)]);
      if (!["", "auto"].includes(resolveChoice(outfitStyle))) fl.add("outfit");
      const filled = applyPreset(st, presetId, lv, weights, fl, passRng, variantPickValue, variantSeedValue);
      if (filled.length) nt.push(`已应用法典场景：${filled.join("、")}`);
    }

    // ── v5.9.0：本轮场景是否带「具体衣物字段」的推荐服装 ────────────────
    // 判据用 `_preset_fields` ∩ GARMENT_FIELDS，而不是直接查 scenes.json：
    // applyPreset 已经过档位 / 权重 0 / 锁定 / 3.0 四道闸门，只有**本轮真的写进
    // state** 的字段才算。必须存进 st（collectWithFeat 读不到局部变量）。
    st._scene_has_outfit = Boolean(
      st.n_canon &&
        ((st._preset_fields as string[] | undefined) ?? []).some((key) => GARMENT_FIELDS.includes(key)),
    );
    // ── v6.6.1：场景点名不要衣服（全裸 / 换装中途）─────────────────────
    // 只认"主体衣物"三件：只闭麦 socks/shoes/accessory 不算（沙滩赤足照样穿套装）。
    const sceneDropFields = new Set(sceneIndex().get(String(st.n_canon ?? ""))?.drop_fields ?? []);
    st._scene_no_outfit = Boolean(
      st.n_canon && ["outfit", "top", "bottom"].some((key) => sceneDropFields.has(key)),
    );

    // v4.2.0：报告里如实说明「点名的 3.0 是否真的进了正文」
    const forcedTags = (st._forced_tags as Array<[string, string, string]> | undefined) ?? [];
    const overrode = new Set((st._preset_overrode_forced as string[] | undefined) ?? []);
    const NO_EMIT = new Set(["n_canon", "n_extra", "nl"]);
    const effectiveForced = forcedTags.filter((row) => !overrode.has(row[0]) && !NO_EMIT.has(row[0]));
    if (effectiveForced.length) {
      nt.push(`按选项权重 ${WEIGHT_MAX} 强制出现：${effectiveForced.map((row) => row[1]).join("、")}`);
    }
    if (overrode.size) {
      nt.push(
        `场景表情优先（L${canonLevel(presetId)} 场景）→ 权重点名的 ${forcedTags
          .filter((row) => overrode.has(row[0]))
          .map((row) => row[1])
          .join("、")} 已让路`,
      );
    }

    const sel = expandRoles(selectedRoles);
    let triggers: string[] = [];
    let autoRole = false;
    if (!rolePick) {
      const fr = String(forceRole ?? "").trim();
      if (fr) nt.push(`已勾选「不指定角色」→ 手填的 \`${fr}\` 本次不生效（清空「指定角色」或取消勾选即恢复）`);
      if (sel.length) nt.push(`已勾选「不指定角色」→ 角色库里已选的 ${sel.length} 位本次不生效（取消勾选即恢复）`);
      nt.push("已勾选「不指定角色」→ 不抽角色，发色 / 瞳色 / 体型 / 发型全部按词库权重抽取");
    } else if (forceRole) {
      triggers = expandRoles([forceRole]);
      if (sel.length) nt.push("手填角色已覆盖角色库里的选择");
      if (sceneSaysNoRole(st.n_canon)) {
        nt.push("⚠️ 该场景声明「画框里没有脸」，但手填了角色 —— 角色名会把镜头拉回脸部，建议清空「指定角色」");
      }
    } else if (sel.length) {
      triggers = sel;
      if (sceneSaysNoRole(st.n_canon)) {
        nt.push("⚠️ 该场景声明「画框里没有脸」，但角色库里选了角色 —— 角色名会把镜头拉回脸部，建议取消选择");
      }
    } else if (locks.has("role")) {
      nt.push("角色字段已锁定 → 不自动抽角色（特写搭配用这招把画框锁在局部）");
    } else if (sceneSaysNoRole(st.n_canon)) {
      nt.push("场景声明「画框里没有脸」→ 不自动抽角色（角色名会把镜头拉回面部）；要角色请在面板里显式选择");
    } else {
      const want = girlCountFor(String(st.count ?? ""));
      let got = pickRandomRoles(passRng, lv, want, worksResolved, roleFavOnly, favorites);
      if (!got.length && roleFavOnly && worksResolved.length) {
        got = pickRandomRoles(passRng, lv, want, [], true, favorites);
        if (got.length) nt.push(`⚠️ 指定作品 ∩ 收藏为空 → 已退化为「只在收藏内」随机（${got.length} 位）`);
      }
      if (!got.length && roleFavOnly) {
        got = pickRandomRoles(passRng, lv, want, worksResolved, false, favorites);
        if (!got.length && worksResolved.length) got = pickRandomRoles(passRng, lv, want);
        if (got.length) {
          nt.push(
            "⚠️ 收藏池在当前档位没有可用角色" +
              (favoritesCount === 0 ? "（收藏 0 位）" : `（收藏 ${favoritesCount} 位）`) +
              ` → 已回退到普通随机（${got.length} 位）`,
          );
        }
      }
      if (!got.length && worksResolved.length) {
        got = pickRandomRoles(passRng, lv, want);
        if (got.length) nt.push(`⚠️ 指定的作品在当前档位下没有可用角色 → 已回退全库随机（${got.length} 位）`);
      }
      if (got.length) {
        triggers = got;
        autoRole = true;
        const src = worksResolved.length && roleFavOnly
          ? `作品 ${worksResolved.map((w) => `\`${w}\``).join("/")} ∩ 收藏`
          : worksResolved.length
            ? `作品 ${worksResolved.map((w) => `\`${w}\``).join("/")}`
            : roleFavOnly
              ? "收藏"
              : "全库";
        nt.push(`未选角色 → 从${src}按人数组合抽了 ${got.length} 位：${got.map((g) => `\`${g}\``).join("、")}`);
      }
    }

    if (triggers.length) {
      // ── v6.6.0：双女自动补位 ─────────────────────────────────────
      // 「只选了 1 位角色 + 双女/多女人数」= 模型只能把同一个人画两遍。
      // 只在开关打开时消耗 rng（关闭态零漂移）；补进来的人必须走
      // applySelectedRoles —— 双人外貌/服装靠 `_role_triggers` 逐人绑定。
      let duoFilled = 0;
      if (duoRoleFill && !autoRole && triggers.length < 3) {
        let wantG = Math.min(girlCountFor(String(st.count ?? "")), 3) - triggers.length;
        while (wantG > 0) {
          const [partner, mode] = pickDuoPartner(
            passRng,
            lv,
            triggers[0],
            triggers,
            roleFavOnly,
            worksFilter,
            favorites,
          );
          if (!partner) break;
          triggers.push(partner);
          duoFilled += 1;
          wantG -= 1;
          if (mode === "same_work") {
            nt.push(
              `双女自动补位：同作品「${roleShort(triggers[0])}」→ 补上第二位女性 \`${roleShort(partner)}\`（避免模型把同一个人画两遍）`,
            );
          } else if (mode === "unknown_work") {
            nt.push(
              `⚠️ 双女自动补位：角色 \`${roleShort(triggers[0])}\` 不在角色库里（查不到所属作品）→ 已回退全库随机补位 \`${roleShort(partner)}\``,
            );
          } else {
            nt.push(
              `⚠️ 双女自动补位：角色 \`${roleShort(triggers[0])}\` 的作品里只有她一位女性 → 已回退全库随机补位 \`${roleShort(partner)}\`（两位可能不同世界观）`,
            );
          }
        }
      }
      // v6.6.2：`_count_locked` 读**外层** state（第 2 轮起重试才有值）+ 刚补完位
      // 也不改写人数（count 已写明 2girls，再改写只会替用户升语义）。
      const countLocked = ((outerState._preset_fields as string[] | undefined) ?? []).includes("count");
      nt.push(...applySelectedRoles(st, triggers, lv, !autoRole && !countLocked && duoFilled === 0));
      st._role_count = triggers.length;
      // v5.0.2：报告里说明「哪些角色锁了服装」
      if (!nt.some((x) => x.startsWith("已锁定服装") || x.startsWith("已启用服装"))) {
        const names: string[] = [];
        for (const trigger of triggers.slice(0, 3)) {
          const item = outfitItem(trigger);
          if (item) names.push(`${item.zh || item.id || ""}（${trigger.split(",")[0].trim()}）`);
        }
        if (names.length) {
          if (triggers.length >= 2) {
            nt.push(`已启用服装：${names.join(" / ")} —— 多人时按人绑定成整句（共享服装字段已清空，随机抽不到别的衣服）`);
          } else {
            nt.push(`已锁定服装：${names[0]} —— 本张服装字段全部闭麦，随机抽不到别的衣服`);
          }
        }
      }
    }
    // v4.2.1：角色联动改写人数后，若仍不满足点名性行为的要求，再抬一次
    const sexTarget = forcedSexCountTarget(weights);
    if (
      sexTarget &&
      st._sex_count_fix &&
      !((st._forced_tags as Array<[string, string, string]> | undefined) ?? []).some((row) => row[0] === "count")
    ) {
      const current = String(st.count ?? "");
      if (!countSatisfies(current, sexTarget) && girlCountFor(current) === 1) {
        st.count = sexTarget;
        nt.push(`性行为已点名必现 → 人数由 \`${current}\`（按角色数改写）抬到 \`${sexTarget}\``);
      }
    }

    // ── v6.23.0：服装库池化随机（一次 pass 只解析一次）──────────────────
    // 落点必须在**所有字段抽完之后**：`anchorOf(st)` / `anchorSt(st)` 要的是已落定
    // 的 place 与 n_canon（v6.16.0「锚点算成随机预抽的 place」那个坑的教训）。
    // 解析结果存进 st，供 `collectWithFeat` 里的单人路径复用 —— 三处调用点必须
    // 共用同一个 pick（设计稿不变式 2）。
    const libPick: LibraryPick | null = (() => {
      const picked = resolveLibraryPick(lv, seed, st, outfitStyle);
      if (!picked.on) return null;
      if (picked.why) nt.push(picked.why);
      return picked;
    })();
    if (libPick) st._lib_pick = libPick;

    if (st.role) {
      if (triggers.length >= 2) {
        const forcedKeys = new Set(((st._forced_tags as Array<[string, string, string]> | undefined) ?? []).map((f) => f[0]));
        const dynamic = new Set<string>((st._nl_dynamic as Set<string> | undefined) ?? []);
        const duoAppearance = appearanceFollow ? duoAppearanceText(triggers) : "";
        if (duoAppearance) {
          st._duo_appearance = duoAppearance;
          dynamic.add(duoAppearance.trim().toLowerCase());
          for (const key of ["hair_color", "eyes_color"]) {
            if (!forcedKeys.has(key) && st[key]) st[key] = "";
          }
          st._appearance = "duo";
          nt.push(`多位角色：外貌按人绑定（${triggers.join(" / ")}）`);
        } else {
          st._appearance = "multi";
          nt.push("多位角色：已跳过外貌对齐（各自保留官方特征）");
        }
        // v6.30.0：让路判据换成「裸体 / 场景主体就是衣物」两种（理由见单人路径）
        const sceneHasOutfit = Boolean(st._scene_has_outfit);
        const duoNude = stateIsNude(st) || sceneClothingIsSubject(st.n_canon);
        const duoOutfit = duoNude ? "" : duoOutfitText(triggers, lv, sceneHasOutfit, libPick);
        if (duoNude && triggers.slice(0, 3).some((t) => outfitItem(t)) &&
            !nt.some((n) => n.includes("角色服装预设让路"))) {
          nt.push("角色服装预设让路：本轮点名裸体或场景主体就是衣物，双人也按此处理");
        }
        if (duoOutfit) {
          st._duo_outfit = duoOutfit;
          dynamic.add(duoOutfit.trim().toLowerCase());
          // 清空集合 = 基础 6 项 ∪ **各人预设的 drop 并集**（漏了袜/鞋会出现两双）
          const duoDrop = new Set(["outfit", "top", "bottom", "cloth_color", "cloth_mat", "cloth_state_sfw"]);
          for (const trigger of triggers.slice(0, 3)) {
            const item = outfitItem(trigger);
            for (const key of item?.drop ?? []) duoDrop.add(key);
          }
          for (const key of [...duoDrop].sort()) {
            if (!forcedKeys.has(key) && st[key]) st[key] = "";
          }
          // v6.30.0：官方预设压过场景推荐服装 → 场景文本里的衣服描述也要清。
          // 只在**这一轮所有人都有预设**时清：有人没预设时，场景那套是那人唯一
          // 的衣服来源，清了就没衣服。
          if (triggers.slice(0, 3).every((t) => outfitItem(t))) {
            const rm = stripSceneClothing(st);
            if (rm.length) {
              st._scene_has_outfit = false;
              if (!nt.some((n) => n.includes("压过场景推荐服装"))) {
                nt.push(
                  `官方预设压过场景推荐服装 → 已清掉场景里的服装描述：${rm.slice(0, 4).join("、")}${
                    rm.length > 4 ? "…" : ""
                  }`,
                );
              }
            }
          }
          nt.push("多位角色：服装按人绑定（各自启用中的预设）");
        } else if (triggers.slice(0, 3).some((t) => outfitItem(t))) {
          nt.push("⚠️ 多位角色：服装预设里没有可写入的标签（或档位不足）→ 共享服装字段按随机处理");
        }
        if (appearanceFollow) {
          const duoFeat = duoFeatText(triggers, seed, lv, sceneHasOutfit, libPick);
          if (duoFeat) {
            st._duo_feat = duoFeat;
            dynamic.add(duoFeat.trim().toLowerCase());
            nt.push("多位角色：官方配件按人绑定");
          }
        }
        if (dynamic.size) st._nl_dynamic = dynamic;
      } else if (!appearanceFollow) {
        st._appearance = "off";
        nt.push("角色外貌对齐已关闭 —— 发色/瞳色按随机与权重决定");
      } else if (!Object.keys(appearanceFor(String(st.role))).length) {
        st._appearance = "nodata";
        nt.push("该角色没有外貌数据（不在 APPEAR 表，角色库里也没特征 tags）—— 发色瞳色交给模型自己认");
      } else {
        const changed = applyAppearance(st, weights);
        st._appearance = changed.length ? "applied" : "blocked";
        if (changed.length) nt.push(`角色外貌已对齐（会覆盖发色/瞳色等选项权重）：${changed.join("、")}`);
      }
    }

    const hp = hairPicks;
    const explicitHair = HAIR_STYLE_FIELDS.some(
      (k) => ![HAIR_PICK_AUTO, ""].includes(String(hp[k] ?? HAIR_PICK_AUTO).trim()),
    );
    if (st.role) {
      if (triggers.length >= 2) {
        st._hair_style = "multi";
      } else if (explicitHair) {
        const changed = applyHairStyle(st, weights, hp);
        st._hair_style = changed.length ? "picked" : "blocked";
        if (changed.length) nt.push(`发型按选择器指定：${changed.join("、")}`);
      } else if (!hairFollow) {
        st._hair_style = "off";
        nt.push("角色发型对齐已关闭 —— 发型按随机与权重决定");
      } else if (!Object.keys(hairStyleFor(String(st.role))).length) {
        st._hair_style = "nodata";
        nt.push("该角色没有官方发型数据 —— 发型交给随机");
      } else {
        const changed = applyHairStyle(st, weights);
        st._hair_style = changed.length ? "applied" : "blocked";
        if (changed.length) nt.push(`角色发型已对齐（长度 / 束法 / 卷度）：${changed.join("、")}`);
      }
    } else if (explicitHair) {
      const changed = applyHairStyle(st, weights, hp);
      st._hair_style = changed.length ? "picked" : "blocked";
      if (changed.length) nt.push(`发型按选择器指定（本次不抽角色）：${changed.join("、")}`);
    }

    const breast = String(input.breastSize ?? "").trim();
    const breastMap: Record<string, string> = {
      平胸: "flat chest",
      小胸: "small breasts",
      中等: "medium breasts",
      大胸: "large breasts",
      巨乳: "huge breasts",
      爆乳: "gigantic breasts",
    };
    const breastEn = breastMap[breast];
    if (breastEn) {
      st.figure = breastEn;
      st._breast_size = breastEn;
      nt.push(`胸部大小：身材轮廓锁定为「${breast}」（${breastEn}）`);
    } else if (input.bigBreasts) {
      st.figure = "huge breasts";
      st._big_breasts = true;
      nt.push("巨乳开关：身材轮廓锁定为「巨乳」（huge breasts）（旧版开关兼容，建议改用「胸部大小」下拉）");
    }

    const ban2 = applyBans(st, presetId);
    if (ban2.length) nt.push(`禁项·参数复核后清空：${ban2.join("、")}`);

    const cleared = sanitize(st, weights);
    if (cleared.length) nt.push(`互斥消解清空：${cleared.join("、")}`);

    // v4.2.2：人数 ↔ 穿戴式道具联动（放在消解之后：sanitize 会清矛盾项）
    for (const note of applyCountToyRule(st, lv, weights)) nt.push(note);

    for (const n of colorize(st)) nt.push(n);
    return [st, dr, nt];
  };

  const collectWithFeat = (st: Record<string, unknown>, extraBody: string): string[] => {
    let eb = extraBody;
    // v4.4.0：复杂词条的自然语言补充句（只对点名且抽中的词条生效）
    let hint = termHintText(st);
    const sceneNl = String(st._scene_nl ?? "").trim();
    if (sceneNl) hint = hint ? `${hint} ${sceneNl}` : sceneNl;
    if (hint) eb = eb.trim() ? `${eb.trim()}, ${hint}` : hint;
    // v4.5.0 / v5.0.7：多人「按人绑定」整句
    for (const key of ["_duo_appearance", "_duo_outfit", "_duo_feat"]) {
      const duo = String(st[key] ?? "").trim();
      if (duo) eb = eb.trim() ? `${eb.trim()}, ${duo}` : duo;
    }
    // ── v5.0.13：角色服装预设（**不受「外貌对齐」管辖**）─────────────────
    // 服装是用户手选的，不是"跟随"；放在 appearanceFollow 里会让"只想关发色/
    // 瞳色"的人静默丢掉服装预设。标签走 body 通道（标签区末尾、自然语言句之前）。
    let obody = "";
    if (Number(st._role_count ?? 1) < 2) {
      // v5.1.0：角色预设 > 服装库 > 随机；v5.9.0：场景带推荐服装时库可整套让路
      let oex: string[];
      let odrop: string[];
      let oset: Record<string, string>;
      [oex, odrop, oset] = effectiveOutfit(
        String(st.role ?? ""),
        lv,
        Boolean(st._scene_has_outfit),
        (st._lib_pick as LibraryPick | null | undefined) ?? null,
      );
      // v6.30.0：官方预设启用后**最高权重** —— 场景自带的推荐服装（浴衣 / 婚纱 /
      // 校服 / 泳装 / 浴巾 / 只穿一件）一律失效。两种例外与裸体场景同档：
      //   ① `stateIsNude()` —— 点名裸体（含 L3/L4 姿势内容包补进来的）；
      //   ② `sceneClothingIsSubject()` —— 鞋跟特写 / 丝袜 / 换装中这类，
      //      主体就是那块布料，压掉之后场景本身不成立。
      const nudeNow = stateIsNude(st);
      const presetYields = nudeNow || sceneClothingIsSubject(st.n_canon);
      if (oex.length && presetYields) {
        oex = [];
        odrop = [];
        oset = {};
        // 密度重试每轮都会走到这里 —— 只报一次（按 notes 去重，
        // 不能只靠 st 上的 flag：每轮 _one_pass 都是新 state）
        if (!notes.some((n) => n.includes("角色服装预设让路"))) {
          notes.push(
            `角色服装预设让路：本轮${
              nudeNow
                ? "点名裸体（场景或档位内容包），穿与不穿不能同时成立"
                : "的主体就是衣物（特写 / 丝袜 / 换装中），压掉之后场景不成立"
            }`,
          );
        }
      } else if (oex.length) {
        // 预设赢下这一轮 → 场景自己的衣服描述必须同步清掉：结构化字段由下面的
        // `odrop` 清，文本（`n_extra` / `scene_nl`）走这里，否则「她把白婚纱穿在
        // 身上」会和预设标签一起进正文。
        const rm = stripSceneClothing(st);
        if (rm.length) {
          st._scene_has_outfit = false;
          if (!notes.some((n) => n.includes("压过场景推荐服装"))) {
            notes.push(
              `官方预设压过场景推荐服装 → 已清掉场景里的服装描述：${rm.slice(0, 4).join("、")}${
                rm.length > 4 ? "…" : ""
              }`,
            );
          }
        }
      }
      if (oex.length) {
        obody = oex.join(", ");
        st._outfit_tags = obody;
      }
      for (const key of odrop) st[key] = "";
      // set 排在 drop 之后：同一字段既 drop 又 set 时以 set 为准
      for (const [key, value] of Object.entries(oset)) st[key] = value;
    }
    if (appearanceFollow && Number(st._role_count ?? 1) < 2) {
      const [featRaw, dropList, setMap] = charFeatFor(String(st.role ?? ""), seed);
      let feat = featRaw;
      const drops = dropList;
      const sets = setMap;
      const explicit = new Set((st._hair_picks_explicit as string[] | undefined) ?? []);
      if (feat.length && explicit.has("hair_len")) feat = feat.filter((x) => !HAIR_LEN_TAGS.has(x));
      if (feat.length && explicit.has("hair_tie")) feat = feat.filter((x) => !HAIR_TIE_TAGS.has(x));
      if (feat.length) {
        // v5.4.1：自定义角色 / `body: true` 的内置角色走 body 通道（词库外标签
        // 拼 tail 会排到 scene_nl 之后被 T5 当散文读），其余保持原样拼 tail。
        if (featGoesBody(String(st.role ?? ""))) {
          obody = obody.trim() ? `${obody.trim()}, ${feat.join(", ")}` : feat.join(", ");
        } else {
          eb = eb.trim() ? `${eb.trim()}, ${feat.join(", ")}` : feat.join(", ");
        }
        st._char_feat = feat.join(", ");
      }
      for (const key of drops) {
        if (explicit.has(key)) continue;
        st[key] = "";
      }
      for (const [key, value] of Object.entries(sets)) st[key] = value;
    }
    return collect(st, eb, obody);
  };

  const extraBody = String(input.extraBody ?? "");
  // Python 的 `state = {}` 在 draw 开头，`_one_pass()` 之后会被整体赋值 —— 于是
  // `_count_locked` 读到的是**上一轮**的结果（第 1 轮恒为空）。必须照抄这个时序。
  let outerState: Record<string, unknown> = {};
  let best:
    | {
        sc: number[];
        state: Record<string, unknown>;
        drawn: Drawn5[];
        stepNotes: string[];
        tags: string[];
        cap: number;
      }
    | null = null;
  const densityNotes: string[] = [];
  let rLo = 0.05;
  let rHi = 1.8;
  let ratio = 1;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (attempt === 0) rng = seeded ? new WardrobeRandom(seed!) : new WardrobeRandom();
    else {
      rng = new WardrobeRandom(deriveSeed(seeded ? seed! : Math.random(), "density", attempt));
    }
    const effP = clampProb(baseProb * ratio);
    const [state, drawn, stepNotes] = onePass(rng, effP, variantPick, variantSeed);
    outerState = state;
    const cap = autoCap ? tagCapFor(String(state.count ?? "")) : fixedCap;
    const tags = collectWithFeat(state, extraBody);
    const n = repairTags(tags, lv, (state._nl_dynamic as Set<string> | undefined) ?? [])[0].length;

    if (!autoCap) {
      best = { sc: [0, 0], state, drawn, stepNotes, tags, cap };
      break;
    }

    const [lo, hi] = tagWindow(String(state.count ?? ""));
    const score = lo <= n && n <= hi ? 0 : n < lo ? lo - n : n - hi;
    const hasScene = Boolean(state.n_canon);
    const sc = lv <= 0 ? [score, hasScene ? 0 : 1] : [hasScene ? 0 : 1, score];
    if (
      best === null ||
      sc[0] < best.sc[0] ||
      (sc[0] === best.sc[0] && sc[1] < best.sc[1])
    ) {
      best = { sc, state, drawn, stepNotes, tags, cap };
    }
    if (score === 0 && (lv <= 0 || hasScene)) break;

    const target = Math.floor((lo + hi) / 2);
    if (n < target) rLo = ratio;
    else rHi = ratio;
    const newRatio = pyRound((rLo + rHi) / 2, 3);
    if (Math.abs(newRatio - ratio) < 1e-3) break;
    ratio = newRatio;
    densityNotes.push(`标签数 ${n}（目标 ${lo}–${hi}）→ 密度 ${ratio} 再试`);
  }

  if (!best) throw new Error("draw 没有产生任何候选结果");
  const chosen = best as {
    sc: number[];
    state: Record<string, unknown>;
    drawn: Drawn5[];
    stepNotes: string[];
    tags: string[];
    cap: number;
  };
  const state = chosen.state;
  const cap = chosen.cap;
  notes.push(...densityNotes);
  notes.push(...chosen.stepNotes);

  const dropped = trimToCap(state, cap, weights);

  const floor = ensureLevelFloor(
    state,
    lv,
    weights,
    new Set([...locks, ...Object.keys(forced)]),
    String(state.n_canon ?? ""),
    new WardrobeRandom(deriveSeed(variantSeed, "level_floor", lv)),
    cap,
    autoCap,
  );
  if (floor.length) {
    notes.push(...floor);
    const clearedAfterFloor = sanitize(state, weights);
    if (clearedAfterFloor.length) notes.push(`保底后消解：${clearedAfterFloor.join("、")}`);
    // v6.12.0：姿势包追加句与 `n_state` 的实际去留对齐
    const nlFix = poseNlResync(state);
    if (nlFix) notes.push(nlFix);
    if (floor[0].includes("补 `") && effectiveLevelOf(state) < lv) {
      notes.push(`高等级保底失效：补的锚点被互斥消解清掉，本张实际 L${effectiveLevelOf(state)} < 选 L${lv}`);
    }
  }

  // v4.3.0：权重 0 = 永不出现。抽取期已排除，但场景写死/角色对齐/保底会绕过它。
  const zeroProtect = new Set<string>([...locks, ...Object.keys(forced)]);
  if (state.role && appearanceFollow) {
    for (const key of CHAR_APPEAR_FIELDS) zeroProtect.add(key);
  }
  const zeroed = sweptZeroWeight(state, weights, zeroProtect);
  if (zeroed.length) notes.push(`权重 0（关闭）清空：${zeroed.join("、")}`);

  let tags = collectWithFeat(state, extraBody);
  const [repairedTags, fixNotes] = repairTags(tags, lv, (state._nl_dynamic as Set<string> | undefined) ?? []);
  tags = repairedTags;

  state._weights_tuned = weightStats(weights).total;

  let report = checkAdmission(tags, state, lv);
  let tries = 0;
  while (report.over_level && tries < (input.maxRetry ?? 8) && Object.keys(forced).length === 0) {
    tries += 1;
    for (const key of report.over_fields) delete state[key];
    for (const key of report.over_fields) {
      const pool = eligibleOptions(key, lv);
      if (!pool.length) continue;
      const pick = weightedPick(rng, pool, (it) => optionWeight(weights, key, it[1]));
      if (pick) state[key] = pick[1];
    }
    tags = collectWithFeat(state, extraBody);
    const [fixed, moreFix] = repairTags(tags, lv, (state._nl_dynamic as Set<string> | undefined) ?? []);
    tags = fixed;
    for (const note of moreFix) if (!fixNotes.includes(note)) fixNotes.push(note);
    report = checkAdmission(tags, state, lv);
  }
  if (tries) notes.push(`超档回滚 ${tries} 轮`);
  if (fixNotes.length) {
    notes.push(`成品自动修复 ${fixNotes.length} 项：${fixNotes.slice(0, 8).join("；")}${fixNotes.length > 8 ? "…" : ""}`);
  }

  // v5.0.3：`_nl_dynamic` 在插件里是 set，HTTP 出口会转成排序后的 list；
  // 这里直接以排序 list 返回，保证同 seed 的 state 可 JSON 对拍。
  if (state._nl_dynamic instanceof Set) {
    state._nl_dynamic = [...(state._nl_dynamic as Set<string>)].sort();
  }
  let outTags = stripRoleWorks(tags, state);
  // v6.5.0：干爽过滤是**最后一步**，只动成品 tag 列表 —— 抽取 / 档位 / 互斥 /
  // 报告全部一字不变，所以关闭态零漂移、开启态也不改随机序列。
  if (drySkinFilter) {
    const [keptTags, removed] = stripSkinMoisture(outTags, drySkinGroups, drySkinTags);
    outTags = keptTags;
    if (removed.length) {
      const shown = removed.slice(0, 8).join("、") + (removed.length > 8 ? "…" : "");
      notes.push(`干爽过滤：剔除 ${removed.length} 项（${shown}）`);
    }
  }
  const outText = outTags.join(", ");
  // v6.23.0：记下本轮池化抽到的套（面板「上次抽到：XX」）。失败静默 ——
  // 这是展示用信息，不能因为它毁掉一次出图；值没变时模块内部不写。
  const pickedOut = (state._lib_pick as LibraryPick | null | undefined) ?? null;
  if (pickedOut?.on && pickedOut.item) setLibraryPoolLast(pickedOut.item.id);
  const drawnItems: WardrobeDrawnItem[] = chosen.drawn.map(([field, zh, en, num, weight]) => ({
    field,
    zh,
    en,
    level: num,
    weight: pyRound(weight, 2),
  }));

  return {
    text: outText,
    state,
    level: levelKey,
    level_num: lv,
    level_label: levelLabel(levelKey),
    cap,
    report: {
      over_level: report.over_level,
      over_fields: report.over_fields,
      notes,
      drawn: drawnItems,
      dropped,
      seeded,
      repaired: fixNotes,
      role_full: ((state._role_triggers as string[] | undefined) ?? []).map(String),
    },
    notes,
    dropped,
    cn_summary: "",
    tags: outTags,
  };
}

/* ------------------------------------------------------------------ *
 * 高等级保底
 * ------------------------------------------------------------------ */

export function levelFloorCandidates(fieldKey: string, lv: number, state: Record<string, unknown>): Array<[string, string]> {
  const found = fieldByKey(fieldKey);
  if (!found) return [];
  const count = String(state.count ?? "");
  const solo = !countHasPartner(count);
  const multi = girlCountFor(count) >= 2;
  const bans = bansFor(state, fieldKey);
  const out: Array<[string, string]> = [];
  const handSlots = handSlot();
  const holders = Object.keys(handSlotState(state)).length > 0;

  for (const [zh, en] of found.field.opts ?? []) {
    if (bans.has(en)) continue;
    if (tagLevel(en) !== lv) continue;
    if (optionLevel(fieldKey, en) > lv) continue;
    if (handSlots[fieldKey]?.includes(en) && holders) continue;
    const low = String(en).trim().toLowerCase();
    if (MULTI_CLEAR_FIELDS.includes(fieldKey) && multi) continue;
    if (solo && PARTNER_GATED_FIELDS.includes(fieldKey) && !SOLO_OK_PARTNER_OPTS.has(low)) continue;
    if (GROUP_ONLY_TAGS.has(low) && !countIsGroup(count)) continue;
    // v4.5.43：穿戴式 / 扶她只在双女里成立
    if (YURI_TOY_TAGS.has(low) && !isYuriCount(count)) continue;
    out.push([zh, en]);
  }
  return out;
}

function effectiveLevelOf(state: Record<string, unknown>): number {
  return effectiveLevelImpl(state);
}

export function ensureLevelFloor(
  state: Record<string, unknown>,
  lv: number,
  weights: WardrobeWeights,
  locks: Set<string>,
  presetId: string,
  rng: WardrobeRandom,
  cap: number | null = null,
  capAuto = false,
): string[] {
  if (lv <= 0) return [];
  const dropped = new Set(sceneIndex().get(String(presetId ?? ""))?.drop_fields ?? []);
  // v6.12.0：姿势库走专属内容包（补整套状态/露出 + 追加文案），不再走下面
  // 「补 1 个锚点」的通用分支 —— 通用分支会补出 `n_pos=upright straddle`
  // 这种与 `pose_base` 打架的姿势。
  // ⚠️ 位置必须在 `real >= lv` 的早退**之前**：随机填充可能已经补了个 `n_act`
  //    把档位数字凑够，但画面还穿着衣服。
  const pack = poseLevelPack(state, lv, weights, locks, dropped, presetId, rng);
  if (pack) {
    // v6.13.0：姿势包是在 `trimToCap` **之后**才写的，容易把标签顶过上限；
    // 人数可能刚被改成双人，所以上限要按**当前人数**重算。
    if (cap) {
      const limit = capAuto ? tagCapFor(String(state.count ?? "")) : Math.trunc(cap);
      const trimmed = trimToCap(state, limit, weights);
      if (trimmed.length) pack.push(`姿势包后裁到上限：${trimmed.join("、")}`);
    }
    return pack;
  }
  const real = effectiveLevelImpl(state);
  if (real >= lv) return [];
  const forcedKeys = new Set(((state._forced_tags as Array<[string, string, string]> | undefined) ?? []).map((f) => f[0]));
  const tried: string[] = [];
  for (const key of LEVEL_FLOOR_ORDER) {
    // v4.2.1：被点名的字段保底不得改写（跳过它继续看后面的载体）
    if (locks.has(key) || dropped.has(key) || forcedKeys.has(key)) continue;
    if (blockedByWeight(weights, key)) continue;
    const found = fieldByKey(key);
    if (!found) continue;
    const cands = levelFloorCandidates(key, lv, state);
    if (!cands.length) {
      tried.push(key);
      continue;
    }
    const pick = weightedPick(rng, cands, (it) => Math.max(0, optionWeight(weights, key, it[1])));
    const chosen = pick ?? cands[0];
    state[key] = chosen[1];
    return [`高等级保底：实际 L${real} < 选 L${lv}，补 \`${found.field.lab || key}\` = ${chosen[0]}（${chosen[1]}）`];
  }
  return [
    `高等级保底：实际 L${real} < 选 L${lv}，但无可用载体（已锁 / 已闭麦：${tried.join("、") || "全部字段"}）—— 本张会低于所选档`,
  ];
}

export function checkAdmission(
  tags: readonly string[],
  state: Record<string, unknown>,
  lv: number,
): { over_level: boolean; over_fields: string[] } {
  void tags;
  const over = Object.entries(state)
    .filter(([key, value]) => !key.startsWith("_") && value && FIELD_SLOT[key] && fieldValueNum(key, String(value)) > lv)
    .map(([key]) => key)
    .sort();
  return { over_level: over.length > 0, over_fields: over };
}
