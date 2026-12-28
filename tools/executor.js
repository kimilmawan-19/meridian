import { discoverPools, getPoolDetail, getTopCandidates } from "./screening.js";
import {
  getActiveBin,
  deployPosition,
  getMyPositions,
  getWalletPositions,
  getPositionPnl,
  claimFees,
  closePosition,
  partialClosePosition,
  searchPools,
} from "./dlmm.js";
import { getWalletBalances, swapToken, buildCloseSettle } from "./wallet.js";
import { studyTopLPers } from "./study.js";
import { addLesson, clearAllLessons, clearPerformance, removeLessonsByKeyword, getPerformanceHistory, pinLesson, unpinLesson, listLessons } from "../lessons.js";
import { setPositionInstruction } from "../state.js";

import { getPoolMemory, addPoolNote, forgetPool, clearVolumeSnapshots } from "../pool-memory.js";
import { addStrategy, listStrategies, getStrategy, setActiveStrategy, removeStrategy } from "../strategy-library.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../token-blacklist.js";
import { blockDev, unblockDev, listBlockedDevs } from "../dev-blocklist.js";
import { addSmartWallet, removeSmartWallet, listSmartWallets, checkSmartWalletsOnPool } from "../smart-wallets.js";
import { getTokenInfo, getTokenHolders, getTokenNarrative } from "./token.js";
import { fetchPoolMarketData } from "./market-data.js";
import { config, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW, computeDeployAmount } from "../config.js";
import { getRecentDecisions } from "../decision-log.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync, spawn } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_CONFIG_PATH = path.join(__dirname, "../user-config.json");
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
import { log, logAction } from "../logger.js";
import { notifyDeploy, notifyClose, notifyPartialClose, notifySwap, notifyAutoSwapFailed } from "../telegram.js";

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function poolDetailTvl(pool) {
  return numberOrNull(pool?.tvl ?? pool?.active_tvl ?? pool?.liquidity);
}

function poolDetailBinStep(pool) {
  return numberOrNull(pool?.dlmm_params?.bin_step ?? pool?.pool_config?.bin_step);
}

function poolDetailFeeActiveTvlRatio(pool) {
  return numberOrNull(pool?.fee_active_tvl_ratio);
}

function poolDetailVolatility(pool) {
  return numberOrNull(pool?.volatility);
}

async function fetchFreshPoolDetail(poolAddress, timeframe = config.screening.timeframe || "5m") {
  const encodedTimeframe = encodeURIComponent(timeframe);
  const filter = encodeURIComponent(`pool_address=${poolAddress}`);
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=1&filter_by=${filter}&timeframe=${encodedTimeframe}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return (data?.data || [])[0] ?? null;
}

// When the LLM omits `volatility`, use the fresh pool value read by the safety check. Without it the
// auto-SL block (it reads args.volatility) was skipped, so no tier stop was injected or capped, and the
// tracked position and its lessons.json record had no volatility (33 of 1,436 closes, 2026-10-01..12-07).
// A volatility the LLM did send is left as is.
export function fillMissingVolatility(args, volatility, timeframe) {
  if (args.volatility != null) return false;
  args.volatility = volatility;
  log("executor", `volatility argument missing: using pool ${timeframe} volatility ${volatility}`);
  return true;
}

