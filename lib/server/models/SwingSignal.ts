import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Swing 4H breakout signali (lib/server/services/swing). Har 4H yopilishida yangi shamlar bo'yicha
 * pozitsiya yangilanadi: TP1 (50%), trailing stop, yopilish. `resultR` — xarajat ayirilgan sof R.
 */
const swingSignalSchema = new Schema(
  {
    symbol: { type: String, required: true },
    /** breakout — 14 kunlik high/low yorilishi; pullback_short — downtrendda EMA20 ga pullback SHORT (paper). */
    strategy: { type: String, enum: ["breakout", "pullback_short"], default: "breakout" },
    side: { type: String, enum: ["LONG", "SHORT"], required: true },
    /** Signal 4H shamining ochilish vaqti — (symbol, barTime) idempotentlik kaliti. */
    barTime: { type: Date, required: true },
    level: { type: Number, required: true },
    atr: { type: Number, required: true },
    entry: { type: Number, required: true },
    initialStop: { type: Number, required: true },
    stop: { type: Number, required: true },
    tp1: { type: Number, required: true },
    tp1Hit: { type: Boolean, default: false },
    best: { type: Number, required: true },
    realizedR: { type: Number, default: 0 },
    remaining: { type: Number, default: 1 },
    /** Oxirgi qayta ishlangan 4H shamning ochilish vaqti. */
    lastBarTime: { type: Date, required: true },
    /** Telegramga oxirgi yuborilgan stop darajasi (trailing yangilanishlari uchun). */
    notifiedStop: { type: Number, required: true },
    status: { type: String, enum: ["open", "closed"], default: "open" },
    exitPrice: { type: Number, default: null },
    exitReason: { type: String, enum: ["sl", "trail", null], default: null },
    resultR: { type: Number, default: null },
    closedAt: { type: Date, default: null },
    telegramMessageId: { type: Number, default: null },
  },
  { timestamps: true },
);
swingSignalSchema.index({ symbol: 1, barTime: 1 }, { unique: true });
swingSignalSchema.index({ status: 1 });

export type SwingSignalDoc = InferSchemaType<typeof swingSignalSchema> & { _id: mongoose.Types.ObjectId };

export const SwingSignal =
  (mongoose.models.SwingSignal as mongoose.Model<SwingSignalDoc> | undefined) ??
  model<SwingSignalDoc>("SwingSignal", swingSignalSchema);

/** Har 4H sham uchun bitta skan — parallel cron chaqiruvlarida ikki marta ishlamaslik uchun. */
const swingScanSchema = new Schema({ barTime: { type: Date, required: true, unique: true } }, { timestamps: true });

export const SwingScan =
  (mongoose.models.SwingScan as mongoose.Model<{ barTime: Date }> | undefined) ??
  model<{ barTime: Date }>("SwingScan", swingScanSchema);
