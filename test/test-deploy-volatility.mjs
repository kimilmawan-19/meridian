// Verifies that a deploy without a `volatility` argument gets the pool's fresh volatility
// (tools/executor.js: fillMissingVolatility, called in validateDeployPoolThresholds).
// Before: the auto-SL block reads args.volatility ?? 0, so a missing argument skipped it (no tier stop
// injected or capped) and the tracked position and its lessons.json record had no volatility.
// Block T1 (2026-12-21): 33 of 1,436 closes since 2026-10-01 had none.
// Real module; the network is stubbed (fetch). No transaction is sent.
process.env.DRY_RUN = "true";
process.env.LLM_API_KEY ||= "test-key";
process.env.OPENROUTER_API_KEY ||= "test-key";

import fs from "fs";

let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${detail}`); }
}

const realFetch = globalThis.fetch;
try {
  const { fillMissingVolatility, validateDeployPoolThresholds } = await import("../tools/executor.js");
  const { config } = await import("../config.js");

  console.log("\n[1] fillMissingVolatility");
  {
    const a = { pool_address: "P" };
    check("missing → filled, returns true", fillMissingVolatility(a, 2.7, "30m") === true && a.volatility === 2.7, JSON.stringify(a));
    const b = { volatility: null };
    check("null → filled", fillMissingVolatility(b, 1.4, "30m") === true && b.volatility === 1.4, JSON.stringify(b));
    const c = { volatility: 3.9 };
    check("a value the LLM sent is kept", fillMissingVolatility(c, 1.1, "30m") === false && c.volatility === 3.9, JSON.stringify(c));
    const d = { volatility: 0 };
    check("0 is kept (the later check refuses it as invalid)", fillMissingVolatility(d, 2, "30m") === false && d.volatility === 0, JSON.stringify(d));
    const e = { volatility: "3" };
    check("a string is kept", fillMissingVolatility(e, 2, "30m") === false && e.volatility === "3", JSON.stringify(e));
  }

  console.log("\n[2] validateDeployPoolThresholds with a stubbed pool");
  const s = config.screening;
  const tvl = Math.max(Number(s.minTvl) || 0, 1) * 2 > (Number(s.maxTvl) || Infinity) ? Number(s.minTvl) + 1 : Math.max(Number(s.minTvl) || 0, 1) * 2;
  let pool = { tvl, fee_active_tvl_ratio: 99, volatility: 2.75, dlmm_params: { bin_step: Number(s.minBinStep) || 80 } };
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return { ok: true, json: async () => ({ data: [pool] }) }; };
  {
    const a = { pool_address: "POOL1", strategy: "curve" };
    await validateDeployPoolThresholds(a);
    check("missing argument → filled with the pool's volatility", a.volatility === 2.75, JSON.stringify(a));
    check("the pool detail was fetched", urls.length >= 1);
  }
  {
    const a = { pool_address: "POOL1", strategy: "curve", volatility: 1.5 };
    await validateDeployPoolThresholds(a);
    check("argument sent → unchanged", a.volatility === 1.5, JSON.stringify(a));
  }
  {
    pool = { ...pool, volatility: 0 };
    const a = { pool_address: "POOL1", strategy: "curve" };
    const r = await validateDeployPoolThresholds(a);
    check("unusable pool volatility → refused and not filled", r.pass === false && /volatility/.test(r.reason) && a.volatility === undefined, JSON.stringify({ r, a }));
  }

  console.log("\n[3] source guards");
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  const vStart = src.indexOf("export async function validateDeployPoolThresholds");
  const unusable = src.indexOf("is unusable. Refusing deploy.", vStart);
  const call = src.indexOf("fillMissingVolatility(args, volatility, volatilityTimeframe);", vStart);
  const strat = src.indexOf("Strategy must match volatility band", vStart);
  check("filled right after the volatility check, before the strategy check", vStart > 0 && unusable > vStart && call > unusable && call < strat, `${vStart} ${unusable} ${call} ${strat}`);
  const exec = src.indexOf("async function executeToolUnlocked");
  const safety = src.indexOf("runSafetyChecks(name, args)", exec);
  const autoSl = src.indexOf("Number(args.volatility ?? 0)", exec);
  const run = src.indexOf("await fn(args)", exec);
  check("safety checks run before the auto-SL block, which runs before the deploy", exec > 0 && safety > exec && autoSl > safety && run > autoSl, `${safety} ${autoSl} ${run}`);
  const rs = src.indexOf("async function runSafetyChecks");
  check("runSafetyChecks validates the pool with the same args object", src.indexOf("validateDeployPoolThresholds(args)", rs) > rs);
} finally {
  globalThis.fetch = realFetch;
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
