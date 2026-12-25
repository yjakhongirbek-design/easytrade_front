import { ENGINE_CONFIG, STRATEGY_LABELS, isNewStrategy, type EngineConfig, type StrategyName } from "./config";
import { plannedRisk, type LifecycleEvent, type TradePlan, type TradeState } from "./lifecycle";
import { rewardRisk } from "./pipeline";
import { marketLine } from "./breadth";
import { formatExplanation, strategyWhy } from "./explain";
import { formatChartRead } from "./analyst/explain";
import type { GroupedSignal } from "./types";
import { formatVobCard } from "./vob-format";

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function fmtPrice(price: number): string {
  const digits = price >= 1000 ? 1 : price >= 100 ? 2 : price >= 1 ? 4 : price >= 0.01 ? 5 : 8;
  return Number(price.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits, useGrouping: false });
}

/** "Session Breakout" → "🆕 Session Breakout" while the strategy has isNew: true. */
export function strategyLabel(name: StrategyName, cfg: EngineConfig = ENGINE_CONFIG): string {
  return isNewStrategy(cfg, name) ? `${cfg.newStrategies.tag} ${STRATEGY_LABELS[name]}` : STRATEGY_LABELS[name];
}

export function strategyList(names: StrategyName[], cfg: EngineConfig = ENGINE_CONFIG): string {
  return names.map((n) => strategyLabel(n, cfg)).join(" + ");
}

/**
 * 🟢 LONG — SOLUSDT | Grade: A
 * Strategies: Trend Pullback + Funding Squeeze + Pre-Pump
 * Entry zone: 182.40 – 183.10
 * ...
 */
/** Levels block (always fits a photo caption). */
export function formatEntryCore(g: GroupedSignal): string {
  const p = g.primary;
  const long = g.direction === "long";
  const validMin = Math.max(1, Math.round((g.expiresAt - g.createdAt) / 60_000));
  const rr = rewardRisk(p);
  return [
    `${long ? "🟢 LONG" : "🔴 SHORT"} — <b>${esc(g.symbol)}</b> | Grade: <b>${g.grade}</b>`,
    `Strategies: ${esc(strategyList(g.strategies))}`,
    `Entry zone: <code>${fmtPrice(p.entryZoneLow)}</code> – <code>${fmtPrice(p.entryZoneHigh)}</code>`,
    `Stop: <code>${fmtPrice(p.stopLoss!)}</code>`,
    `TP1: <code>${fmtPrice(p.tp1!)}</code> | TP2: <code>${fmtPrice(p.tp2!)}</code>`,
    `R:R ≈ 1:${rr.toFixed(1)}`,
    `Valid for: ${validMin} min`,
    ...[marketLine(g.factors, ENGINE_CONFIG)].filter((x): x is string => x !== null).map(esc),
    `<i>${g.regime} · confidence ${g.confidence}</i>`,
  ].join("\n");
}

/** "Nega kirildi" block (why / confirmations / risks) + "📊 Chart tahlili" (analyst), Uzbek. */
export function formatEntryWhy(g: GroupedSignal): string {
  const chart = formatChartRead(g.factors, g.direction, esc, fmtPrice);
  const vob = formatVobCard(g, esc, fmtPrice);
  return [formatExplanation(g, esc), chart, vob].filter(Boolean).join("\n\n");
}

export function formatEntry(g: GroupedSignal): string {
  return `${formatEntryCore(g)}\n\n${formatEntryWhy(g)}`;
}

/** Visible length of Telegram HTML (what the 1024-char caption limit counts). */
export function visibleLength(html: string): number {
  return html.replace(/<[^>]+>/g, "").replace(/&lt;|&gt;|&amp;/g, "x").length;
}

export function formatWatch(g: GroupedSignal): string {
  const long = g.direction === "long";
  return [
    `⚠️ WATCH — <b>${esc(g.symbol)}</b> (possible ${long ? "pump" : "dump"})`,
    esc(g.reasons.join(" + ")),
    `Range: <code>${fmtPrice(g.primary.entryZoneLow)}</code> – <code>${fmtPrice(g.primary.entryZoneHigh)}</code>`,
    "No entry yet — wait for breakout confirmation.",
  ].join("\n");
}

export function formatGroup(g: GroupedSignal): string {
  return g.kind === "watch" ? formatWatch(g) : formatEntry(g);
}