export async function validateDeployPoolThresholds(args) {
  let detail;
  try {
    detail = await fetchFreshPoolDetail(args.pool_address);
    if (!detail) throw new Error(`Pool ${args.pool_address} not found`);
  } catch (error) {
    return {
      pass: false,
      reason: `Could not verify pool screening thresholds before deploy: ${error.message}`,
    };
  }

  const tvl = poolDetailTvl(detail);
  const minTvl = numberOrNull(config.screening.minTvl);
  const maxTvl = numberOrNull(config.screening.maxTvl);
  if (tvl == null) {
    return {
      pass: false,
      reason: "Could not verify pool TVL before deploy.",
    };
  }
  if (minTvl != null && minTvl > 0 && tvl < minTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is below configured minTvl $${minTvl}.`,
    };
  }
  if (maxTvl != null && maxTvl > 0 && tvl > maxTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is above configured maxTvl $${maxTvl}.`,
    };
  }

  const feeActiveTvlRatio = poolDetailFeeActiveTvlRatio(detail);
  const minFeeActiveTvlRatio = numberOrNull(config.screening.minFeeActiveTvlRatio);
  if (
    minFeeActiveTvlRatio != null &&
    minFeeActiveTvlRatio > 0 &&
    (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio)
  ) {
    return {
      pass: false,
      reason: `Pool fee/active-TVL ${feeActiveTvlRatio ?? "unknown"}% is below configured minFeeActiveTvlRatio ${minFeeActiveTvlRatio}%.`,
    };
  }

  const volatilityTimeframe = getVolatilityTimeframe(config.screening.timeframe || "5m");
  let volatilityDetail = detail;
  if ((config.screening.timeframe || "5m") !== volatilityTimeframe) {
    try {
      volatilityDetail = await fetchFreshPoolDetail(args.pool_address, volatilityTimeframe);
    } catch (error) {
      return {
        pass: false,
        reason: `Could not verify pool ${volatilityTimeframe} volatility before deploy: ${error.message}`,
      };
    }
  }

  const volatility = poolDetailVolatility(volatilityDetail);
  if (volatility == null || volatility <= 0) {
    return {
      pass: false,
      reason: `Pool ${volatilityTimeframe} volatility ${volatility ?? "unknown"} is unusable. Refusing deploy.`,
    };
  }
  fillMissingVolatility(args, volatility, volatilityTimeframe);

  // Strategy must match volatility band. Curve concentrates SOL near the active bin where
  // price spends most of its time — best fee capture and lowest bag-holding risk at every
  // volatility level. bid_ask only pays off on extreme oscillation that genuinely reaches the
  // deep accumulation skirt; below the floor it strands the bulk of capital in idle bins.
  //
  // Exception: top_cluster_trend="bullish" (OKX smart-money buying) signals upward price
  // pressure where curve goes OOR above quickly. Allow bid_ask down to (curveMaxVol - 1.0)
  // in that case — but never below 1.5 absolute, where even bid_ask bins go idle.
  const chosenStrategy = (args.strategy ?? config.strategy.strategy ?? "curve").toLowerCase();
  const curveMaxVol = numberOrNull(config.strategy.curveMaxVolatility) ?? 3;
  const bullishOverride = args.top_cluster_trend === "bullish";
  const bidAskVolFloor = bullishOverride
    ? Math.max(1.5, curveMaxVol - 1.0)
    : curveMaxVol;
  if (chosenStrategy === "spot") {
    return {
      pass: false,
      reason: `strategy="spot" is not used for auto-deploys — curve is strictly better (more fee, less idle capital) at every volatility level. Deploy with strategy="curve".`,
    };
  }
  if (chosenStrategy === "bid_ask" && volatility <= bidAskVolFloor) {
    return {
      pass: false,
      reason: bullishOverride
        ? `strategy="bid_ask" requested with bullish cluster override, but volatility ${volatility} is still below floor ${bidAskVolFloor.toFixed(1)} (curveMaxVol ${curveMaxVol} − 1.0, min 1.5). Deploy with strategy="curve".`
        : `Pool ${volatilityTimeframe} volatility ${volatility} is at or below curveMaxVolatility ${curveMaxVol}. Deploy with strategy="curve" (bid_ask strands capital in deep bins that rarely activate at this volatility).`,
    };
  }

  const actualBinStep = poolDetailBinStep(detail);
  const minStep = numberOrNull(config.screening.minBinStep);
  const maxStep = numberOrNull(config.screening.maxBinStep);
  if (actualBinStep != null && minStep != null && actualBinStep < minStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is below configured minBinStep ${minStep}.`,
    };
  }
  if (actualBinStep != null && maxStep != null && actualBinStep > maxStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is above configured maxBinStep ${maxStep}.`,
    };
  }

  // fee_per_bin_step guard: bid_ask at wide bins (≥100) with low fee density strands capital
  // in deep accumulation bins that price rarely reaches. 17 days of data: bid_ask+bin_step≥100
  // averaged -0.7% to -0.9% PnL over 4 consecutive days (n=46). Force curve in those cases.
  const feePerBinStep = (feeActiveTvlRatio != null && actualBinStep != null && actualBinStep > 0)
    ? feeActiveTvlRatio / actualBinStep
    : null;
  if (
    chosenStrategy === "bid_ask" &&
    actualBinStep != null && actualBinStep >= 100 &&
    feePerBinStep != null && feePerBinStep < 0.001
  ) {
    return {
      pass: false,
      reason: `strategy="bid_ask" with bin_step=${actualBinStep} and fee_per_bin_step=${feePerBinStep.toFixed(6)} < 0.001. Fee density too low for bid_ask deep-bin accumulation — use strategy="curve".`,
    };
  }

  return { pass: true };
}

// Registered by index.js so update_config can restart cron jobs when intervals change
let _cronRestarter = null;
export function registerCronRestarter(fn) { _cronRestarter = fn; }

function coerceBoolean(value, key) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  throw new Error(`${key} must be true or false`);
}

