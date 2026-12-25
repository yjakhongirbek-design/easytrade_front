/**
 * "Nega kirildi" — a plain-language (Uzbek) explanation of a signal, built ONLY from values the engine
 * already computed (strategy factors, targets, market / USDT.D, data factors). No AI, no invented numbers.
 *
 *   why      one line per agreeing strategy: what its setup saw
 *   confirm  supporting evidence (confluence, open sky, structural TP, USDT.D, divergences, flows…)
 *   warn     things that speak against the trade
 */
import { STRATEGY_LABELS, type StrategyName } from "./config";
import type { FactorValue, GroupedSignal, Signal } from "./types";

type F = Record<string, FactorValue>;
const num = (x: FactorValue | undefined): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const fx = (x: number, d = 1) => x.toFixed(d);
const signed = (x: number, d = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;

const LEVEL_UZ: Record<string, string> = {
  PDH: "kechagi kun yuqorisi (PDH)",
  PDL: "kechagi kun pasti (PDL)",
  PWH: "o'tgan hafta yuqorisi (PWH)",
  PWL: "o'tgan hafta pasti (PWL)",
  "Equal highs": "teng yuqorilar (equal highs)",
  "Equal lows": "teng pastlar (equal lows)",
};

const SOURCE_UZ: Record<string, string> = {
  pw: "haftalik high/low",
  pd: "kunlik high/low",
  equal: "teng high/low",
  swing4h: "4H swing",
  swing1h: "1H swing",
  ob1h: "1H order block",
  round: "yumaloq narx",
  wall: "order book devori",
};
const sourcesUz = (src: FactorValue | undefined) =>
  typeof src === "string" && src !== "fixed" ? src.split("+").map((s) => SOURCE_UZ[s] ?? s).join(" + ") : null;

/** One sentence per strategy, from that component's own factors. */
export function strategyWhy(sig: Signal): string {
  const f = sig.factors;
  const long = sig.direction === "long";
  const up = long ? "yuqoriga" : "pastga";
  const name = STRATEGY_LABELS[sig.strategy];
  switch (sig.strategy as StrategyName) {
    case "trend_pullback": {
      const adx = num(f.tp_adx4h);
      const zone = f.tp_zone === "fib" ? "Fibonacci zonasiga" : "EMA zonasiga";
      const trigger = f.tp_engulf ? `${long ? "bullish" : "bearish"} engulfing sham` : `oxirgi ${long ? "lower high" : "higher low"} buzildi`;
      return `${name}: 4H trend ${up}${adx !== null ? ` (ADX ${fx(adx, 0)})` : ""}, narx 1H da ${zone} qaytdi va 15m da ${trigger} — trend davomiga kirish.`;
    }
    case "pre_pump": {
      const vol = num(f.pp_breakout_vol);
      return `${name}: uzoq siqilgan (past volatillik) range${vol !== null ? ` hajm ${fx(vol)}x bilan` : ""} ${up} buzildi — kuchli harakat boshlanishi.`;
    }
    case "funding_squeeze": {
      const fr = num(f.fs_funding);
      const oi = num(f.fs_oi_chg_pct);
      return long
        ? `${name}: funding manfiy${fr !== null ? ` (${fx(fr * 100, 3)}%)` : ""} — shortlar ko'p${oi !== null ? `, OI ${signed(oi)}%` : ""}, lekin narx yangi past qila olmayapti va 15m struktura yuqoriga buzildi — short squeeze kutilmoqda.`
        : `${name}: funding yuqori${fr !== null ? ` (${fx(fr * 100, 3)}%)` : ""} — longlar ko'p, OI 24 soatlik maksimumda, lekin narx yangi yuqori qila olmayapti va 15m struktura pastga buzildi — long squeeze kutilmoqda.`;
    }
    case "liquidity_sweep": {
      const lvl = typeof f.ls_level === "string" ? LEVEL_UZ[f.ls_level] ?? f.ls_level : "muhim level";
      const vol = num(f.ls_vol_ratio);
      return `${name}: ${lvl} ortidagi stoplar supurildi${vol !== null ? ` (hajm ${fx(vol)}x)` : ""}, narx qaytib ichkarida yopildi va ${long ? "bullish" : "bearish"} tasdiq berdi — teskari harakat kutilmoqda.`;
    }
    case "breakout_retest": {
      const h = num(f.br_range_atr);
      const vol = num(f.br_vol_ratio);
      return `${name}: ${h !== null ? `${fx(h)} ATR'lik ` : ""}range${vol !== null ? ` hajm ${fx(vol)}x bilan` : ""} ${up} buzildi, narx buzilgan levelga qaytib test qilyapti va u ushlab turibdi.`;
    }
    case "session_breakout": {
      const ses = typeof f.sb_session === "string" ? f.sb_session : "London/NY";
      const vol = num(f.sb_vol_ratio);
      return `${name}: ${ses} sessiyasida Osiyo ${long ? "yuqorisi" : "pasti"}${vol !== null ? ` hajm ${fx(vol)}x bilan` : ""} buzildi — retest zonasidan kirish.`;
    }
    case "relative_strength": {
      const rs = num(f.rs_rs4h);
      const btc = num(f.rs_btc4h_seen);
      return long
        ? `${name}: BTC${btc !== null ? ` ${signed(btc)}%` : ""} tushganda ham coin undan${rs !== null ? ` ${signed(rs)}%` : ""} kuchli turdi (4h); BTC barqarorlashdi va coin range yuqorisini buzdi.`
        : `${name}: BTC${btc !== null ? ` ${signed(btc)}%` : ""} o'sganda ham coin undan${rs !== null ? ` ${fx(Math.abs(rs))}%` : ""} kuchsiz qoldi (4h); BTC rad etildi va coin range pastini buzdi.`;
    }
    case "momentum_continuation": {
      const imp = num(f.mc_impulse_atr1h);
      const depth = num(f.mc_depth);
      const vol = num(f.mc_trigger_vol);
      return `${name}: kuchli ${long ? "o'sish" : "tushish"} impulsi${imp !== null ? ` (${fx(imp)} ATR 1H)` : ""}, keyin sayoz flag${depth !== null ? ` (${fx(depth * 100, 0)}% qaytish)` : ""} va impuls ${long ? "yuqorisi" : "pasti"}${vol !== null ? ` hajm ${fx(vol)}x bilan` : ""} buzildi — harakat davom etishi kutilmoqda.`;
    }
    case "ict_order_block": {
      const disp = num(f.ob_disp_atr);
      return `${name}: 4H trend ${long ? "yuqoriga" : "pastga"}; narx ${long ? "pastdagi" : "yuqoridagi"} likvidlikni olib (sweep), keyin struktura buzildi${disp !== null ? ` (${fx(disp)} ATR displacement, FVG bilan)` : ""} — order block'ga limit order qo'yildi.`;
    }
    case "vob_reversal": {
      const tfs = typeof f.vob_tfs === "string" ? f.vob_tfs.toUpperCase().replace(/\+/g, " + ") : "HTF";
      const sh = num(f.vob_share);
      return `${name}: narx ${tfs} bo'yicha ustma-ust tushgan kuchli ${long ? "demand" : "supply"} zonaga${sh !== null ? ` (hajm ulushi ${fx(sh, 0)}%)` : ""} qaytdi, ${long ? "pastdagi" : "yuqoridagi"} likvidlikni olib, ${String(f.vob_choch_tf ?? "15m")} CHoCH sham yopilishi bilan tasdiqlandi — CHoCH'dan keyingi kichik OB retestiga limit order.`;
    }
    default:
      return `${name}: ${sig.reasons.slice(0, 2).join(", ")}`;
  }
}

export interface Explanation {
  why: string[];
  confirm: string[];
  warn: string[];
}

export function explainGroup(g: GroupedSignal): Explanation {
  const f: F = g.factors;
  const long = g.direction === "long";
  const why = g.components.map(strategyWhy);
  const confirm: string[] = [];
  const warn: string[] = [];

  if (g.strategies.length >= 2) confirm.push(`${g.strategies.length} ta strategiya bir vaqtda kelishdi`);

  // Targets / structure
  if (f.tgt_open_sky === true) confirm.push(`oldinda kuchli ${long ? "qarshilik" : "support"} yo'q (open sky)`);
  const tp1 = sourcesUz(f.tgt_tp1_src);
  const tp2 = sourcesUz(f.tgt_tp2_src);
  if (tp1 || tp2) confirm.push(`TP real levellarda: ${[tp1 && `TP1 — ${tp1}`, tp2 && `TP2 — ${tp2}`].filter(Boolean).join(", ")}`);

  // USDT.D + market breadth
  const u4 = num(f.usdtd_chg_4h_pp);
  if (f.usdtd_with === true && u4 !== null) confirm.push(`USDT.D 4 soatda ${u4 < 0 ? "tushdi" : "ko'tarildi"} (${signed(u4, 2)} pp) — ${long ? "LONG" : "SHORT"} foydasiga`);
  if (f.usdtd_against === true && u4 !== null) warn.push(`USDT.D 4 soatda ${u4 < 0 ? "tushyapti" : "ko'tarilyapti"} (${signed(u4, 2)} pp) — ${long ? "LONG" : "SHORT"}ga qarshi`);
  const up4 = num(f.mkt_up4h_pct);
  if (f.mkt_state === "late_long" && up4 !== null) warn.push(`bozor allaqachon keng o'sgan (coinlarning ${fx(up4, 0)}% i 4h da +) — kech kirish xavfi`);
  if (f.mkt_state === "with") confirm.push("butun bozor ham shu tomonga harakatlanyapti");
  if (f.mkt_state === "against" && up4 !== null) confirm.push(`bozorga qarshi setup (coinlarning ${fx(up4, 0)}% i ${long ? "tushyapti" : "o'syapti"}) — tarixan biroz ijobiy`);

  // Supporting factors
  if (f.sf_rsi_div === true) confirm.push("RSI divergensiya");
  if (f.sf_cvd_div === true) confirm.push("CVD divergensiya");
  const rs = num(f.sf_rs_btc_pct);
  if (rs !== null && g.symbol !== "BTCUSDT" && (long ? rs > 0 : rs < 0)) confirm.push(`BTC'ga nisbatan ${long ? "kuchli" : "kuchsiz"} (${signed(rs)}%)`);
  const vw = num(f.sf_vwap_dist_pct);
  if (vw !== null && (long ? vw > 0 : vw < 0)) confirm.push(`narx VWAP'dan ${long ? "yuqorida" : "pastda"}`);

  // Data providers (order flow, book, positioning, spot)
  if (f.df_absorption_aligned === true) confirm.push(`${long ? "sotuvchilar" : "xaridorlar"} yutib yuborildi (absorption)`);
  if (f.df_absorption_opposed === true) warn.push("absorption savdoga qarshi");
  if (f.df_delta_div_aligned === true) confirm.push("delta divergensiya");
  if (f.df_delta_div_opposed === true) warn.push("delta divergensiya savdoga qarshi");
  if (f.df_book_imbalance_aligned === true) confirm.push(`order book ${long ? "xaridorlar" : "sotuvchilar"} tomonda`);
  if (f.df_book_imbalance_opposed === true) warn.push(`order book ${long ? "sotuvchilar" : "xaridorlar"} tomonda`);
  if (f.df_wall_behind === true) confirm.push(`orqada katta ${long ? "bid" : "ask"} devori ushlab turibdi`);
  if (f.df_wall_ahead === true) warn.push(`oldinda katta ${long ? "ask" : "bid"} devori bor`);
  if (f.df_sweep_at_wall === true) confirm.push("sweep katta devorga urildi");
  if (f.df_crowd_against === true) confirm.push(`olomon teskari tomonda (${long ? "short" : "long"}lar ko'p) — contrarian`);
  if (f.df_crowd_with === true) warn.push(`olomon ham ${long ? "long" : "short"}da — gavjum tomon`);
  if (f.df_taker_extreme_with === true) confirm.push(`agressiv ${long ? "xarid" : "sotuv"} oqimi kuchli`);
  if (f.df_spot_driven === true) confirm.push("harakat spot bozordan kelyapti (sog'lom)");
  if (f.df_futures_driven === true) warn.push("harakat faqat futures'dan (spot qo'llamayapti)");

  // Structure ahead (informational: backtest showed a near level is not a loss signal by itself)
  const room = num(f.tgt_room_r);
  if (room !== null && room < 1 && f.tgt_open_sky !== true) warn.push(`yaqin kuchli level ${fx(room, 2)}R masofada`);

  return { why, confirm, warn };
}

/** Telegram HTML block. `esc` is the caller's HTML escaper. */
export function formatExplanation(g: GroupedSignal, esc: (s: string) => string): string {
  const e = explainGroup(g);
  const lines = ["📌 <b>Nega kirildi:</b>", ...e.why.map((w) => `• ${esc(w)}`)];
  if (e.confirm.length) lines.push(`✅ <b>Tasdiqlar:</b> ${esc(e.confirm.join("; "))}`);
  if (e.warn.length) lines.push(`⚠️ <b>Xavflar:</b> ${esc(e.warn.join("; "))}`);
  return lines.join("\n");
}
