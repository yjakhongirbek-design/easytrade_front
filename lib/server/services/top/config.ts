/**
 * "⭐ Top signallar" — mavjud manbalardan kuniga 1–3 ta eng kuchli signal (kurator, yangi strategiya emas).
 *
 * Ball = manbaning tasdiqlangan o'rtacha natijasi (R / savdo) + boshqa strategiya tasdiqlasa bonus.
 * Swing 4H: backtest 2022–26, 60 perp, +0.08…+0.16R / savdo, har yili + → 0.10.
 * Replay (14 kun, `top-replay.ts`) bilan tekshiriladi: Top'dagi o'rtacha R hammasidan past bo'lmasligi kerak.
 */
export type TopSource = "fq_v3" | "fq_4h" | "smc_4h" | "engine" | "swing4h";

export const TOP_CONFIG = {
  /**
   * Manba bahosi (R). 0 — Top'ga kirmaydi. Live 30 kun omillar tahlili (`_top-factors`, 2026-12-11):
   *   fq_v3 pullback +0.235R (156), fq_v3 breakout −0.10R (13) → 0;
   *   fq_4h yolg'iz −1.0R (4/4 SL), konfluens bilan +0.57R (9) → faqat konfluens bilan;
   *   engine −0.04R (142), confidence yuqori bo'lsa yanada yomon (75+: −0.30R) → 0;
   *   smc_4h kam dalil (5 ta) → faqat konfluens bilan.
   */
  prior: {
    fq_v3: 0.23,
    fq_v3_breakout: 0,
    fq_4h: 0.08,
    smc_4h: 0.05,
    engine: 0,
    swing4h: 0, // 2026-12-15: foydalanuvchi so'rovi — 14 kunlik breakout Top'ga ham chiqmaydi
  },
  /** Boshqa manba (Top'ga kirmaydiganlari ham) 24 soat ichida xuddi shu coin + yo'nalishni bergan. */
  confluenceBonus: 0.15,
  /** Shundan past ball — yuborilmaydi (fq_4h / smc_4h yolg'iz o'tmaydi). */
  minScore: 0.1,
  /** Shundan yuqori — "YUQORI" ishonch (amalda: konfluens); kunning 3-sloti 16:00 UTC gacha faqat shunday signallarga. */
  highScore: 0.3,
  perDay: 3,
  /** 3-slotni kunning oxirigacha saqlash: shu soatgacha (UTC) faqat yuqori ballilar. */
  reserveUntilHour: 16,
  /** Bir vaqtda Top oqimida ochiq pozitsiyalar. */
  maxOpen: 4,
  /** Bir coin shuncha vaqtda bir marta. */
  symbolCooldownMs: 24 * 3_600_000,
  /** Nomzod shundan eski bo'lsa — kirish kechikkan, olinmaydi. */
  freshMs: 30 * 60_000,
  /** Konfluens oynasi. */
  confluenceMs: 24 * 3_600_000,
  /** Xabardagi risk tavsiyasi (% kapital). */
  riskPct: 1,
} as const;

export const SOURCE_LABEL: Record<TopSource, string> = {
  fq_v3: "Swing 1H",
  fq_4h: "Swing 4H + Fib",
  smc_4h: "SMC 4H",
  engine: "Engine (trend)",
  swing4h: "Breakout 4H",
};