function coerceFiniteNumber(value, key) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a finite number`);
  return n;
}

function coerceString(value, key) {
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim();
}

function coerceStringArray(value, key) {
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
  return value.map((entry) => coerceString(entry, key)).filter(Boolean);
}

function normalizeConfigValue(key, value) {
  const booleanKeys = new Set([
    "excludeHighSupplyConcentration",
    "useDiscordSignals",
    "avoidPvpSymbols",
    "blockPvpSymbols",
    "autoSwapAfterClaim",
    "trailingTakeProfit",
    "solMode",
    "darwinEnabled",
    "lpAgentRelayEnabled",
  ]);
  const arrayKeys = new Set(["allowedLaunchpads", "blockedLaunchpads"]);
  const stringKeys = new Set([
    "timeframe",
    "category",
    "discordSignalMode",
    "strategy",
    "managementModel",
    "screeningModel",
    "generalModel",
    "hiveMindUrl",
    "hiveMindApiKey",
    "agentId",
    "hiveMindPullMode",
    "publicApiKey",
    "agentMeridianApiUrl",
  ]);
  if (value === null) return null;
  if (booleanKeys.has(key)) return coerceBoolean(value, key);
  if (arrayKeys.has(key)) return coerceStringArray(value, key);
  if (stringKeys.has(key)) return coerceString(value, key);
  return coerceFiniteNumber(value, key);
}

// Map tool names to implementations
const toolMap = {
  discover_pools: discoverPools,
  get_top_candidates: getTopCandidates,
  get_pool_detail: getPoolDetail,
  get_position_pnl: getPositionPnl,
  get_active_bin: getActiveBin,
  deploy_position: deployPosition,
  get_my_positions: getMyPositions,
  get_wallet_positions: getWalletPositions,
  search_pools: searchPools,
  get_token_info: getTokenInfo,
  get_token_holders: getTokenHolders,
  get_token_narrative: getTokenNarrative,
  add_smart_wallet: addSmartWallet,
  remove_smart_wallet: removeSmartWallet,
  list_smart_wallets: listSmartWallets,
  check_smart_wallets_on_pool: checkSmartWalletsOnPool,
  claim_fees: claimFees,
  close_position: closePosition,
  partial_close_position: partialClosePosition,
  get_wallet_balance: getWalletBalances,
  swap_token: swapToken,
  get_top_lpers: studyTopLPers,
  study_top_lpers: studyTopLPers,
  set_position_note: ({ position_address, instruction }) => {
    const ok = setPositionInstruction(position_address, instruction || null);
    if (!ok) return { error: `Position ${position_address} not found in state` };
    return { saved: true, position: position_address, instruction: instruction || null };
  },
  self_update: async () => {
    try {
      const result = execSync("git pull", { cwd: process.cwd(), encoding: "utf8" }).trim();
      if (result.includes("Already up to date")) {
        return { success: true, updated: false, message: "Already up to date — no restart needed." };
      }
      // Delay restart so this tool response (and Telegram message) gets sent first
      setTimeout(() => {
        if (!process.env.pm_id) {
          const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: "inherit",
            cwd: process.cwd(),
          });
          child.unref();
        }
        process.exit(0);
      }, 3000);
      const restartMode = process.env.pm_id
        ? "PM2 detected — exiting in 3s so PM2 can restart the managed process."
        : "Restarting in 3s...";
      return { success: true, updated: true, message: `Updated! ${restartMode}\n${result}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  },
  get_performance_history: getPerformanceHistory,
  get_recent_decisions: ({ limit } = {}) => ({ decisions: getRecentDecisions(limit || 6) }),
  add_strategy:        addStrategy,
  list_strategies:     listStrategies,
  get_strategy:        getStrategy,
  set_active_strategy: setActiveStrategy,
  remove_strategy:     removeStrategy,
  get_pool_memory: getPoolMemory,
  add_pool_note: addPoolNote,
  forget_pool: forgetPool,
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: listBlacklist,
  block_deployer: blockDev,
  unblock_deployer: unblockDev,
  list_blocked_deployers: listBlockedDevs,
  add_lesson: ({ rule, tags, pinned, role }) => {
    addLesson(rule, tags || [], { pinned: !!pinned, role: role || null });
    return { saved: true, rule, pinned: !!pinned, role: role || "all" };
  },
  pin_lesson:   ({ id }) => pinLesson(id),
  unpin_lesson: ({ id }) => unpinLesson(id),
  list_lessons: ({ role, pinned, tag, limit } = {}) => listLessons({ role, pinned, tag, limit }),
  clear_lessons: ({ mode, keyword }) => {
    if (mode === "all") {
      const n = clearAllLessons();
      log("lessons", `Cleared all ${n} lessons`);
      return { cleared: n, mode: "all" };
    }
    if (mode === "performance") {
      const n = clearPerformance();
      log("lessons", `Cleared ${n} performance records`);
      return { cleared: n, mode: "performance" };
    }
    if (mode === "keyword") {
      if (!keyword) return { error: "keyword required for mode=keyword" };
      const n = removeLessonsByKeyword(keyword);
      log("lessons", `Cleared ${n} lessons matching "${keyword}"`);
      return { cleared: n, mode: "keyword", keyword };
    }
    return { error: "invalid mode" };
  },
  update_config: ({ changes, reason = "" }) => {
    // Flat key → config section mapping (covers everything in config.js)
    const CONFIG_MAP = {
      // screening
      minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
      minFeePerBinStep: ["screening", "minFeePerBinStep"],
      entryFlowFilterEnabled: ["screening", "entryFlowFilterEnabled"],
      entryFlowBlockRegimes: ["screening", "entryFlowBlockRegimes"],
      entryFlowFilterSmartMoneyOverride: ["screening", "entryFlowFilterSmartMoneyOverride"],
      excludeHighSupplyConcentration: ["screening", "excludeHighSupplyConcentration"],
      minTvl: ["screening", "minTvl"],
      maxTvl: ["screening", "maxTvl"],
      minVolume: ["screening", "minVolume"],
      minOrganic: ["screening", "minOrganic"],
      minQuoteOrganic: ["screening", "minQuoteOrganic"],
      minHolders: ["screening", "minHolders"],
      minMcap: ["screening", "minMcap"],
      maxMcap: ["screening", "maxMcap"],
      minBinStep: ["screening", "minBinStep"],
      maxBinStep: ["screening", "maxBinStep"],
      timeframe: ["screening", "timeframe"],
      category: ["screening", "category"],
      minTokenFeesSol: ["screening", "minTokenFeesSol"],
      useDiscordSignals: ["screening", "useDiscordSignals"],
      discordSignalMode: ["screening", "discordSignalMode"],
      avoidPvpSymbols: ["screening", "avoidPvpSymbols"],
      blockPvpSymbols: ["screening", "blockPvpSymbols"],
      maxBundlePct:     ["screening", "maxBundlePct"],
      maxBotHoldersPct: ["screening", "maxBotHoldersPct"],
      maxTop10Pct: ["screening", "maxTop10Pct"],
      allowedLaunchpads: ["screening", "allowedLaunchpads"],
      blockedLaunchpads: ["screening", "blockedLaunchpads"],
      minTokenAgeHours: ["screening", "minTokenAgeHours"],
      maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
      athFilterPct:     ["screening", "athFilterPct"],
      minFeePerTvl24h: ["management", "minFeePerTvl24h"],
      // management
      minClaimAmount: ["management", "minClaimAmount"],
      autoSwapAfterClaim: ["management", "autoSwapAfterClaim"],
      outOfRangeBinsToClose: ["management", "outOfRangeBinsToClose"],
      outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
      outOfRangeWaitMinutesAbove: ["management", "outOfRangeWaitMinutesAbove"],
      oorCooldownTriggerCount: ["management", "oorCooldownTriggerCount"],
      oorCooldownHours: ["management", "oorCooldownHours"],
      repeatDeployCooldownEnabled: ["management", "repeatDeployCooldownEnabled"],
      repeatDeployCooldownTriggerCount: ["management", "repeatDeployCooldownTriggerCount"],
      repeatDeployCooldownHours: ["management", "repeatDeployCooldownHours"],
      repeatDeployCooldownScope: ["management", "repeatDeployCooldownScope"],
      repeatDeployCooldownMinFeeEarnedPct: ["management", "repeatDeployCooldownMinFeeEarnedPct"],
      minVolumeToRebalance: ["management", "minVolumeToRebalance"],
      stopLossPct: ["management", "stopLossPct"],
      takeProfitPct: ["management", "takeProfitPct"],
      takeProfitFeePct: ["management", "takeProfitPct"],
      trailingTakeProfit: ["management", "trailingTakeProfit"],
      trailingTriggerPct: ["management", "trailingTriggerPct"],
      trailingDropPct: ["management", "trailingDropPct"],
      pnlSanityMaxDiffPct: ["management", "pnlSanityMaxDiffPct"],
      solMode: ["management", "solMode"],
      minSolToOpen: ["management", "minSolToOpen"],
      deployAmountSol: ["management", "deployAmountSol"],
      gasReserve: ["management", "gasReserve"],
      positionSizePct: ["management", "positionSizePct"],
      minAgeBeforeYieldCheck: ["management", "minAgeBeforeYieldCheck"],
      // risk
      maxPositions: ["risk", "maxPositions"],
      maxDeployAmount: ["risk", "maxDeployAmount"],
      maxSwapAmount: ["risk", "maxSwapAmount"],
      swapSlippageBps: ["risk", "swapSlippageBps"],
      // market regime
      cautionMaxPositions: ["marketRegime", "cautionMaxPositions"],
      cautionScreeningMult: ["marketRegime", "cautionScreeningMult"],
      cautionPositionSizeMult: ["marketRegime", "cautionPositionSizeMult"],
      bearishScoreThreshold: ["marketRegime", "bearishScoreThreshold"],
      cautionScoreThreshold: ["marketRegime", "cautionScoreThreshold"],
      marketRegimeCautionSlMult: ["management", "marketRegimeCautionSlMult"],
      marketRegimeBearishSlMult: ["management", "marketRegimeBearishSlMult"],
      marketRegimeCautionTrailMult: ["management", "marketRegimeCautionTrailMult"],
      marketRegimeBearishTrailMult: ["management", "marketRegimeBearishTrailMult"],
      // schedule
      managementIntervalMin: ["schedule", "managementIntervalMin"],
      screeningIntervalMin: ["schedule", "screeningIntervalMin"],
      screeningIntervalNoPositionMin: ["schedule", "screeningIntervalNoPositionMin"],
      healthCheckIntervalMin: ["schedule", "healthCheckIntervalMin"],
      // models
      managementModel: ["llm", "managementModel"],
      screeningModel: ["llm", "screeningModel"],
      generalModel: ["llm", "generalModel"],
      temperature: ["llm", "temperature"],
      maxTokens: ["llm", "maxTokens"],
      maxSteps: ["llm", "maxSteps"],
      // strategy
      strategy: ["strategy", "strategy"],
      binsBelow: ["strategy", "maxBinsBelow", ["maxBinsBelow"]],
      minBinsBelow: ["strategy", "minBinsBelow"],
      maxBinsBelow: ["strategy", "maxBinsBelow"],
      defaultBinsBelow: ["strategy", "defaultBinsBelow"],
      bidAskMinVolatility: ["strategy", "bidAskMinVolatility"],
      curveMaxVolatility: ["strategy", "curveMaxVolatility"],
      // entry grace
      curveEntryGraceDepthPct:  ["management", "curveEntryGraceDepthPct"],
      bidAskEntryGraceDepthPct: ["management", "bidAskEntryGraceDepthPct"],
      entryGraceConfirmMinutes: ["management", "entryGraceConfirmMinutes"],
      // hivemind
      hiveMindUrl: ["hiveMind", "url"],
      hiveMindApiKey: ["hiveMind", "apiKey"],
      agentId: ["hiveMind", "agentId"],
      hiveMindPullMode: ["hiveMind", "pullMode"],
      // meridian api / relay
      publicApiKey: ["api", "publicApiKey"],
      agentMeridianApiUrl: ["api", "url"],
      lpAgentRelayEnabled: ["api", "lpAgentRelayEnabled"],
      // chart indicators
      chartIndicatorsEnabled: ["indicators", "enabled", ["chartIndicators", "enabled"]],
      indicatorEntryPreset: ["indicators", "entryPreset", ["chartIndicators", "entryPreset"]],
      indicatorExitPreset: ["indicators", "exitPreset", ["chartIndicators", "exitPreset"]],
      rsiLength: ["indicators", "rsiLength", ["chartIndicators", "rsiLength"]],
      indicatorIntervals: ["indicators", "intervals", ["chartIndicators", "intervals"]],
      indicatorCandles: ["indicators", "candles", ["chartIndicators", "candles"]],
      rsiOversold: ["indicators", "rsiOversold", ["chartIndicators", "rsiOversold"]],
      rsiOverbought: ["indicators", "rsiOverbought", ["chartIndicators", "rsiOverbought"]],
      requireAllIntervals: ["indicators", "requireAllIntervals", ["chartIndicators", "requireAllIntervals"]],
    };

    const applied = {};
    const unknown = [];

    // Build case-insensitive lookup
    const CONFIG_MAP_LOWER = Object.fromEntries(
      Object.entries(CONFIG_MAP).map(([k, v]) => [k.toLowerCase(), [k, v]])
    );

    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return { success: false, error: "changes must be an object", reason };
    }

    const STRATEGY_BIN_KEYS = new Set(["binsBelow", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow"]);
    for (const [key, val] of Object.entries(changes)) {
      const match = CONFIG_MAP[key] ? [key, CONFIG_MAP[key]] : CONFIG_MAP_LOWER[key.toLowerCase()];
      if (!match) { unknown.push(key); continue; }
      try {
        let normalizedVal = val;
        if (STRATEGY_BIN_KEYS.has(match[0])) {
          const numericVal = Number(val);
          if (!Number.isFinite(numericVal)) {
            throw new Error(`${match[0]} must be a finite number`);
          }
          normalizedVal = Math.max(MIN_SAFE_BINS_BELOW, Math.round(numericVal));
        } else {
          normalizedVal = normalizeConfigValue(match[0], val);
        }
        applied[match[0]] = normalizedVal;
      } catch (error) {
        return { success: false, error: error.message, key: match[0], reason };
      }
    }

    if (Object.keys(applied).length === 0) {
      log("config", `update_config failed — unknown keys: ${JSON.stringify(unknown)}, raw changes: ${JSON.stringify(changes)}`);
      return { success: false, unknown, reason };
    }

    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try {
        userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      } catch (error) {
        return { success: false, error: `Invalid user-config.json: ${error.message}`, reason };
      }
    }

    // Apply to live config immediately after the persisted config is known-good.
    for (const [key, val] of Object.entries(applied)) {
      const [section, field] = CONFIG_MAP[key];
      const before = config[section][field];
      config[section][field] = val;
      log("config", `update_config: config.${section}.${field} ${before} → ${val} (verify: ${config[section][field]})`);
    }
    if (
      applied.binsBelow != null ||
      applied.minBinsBelow != null ||
      applied.maxBinsBelow != null ||
      applied.defaultBinsBelow != null
    ) {
      config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW)));
      config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(Number(config.strategy.maxBinsBelow ?? config.strategy.minBinsBelow)));
      config.strategy.defaultBinsBelow = Math.max(
        config.strategy.minBinsBelow,
        Math.min(
          config.strategy.maxBinsBelow,
          Math.round(Number(config.strategy.defaultBinsBelow ?? config.strategy.maxBinsBelow)),
        ),
      );
    }

    for (const [key, val] of Object.entries(applied)) {
      const persistPath = CONFIG_MAP[key]?.[2];
      if (Array.isArray(persistPath) && persistPath.length > 0) {
        let target = userConfig;
        for (const part of persistPath.slice(0, -1)) {
          if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
            target[part] = {};
          }
          target = target[part];
        }
        target[persistPath[persistPath.length - 1]] = val;
      } else {
        userConfig[key] = val;
      }
    }
    userConfig._lastAgentTune = new Date().toISOString();
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig, null, 2));
    try { fs.chmodSync(USER_CONFIG_PATH, 0o600); } catch (_) { /* best-effort on non-POSIX FS */ }

    // Restart cron jobs if intervals changed
    const intervalChanged = applied.managementIntervalMin != null || applied.screeningIntervalMin != null;
    if (intervalChanged && _cronRestarter) {
      _cronRestarter();
      log("config", `Cron restarted — management: ${config.schedule.managementIntervalMin}m, screening: ${config.schedule.screeningIntervalMin}m`);
    }

    // Skip repeated volatility-driven interval changes; they are operational tuning, not reusable lessons.
    const lessonsKeys = Object.keys(applied).filter(
      k => k !== "managementIntervalMin" && k !== "screeningIntervalMin"
    );
    if (lessonsKeys.length > 0) {
      const summary = lessonsKeys.map(k => `${k}=${applied[k]}`).join(", ");
      addLesson(`[SELF-TUNED] Changed ${summary} — ${reason}`, ["self_tune", "config_change"]);
    }

    log("config", `Agent self-tuned: ${JSON.stringify(applied)} — ${reason}`);
    return { success: true, applied, unknown, reason };
  },
};