export function formatUpgrade(g: GroupedSignal, added: StrategyName[]): string {
  return [
    `⬆️ <b>Confluence upgrade → Grade ${g.grade}</b>`,
    `+ ${esc(strategyList(added))}`,
    `Strategies: ${esc(strategyList(g.strategies))}`,
    ...g.components.filter((c) => added.includes(c.strategy)).map((c) => `📌 ${esc(strategyWhy(c))}`),
  ].join("\n");
}

export interface UpdateContext {
  symbol: string;
  direction: string;
  plan: TradePlan;
  state: TradeState;
  tp1ClosePct: number;
}

const fmtR = (r: number) => `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)} R`;

/** R of the TP1 level from the actual fill, in planned-risk units (same as the lifecycle). */
function tp1R(ctx: UpdateContext): number | null {
  const fill = ctx.state.fillPrice;
  if (fill === null) return null;
  const s = ctx.direction === "long" ? 1 : -1;
  const risk = plannedRisk(ctx.plan);
  return risk > 0 ? (s * (ctx.plan.tp1 - fill)) / risk : null;
}

/** Reply text for one lifecycle event (sent as a reply to the original signal message). */
export function formatUpdate(event: LifecycleEvent, ctx: UpdateContext): string | null {
  const r = ctx.state.resultR;
  const pct = Math.round(ctx.tp1ClosePct * 100);
  const t1 = tp1R(ctx);
  let text: string | null = null;
  switch (event) {
    case "filled":
      text = `✅ <b>Entry filled</b> at <code>${ctx.state.fillPrice !== null ? fmtPrice(ctx.state.fillPrice) : "—"}</code>`;
      break;
    case "tp1":
      text = `🎯 <b>TP1 hit</b> (${t1 !== null ? fmtR(t1) : "TP1"}). Close ${pct}%, move stop to breakeven`;
      break;
    case "tp2":
      text = `🎯🎯 <b>TP2 hit</b> (${r !== null ? fmtR(r) : ""}). Signal closed`;
      break;
    case "trail":
      text = `🔒 <b>Closed by trailing stop</b> (${r !== null ? fmtR(r) : ""})`;
      break;
    case "be":
      text = `⚖️ <b>Closed at breakeven</b> (${r !== null ? fmtR(r) : ""} from TP1 part)`;
      break;
    case "sl":
      text = `❌ <b>Stop loss</b> (${r !== null ? fmtR(r) : "−1 R"})`;
      break;
    case "expired":
      text = "⌛ <b>Expired</b>, not filled";
      break;
    case "invalidated":
      text = "❌ <b>Invalidated</b> — setup broke before entry";
      break;
    case "timeout":
      text = `⏱ <b>Closed (max hold time)</b> (${r !== null ? fmtR(r) : ""})`;
      break;
  }
  return text && `${text}\n<i>${ctx.direction === "long" ? "LONG" : "SHORT"} · ${esc(ctx.symbol)}</i>`;
}

/** Events that count as a success for the "✅ Natijalar" topic: a target hit, or a final close in profit. */
export function isSuccessEvent(event: LifecycleEvent, resultR: number | null): boolean {
  if (event === "tp1" || event === "tp2") return true;
  return (event === "trail" || event === "be" || event === "timeout") && resultR !== null && resultR > 0;
}

/** Post for the results topic (one success event of one signal). `link` = the original signal message. */
export function formatResultPost(event: LifecycleEvent, ctx: UpdateContext & { strategy: string; link: string | null }): string | null {
  if (!isSuccessEvent(event, ctx.state.resultR)) return null;
  const r = ctx.state.resultR;
  const t1 = tp1R(ctx);
  const head =
    event === "tp1"
      ? `🎯 <b>TP1</b>${t1 !== null ? ` · ${fmtR(t1)}` : ""} — ${Math.round(ctx.tp1ClosePct * 100)}% yopildi, stop BE`
      : event === "tp2"
        ? `🎯🎯 <b>TP2</b> — to'liq yopildi${r !== null ? ` · <b>${fmtR(r)}</b>` : ""}`
        : `🏁 <b>Foyda bilan yopildi</b>${r !== null ? ` · <b>${fmtR(r)}</b>` : ""}`;
  const label = STRATEGY_LABELS[ctx.strategy as StrategyName] ?? ctx.strategy;
  const lines = [
    `✅ <b>${esc(ctx.symbol)}</b> ${ctx.direction === "long" ? "LONG" : "SHORT"} · Futures`,
    head,
    `<i>${esc(label)}</i>`,
  ];
  if (ctx.link) lines.push(`<a href="${ctx.link}">Signalni ko'rish →</a>`);
  return lines.join("\n");
}