// Tools that modify on-chain state (need extra safety checks)
const WRITE_TOOLS = new Set([
  "deploy_position",
  "claim_fees",
  "close_position",
  "partial_close_position",
  "swap_token",
]);
const PROTECTED_TOOLS = new Set([
  ...WRITE_TOOLS,
  "self_update",
]);

// ─── One deploy at a time ─────────────────
// Two deploy_position calls in one LLM response run in parallel (agent.js: Promise.all). The
// "one deploy per session" guard there is filled only after a deploy returns, and both safety
// checks read the same position list before either deploy has landed, so both passed.
// Live 2026-10-22: two identical CLAUDIA-SOL positions, 1.5 s apart. A second call while one is
// running is refused; a blocked result does not use up the session's single deploy (agent.js).
// A lock older than DEPLOY_LOCK_STALE_MS is ignored, so a hung deploy cannot block deploys for good.
export const DEPLOY_LOCK_STALE_MS = 5 * 60_000;
let _deployLockSince = null;

export async function runExclusiveDeploy(run, now = Date.now) {
  const t = now();
  if (_deployLockSince !== null && t - _deployLockSince < DEPLOY_LOCK_STALE_MS) {
    log("safety_block", "deploy_position blocked: another deploy_position call is already running");
    return {
      blocked: true,
      reason: "Another deploy_position call is already running. Only one deploy at a time; do not call deploy_position again in this step.",
    };
  }
  _deployLockSince = t;
  try {
    return await run();
  } finally {
    if (_deployLockSince === t) _deployLockSince = null;
  }
}

// Record-only `[CLOSE_SETTLE]` line after a close_position (see CLAUDE.md, "Close settlement log").
// After a successful swap it reads the wallet once more (SOL after the swap). It never throws and
// changes nothing in `result`: a logging bug must not turn a successful close into a failure.
export async function logCloseSettle({ args, result, settle }) {
  try {
    let balancesAfter = null;
    if (settle.outcome === "swapped") {
      try { balancesAfter = await getWalletBalances({}); } catch { balancesAfter = null; }
    }
    log("close_settle", JSON.stringify(buildCloseSettle({
      position: args?.position_address ?? result?.position,
      pool_name: result?.pool_name,
      base_mint: result?.base_mint,
      outcome: settle.outcome,
      closeResult: result,
      token: settle.token,
      balances: settle.balances,
      balancesAfter,
      swapResult: settle.swapResult,
      error: settle.error,
    })));
  } catch (e) {
    log("close_settle_warn", `Close settle not logged: ${e?.message}`);
  }
}

/**
 * Execute a tool call with safety checks and logging.
 * deploy_position goes through runExclusiveDeploy; every other tool stays parallel (a chat
 * "close all" emits several close_position calls at once).
 */
export async function executeTool(name, args) {
  const toolName = name.replace(/<.*$/, "").trim();
  if (toolName !== "deploy_position") return executeToolUnlocked(name, args);
  return runExclusiveDeploy(() => executeToolUnlocked(name, args));
}

async function executeToolUnlocked(name, args) {
  const startTime = Date.now();

  // Strip model artifacts like "<|channel|>commentary" appended to tool names
  name = name.replace(/<.*$/, "").trim();

  // ─── Validate tool exists ─────────────────
  const fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  // ─── Pre-execution safety checks ──────────
  if (PROTECTED_TOOLS.has(name)) {
    const safetyCheck = await runSafetyChecks(name, args);
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      return {
        blocked: true,
        reason: safetyCheck.reason,
      };
    }
  }

  // ─── Volatility-adaptive SL: inject when absent, cap when too wide ──────────────
  // Auto-SL computes the loosest acceptable stop for the pool's volatility tier.
  // - If the LLM omitted sl_pct → inject the auto-SL value.
  // - If the LLM set a WIDER (more negative) stop than auto-SL → cap it. A token in
  //   distribution should not be allowed to bleed past the tier limit (WOC -22.9% with a
  //   self-set -25% stop is exactly the failure this prevents; auto-SL -12% would have cut it).
  // - If the LLM set a TIGHTER stop → keep it (high-conviction override is allowed).
  if (name === "deploy_position" && config.management.autoSlEnabled !== false) {
    const vol = Number(args.volatility ?? 0);
    if (Number.isFinite(vol) && vol > 0) {
      const mgmt = config.management;
      const lowMax  = mgmt.autoSlLowVolMax  ?? 2;
      const midMax  = mgmt.autoSlMidVolMax  ?? 4;
      const floor   = mgmt.stopLossFloorPct   ?? -50;
      const tightest = mgmt.stopLossTightestPct ?? -8;
      let autoSl, tier;
      if (vol <= lowMax)      { autoSl = mgmt.autoSlLowVolPct  ?? -8;  tier = "low";  }
      else if (vol <= midMax) { autoSl = mgmt.autoSlMidVolPct  ?? -12; tier = "mid";  }
      else                    { autoSl = mgmt.autoSlHighVolPct ?? -15; tier = "high"; }
      autoSl = Math.min(tightest, Math.max(floor, autoSl));

      if (args.sl_pct == null) {
        args.sl_pct = autoSl;
        log("executor", `Auto-SL: vol=${vol} (${tier}-vol) → sl_pct=${autoSl}%`);
      } else if (Number(args.sl_pct) < autoSl) {
        log("executor", `Auto-SL cap: LLM sl_pct=${args.sl_pct}% wider than auto-SL=${autoSl}% (vol=${vol}, ${tier}-vol) → capped to ${autoSl}%`);
        args.sl_pct = autoSl;
      } else {
        log("executor", `Auto-SL: LLM sl_pct=${args.sl_pct}% tighter than auto-SL=${autoSl}% (vol=${vol}, ${tier}-vol) → kept`);
      }
    }
  }

  // ─── Execute ──────────────────────────────
  try {
    const result = await fn(args);
    const duration = Date.now() - startTime;
    const success = result?.success !== false && !result?.error;

    logAction({
      tool: name,
      args,
      result: summarizeResult(result),
      duration_ms: duration,
      success,
    });

    if (success) {
      if (name === "swap_token" && result.tx) {
        notifySwap({ inputSymbol: args.input_mint?.slice(0, 8), outputSymbol: args.output_mint === "So11111111111111111111111111111111111111112" || args.output_mint === "SOL" ? "SOL" : args.output_mint?.slice(0, 8), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx }).catch(() => {});
      } else if (name === "deploy_position") {
        notifyDeploy({ pair: result.pool_name || args.pool_name || args.pool_address?.slice(0, 8), amountSol: args.amount_y ?? args.amount_sol ?? 0, position: result.position, tx: result.txs?.[0] ?? result.tx, priceRange: result.price_range, rangeCoverage: result.range_coverage, binStep: result.bin_step, baseFee: result.base_fee }).catch(() => {});
        // Clear stale volume snapshots so Rule 9 starts fresh on this pool
        if (args.pool_address) clearVolumeSnapshots(args.pool_address);
      } else if (name === "close_position") {
        notifyClose({ pair: result.pool_name || args.position_address?.slice(0, 8), pnlUsd: result.pnl_usd ?? 0, pnlPct: result.pnl_pct ?? 0, reason: args.reason || result.close_reason || null }).catch(() => {});
        // Note low-yield closes in pool memory so screener avoids redeploying
        if (args.reason && args.reason.toLowerCase().includes("yield")) {
          const poolAddr = result.pool || args.pool_address;
          if (poolAddr) addPoolNote({ pool_address: poolAddr, note: `Closed: low yield (fee/TVL below threshold) at ${new Date().toISOString().slice(0,10)}` }).catch?.(() => {});
        }
        // Auto-swap base token back to SOL unless user said to hold
        // `settle` only feeds the record-only [CLOSE_SETTLE] line below; nothing reads it for a decision.
        const settle = { outcome: args.skip_swap ? "skip_swap" : (result.base_mint ? "no_token" : "no_base_mint"), balances: null, token: null, swapResult: null, error: null };
        if (!args.skip_swap && result.base_mint) {
          try {
            const balances = await getWalletBalances({});
            const token = balances.tokens?.find(t => t.mint === result.base_mint);
            settle.balances = balances;
            settle.token = token || null;
            if (token) settle.outcome = "skipped_small";
            if (token && token.usd >= 0.10) {
              log("executor", `Auto-swapping ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
              const swapResult = await swapToken({ input_mint: result.base_mint, output_mint: "SOL", amount: token.balance, expected_usd: token.usd, sol_usd: balances.sol_price });
              settle.swapResult = swapResult || null;
              // swapToken reports failure as { success:false, error } rather than throwing.
              if (!swapResult || swapResult.success === false || swapResult.error) throw new Error(swapResult?.error || "swap returned no result");
              settle.outcome = "swapped";
              // Tell the model the swap already happened so it doesn't call swap_token again
              result.auto_swapped = true;
              result.auto_swap_note = `Base token already auto-swapped back to SOL (${token.symbol || result.base_mint.slice(0, 8)} → SOL). Do NOT call swap_token again.`;
              if (swapResult?.amount_out) result.sol_received = swapResult.amount_out;
            }
          } catch (e) {
            // Surface the failure to the model: the base token is still sitting in the wallet,
            // so the next deploy would see an understated SOL balance and size down (or fail
            // minSolToOpen). Tell the agent to recover the SOL with a manual swap.
            log("executor_warn", `Auto-swap after close failed: ${e.message}`);
            settle.outcome = "failed";
            settle.error = e.message;
            notifyAutoSwapFailed({ pair: result.pool_name || args.position_address?.slice(0, 8), mint: result.base_mint, error: e.message }).catch(() => {});
            result.auto_swapped = false;
            result.auto_swap_failed = true;
            result.auto_swap_note = `Auto-swap of base token (${result.base_mint.slice(0, 8)}) back to SOL FAILED: ${e.message}. The base token is still in the wallet — call swap_token (input_mint=base_mint, output_mint=SOL) to recover SOL before deploying again.`;
          }
        }
        await logCloseSettle({ args, result, settle });
      } else if (name === "partial_close_position" && result.success) {
        notifyPartialClose({ pair: result.pool_name || args.position_address?.slice(0, 8), pct: result.pct, lockedUsd: result.locked_usd ?? 0, peakPct: result.peak_pnl_pct ?? null }).catch(() => {});
        // Auto-swap the scaled-out base token back to SOL so it is immediately redeployable.
        if (!args.skip_swap && result.base_mint) {
          try {
            const balances = await getWalletBalances({});
            const token = balances.tokens?.find(t => t.mint === result.base_mint);
            if (token && token.usd >= 0.10) {
              log("executor", `Auto-swapping partial scale-out ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
              const swapResult = await swapToken({ input_mint: result.base_mint, output_mint: "SOL", amount: token.balance, expected_usd: token.usd, sol_usd: balances.sol_price });
              if (!swapResult || swapResult.success === false || swapResult.error) throw new Error(swapResult?.error || "swap returned no result");
              result.auto_swapped = true;
              result.auto_swap_note = `Scaled-out base token already auto-swapped back to SOL. Do NOT call swap_token again. The runner (remaining position) is still open with a tightened trailing stop.`;
            }
          } catch (e) {
            log("executor_warn", `Auto-swap after partial close failed: ${e.message}`);
            notifyAutoSwapFailed({ pair: result.pool_name || args.position_address?.slice(0, 8), mint: result.base_mint, error: e.message }).catch(() => {});
            result.auto_swap_failed = true;
            result.auto_swap_note = `Auto-swap of scaled-out base token FAILED: ${e.message}. Call swap_token (input_mint=base_mint, output_mint=SOL) to recover SOL.`;
          }
        }
      } else if (name === "claim_fees" && config.management.autoSwapAfterClaim && result.base_mint) {
        try {
          const balances = await getWalletBalances({});
          const token = balances.tokens?.find(t => t.mint === result.base_mint);
          if (token && token.usd >= 0.10) {
            log("executor", `Auto-swapping claimed ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
            await swapToken({ input_mint: result.base_mint, output_mint: "SOL", amount: token.balance, expected_usd: token.usd, sol_usd: balances.sol_price });
          }
        } catch (e) {
          log("executor_warn", `Auto-swap after claim failed: ${e.message}`);
        }
      }
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;

    logAction({
      tool: name,
      args,
      error: error.message,
      duration_ms: duration,
      success: false,
    });

    // Return error to LLM so it can decide what to do
    return {
      error: error.message,
      tool: name,
    };
  }
}

/**
 * Run safety checks before executing write operations.
 */
async function runSafetyChecks(name, args) {
  switch (name) {
    case "deploy_position": {
      const poolThresholds = await validateDeployPoolThresholds(args);
      if (!poolThresholds.pass) return poolThresholds;

      // Reject pools with bin_step out of configured range
      const minStep = config.screening.minBinStep;
      const maxStep = config.screening.maxBinStep;
      if (args.bin_step != null && (args.bin_step < minStep || args.bin_step > maxStep)) {
        return {
          pass: false,
          reason: `bin_step ${args.bin_step} is outside the allowed range of [${minStep}-${maxStep}].`,
        };
      }

      const deployAmountY = Number(args.amount_y ?? args.amount_sol ?? 0);
      const deployAmountX = Number(args.amount_x ?? 0);
      if (Number.isFinite(deployAmountX) && deployAmountX > 0) {
        return {
          pass: false,
          reason: "This agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.",
        };
      }
      const requestedBinsBelow = Number(args.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow);
      const requestedBinsAbove = Number(args.bins_above ?? 0);
      const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
      const isSingleSidedSol = deployAmountY > 0 && deployAmountX <= 0;
      const requestedTotalBins = requestedBinsBelow + requestedBinsAbove;
      const requestedVolatility = args.volatility == null ? null : Number(args.volatility);
      if (args.volatility != null && (!Number.isFinite(requestedVolatility) || requestedVolatility <= 0)) {
        return {
          pass: false,
          reason: `volatility ${args.volatility} is invalid. Refusing deploy because the volatility feed is unusable.`,
        };
      }
      if (
        args.downside_pct == null &&
        args.upside_pct == null &&
        (
          !Number.isFinite(requestedBinsBelow) ||
          !Number.isFinite(requestedBinsAbove) ||
          !Number.isInteger(requestedBinsBelow) ||
          !Number.isInteger(requestedBinsAbove) ||
          requestedBinsBelow < 0 ||
          requestedBinsAbove < 0 ||
          requestedTotalBins < minBinsBelow
        )
      ) {
        return {
          pass: false,
          reason: `deploy range ${requestedTotalBins} total bins is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        args.downside_pct == null &&
        (!Number.isFinite(requestedBinsBelow) || !Number.isInteger(requestedBinsBelow) || requestedBinsBelow < minBinsBelow)
      ) {
        return {
          pass: false,
          reason: `bins_below ${args.bins_below ?? "missing"} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        args.upside_pct == null &&
        (!Number.isFinite(requestedBinsAbove) || !Number.isInteger(requestedBinsAbove) || requestedBinsAbove < 0 || requestedBinsAbove > Math.ceil(requestedBinsBelow * 0.3))
      ) {
        return {
          pass: false,
          reason: `Single-side SOL deploy bins_above must be between 0 and ${Math.ceil(requestedBinsBelow * 0.3)} (max 30% of bins_below ${requestedBinsBelow}). Got ${args.bins_above ?? 0}.`,
        };
      }

      // Check position count limit + duplicate pool guard — force fresh scan to avoid stale cache
      const positions = await getMyPositions({ force: true });
      if (positions.total_positions >= config.risk.maxPositions) {
        return {
          pass: false,
          reason: `Max positions (${config.risk.maxPositions}) reached. Close a position first.`,
        };
      }
      const alreadyInPool = positions.positions.some(
        (p) => p.pool === args.pool_address
      );
      if (alreadyInPool) {
        return {
          pass: false,
          reason: `Already have an open position in pool ${args.pool_address}. Cannot open duplicate.`,
        };
      }

      // Block same base token across different pools
      if (args.base_mint) {
        const alreadyHasMint = positions.positions.some(
          (p) => p.base_mint === args.base_mint
        );
        if (alreadyHasMint) {
          return {
            pass: false,
            reason: `Already holding base token ${args.base_mint} in another pool. One position per token only.`,
          };
        }
      }

      // Check amount limits
      const amountY = deployAmountY;
      if (!Number.isFinite(amountY) || amountY <= 0) {
        return {
          pass: false,
          reason: `Must provide a positive SOL amount (amount_y).`,
        };
      }

      const minDeploy = Math.max(0.1, config.management.deployAmountSol);
      if (amountY < minDeploy) {
        return {
          pass: false,
          reason: `Amount ${amountY} SOL is below the minimum deploy amount (${minDeploy} SOL). Use at least ${minDeploy} SOL.`,
        };
      }
      if (amountY > config.risk.maxDeployAmount) {
        return {
          pass: false,
          reason: `SOL amount ${amountY} exceeds maximum allowed per position (${config.risk.maxDeployAmount}).`,
        };
      }

      // Check SOL balance and enforce minimum computed deploy amount
      if (process.env.DRY_RUN !== "true") {
        const balance = await getWalletBalances();
        const gasReserve = config.management.gasReserve;
        const minRequired = amountY + gasReserve;
        if (balance.sol < minRequired) {
          return {
            pass: false,
            reason: `Insufficient SOL: have ${balance.sol} SOL, need ${minRequired} SOL (${amountY} deploy + ${gasReserve} gas reserve).`,
          };
        }
        // Prevent LLM from deploying significantly less than computeDeployAmount recommends.
        // Use the same equity fair-share inputs as the screener prompt (open-position value +
        // shared regime via config.marketRegime._activeRegime) so this guard stays consistent.
        // 15% tolerance absorbs position-value drift between prompt-time and guard-time.
        const openPosUsd = (positions?.positions ?? []).reduce(
          (sum, p) => sum + (Number(p?.total_value_true_usd ?? p?.total_value_usd) || 0), 0);
        const openPositionsValueSol = balance.sol_price > 0 ? openPosUsd / balance.sol_price : 0;
        const expectedDeploy = computeDeployAmount(balance.sol, { openPositionsValueSol });
        const minAcceptable = parseFloat((expectedDeploy * 0.85).toFixed(2));
        if (amountY < minAcceptable) {
          return {
            pass: false,
            reason: `Deploy amount ${amountY} SOL is too low. Wallet balance suggests deploying ${expectedDeploy} SOL (minimum acceptable: ${minAcceptable} SOL). Use at least ${minAcceptable} SOL.`,
          };
        }
      }

      // Reject deploy if price is actively pumping — bid_ask single-sided SOL will go OOR ABOVE immediately
      if (config.strategy.strategy === "bid_ask" && isSingleSidedSol) {
        const PUMP_GUARD_PCT = 8;
        try {
          const md = await fetchPoolMarketData(args.pool_address);
          const price5m = md?.price_change_5m;
          if (price5m != null && price5m > PUMP_GUARD_PCT) {
            return {
              pass: false,
              reason: `Price is actively pumping (+${price5m.toFixed(1)}% in 5m) — bid_ask position would go out-of-range above immediately. Wait for price to stabilise.`,
            };
          }
        } catch (_) {
          // Market data unavailable — proceed, don't block on best-effort check
        }
      }

      return { pass: true };
    }

    case "swap_token": {
      if (!(args.amount > 0)) {
        return { pass: false, reason: "swap_token amount must be a positive number." };
      }
      const solMint = config.tokens.SOL;
      const inputIsSol = args.input_mint === solMint || args.input_mint === "SOL";
      // Only cap when SOL is leaving the wallet — swapping a stray base token back to SOL
      // (the auto-swap-after-close path) is bounded by the actual token balance already.
      if (inputIsSol && args.amount > config.risk.maxSwapAmount) {
        return {
          pass: false,
          reason: `Swap amount ${args.amount} SOL exceeds maximum allowed per swap (${config.risk.maxSwapAmount}).`,
        };
      }
      return { pass: true };
    }

    case "self_update": {
      if (process.env.ALLOW_SELF_UPDATE !== "true") {
        return {
          pass: false,
          reason: "self_update is disabled by default. Set ALLOW_SELF_UPDATE=true locally if you really want to enable it.",
        };
      }
      if (!process.stdin.isTTY) {
        return {
          pass: false,
          reason: "self_update is only allowed from a local interactive TTY session, not from Telegram or background automation.",
        };
      }
      return { pass: true };
    }

    default:
      return { pass: true };
  }
}

/**
 * Summarize a result for logging (truncate large responses).
 */
function summarizeResult(result) {
  const str = JSON.stringify(result);
  if (str.length > 1000) {
    return str.slice(0, 1000) + "...(truncated)";
  }
  return result;
}
