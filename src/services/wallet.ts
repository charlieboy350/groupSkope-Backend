import { db, newId } from "../lib/db";

/**
 * Prepaid AI wallet. Customers top up (Paddle one-time purchase); every Claude call and voice-note
 * transcription is debited at the provider's real token / minute cost. AI stops when the balance runs out,
 * so the platform is never billed for usage it hasn't collected money for.
 *
 * Profit: applied once, at top-up — credit = (amount paid − Paddle fee) ÷ (1 + AI_MARKUP_PERCENT/100).
 * With the default 1 %: pay $10 → Paddle keeps ~$1.00 → $9.00 ÷ 1.01 = $8.91 of AI usage.
 *
 * Units: micro-dollars (1 USD = 1_000_000). A price of $X per million tokens is exactly X micro-dollars per token.
 */
export const MICROS = 1_000_000;
const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && v !== "" && v !== undefined ? n : d; };

export const walletCfg = () => ({
  markupPercent: num(process.env.AI_MARKUP_PERCENT, 1),
  paddleFeePercent: num(process.env.PADDLE_FEE_PERCENT, 5),     // used only when Paddle doesn't report the real fee
  paddleFeeFixed: num(process.env.PADDLE_FEE_FIXED_USD, 0.5),
  minBalanceUsd: num(process.env.WALLET_MIN_BALANCE_USD, 0.05),  // covers the largest single reply (2k output tokens), so balances never go negative
  sttPerMinute: num(process.env.STT_PRICE_PER_MINUTE_USD, 0.006),
});

/** USD per million tokens. Defaults = Claude Opus 5.5 first-party list prices; on Bedrock set LLM_PRICE_* from AWS's price list. */
export const tokenPrices = () => ({
  input: num(process.env.LLM_PRICE_INPUT_PER_MTOK, 4),
  output: num(process.env.LLM_PRICE_OUTPUT_PER_MTOK, 20),
  cacheRead: num(process.env.LLM_PRICE_CACHE_READ_PER_MTOK, 0.2),
  cacheWrite: num(process.env.LLM_PRICE_CACHE_WRITE_PER_MTOK, 5),
});

export type Usage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
export const usageCostMicros = (u: Usage) => {
  const p = tokenPrices();
  return Math.ceil((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
    + (u.cache_read_input_tokens || 0) * p.cacheRead + (u.cache_creation_input_tokens || 0) * p.cacheWrite);
};

/** Wallet credit (micros) for a top-up. Uses Paddle's real fee/earnings when known, else the configured estimate. */
export function topupCreditMicros(paidCents: number, earningsCents?: number | null) {
  const c = walletCfg();
  const net = earningsCents != null && Number.isFinite(earningsCents) ? earningsCents / 100
    : Math.max(0, (paidCents / 100) * (1 - c.paddleFeePercent / 100) - c.paddleFeeFixed);
  return Math.floor((net / (1 + c.markupPercent / 100)) * MICROS);
}
export const usd = (micros: number) => micros / MICROS;

async function ensure(orgId: string, trx = db) {
  await trx("wallets").insert({ organization_id: orgId, balance_micros: 0 }).onConflict("organization_id").ignore();
}
export async function balanceMicros(orgId: string): Promise<number> {
  await ensure(orgId); const w = await db("wallets").where({ organization_id: orgId }).first(); return Number(w?.balance_micros || 0);
}
/** Gate before any paid AI call. */
export async function canSpend(orgId: string) { return (await balanceMicros(orgId)) >= walletCfg().minBalanceUsd * MICROS; }

type Entry = { type: "topup" | "usage" | "grant" | "adjustment"; amountMicros: number; feature?: string; description?: string; model?: string;
  usage?: Usage; audioSeconds?: number; refType?: string; refId?: string; paidCents?: number; feeCents?: number; userId?: string };

/** Atomically change the balance and write a ledger row. Returns the new balance (micros), or null if this top-up was already applied. */
export async function post(orgId: string, e: Entry): Promise<number | null> {
  return db.transaction(async trx => {
    await ensure(orgId, trx as any);
    if (e.type === "topup" && e.refType && e.refId && await trx("wallet_transactions").where({ type: "topup", ref_type: e.refType, ref_id: e.refId }).first()) return null;
    const [w] = await trx("wallets").where({ organization_id: orgId })
      .update({ balance_micros: trx.raw("balance_micros + ?", [Math.trunc(e.amountMicros)]), updated_at: new Date() }).returning("balance_micros");
    const after = Number((w as any).balance_micros ?? w);
    await trx("wallet_transactions").insert({
      id: newId(), organization_id: orgId, type: e.type, amount_micros: Math.trunc(e.amountMicros), balance_after_micros: after,
      feature: e.feature || null, description: e.description || null, model: e.model || null,
      input_tokens: e.usage?.input_tokens ?? null, output_tokens: e.usage?.output_tokens ?? null,
      cache_read_tokens: e.usage?.cache_read_input_tokens ?? null, cache_write_tokens: e.usage?.cache_creation_input_tokens ?? null,
      audio_seconds: e.audioSeconds ?? null, ref_type: e.refType || null, ref_id: e.refId || null,
      paid_cents: e.paidCents ?? null, fee_cents: e.feeCents ?? null, user_id: e.userId || null,
    });
    return after;
  });
}

/** Debit one Claude call. Costs are charged even if they take the balance slightly below zero (the call already happened). */
export const chargeAi = (orgId: string, feature: string, usage: Usage, model: string | undefined, refId?: string, userId?: string) =>
  post(orgId, { type: "usage", amountMicros: -usageCostMicros(usage), feature, model, usage, refType: refId ? "message" : undefined, refId, userId,
    description: feature === "ai_test" ? "AI robot test" : "AI robot reply" });

export const chargeTranscription = (orgId: string, seconds: number, refId: string) =>
  post(orgId, { type: "usage", amountMicros: -Math.ceil((Math.max(1, seconds) / 60) * walletCfg().sttPerMinute * MICROS), feature: "transcription",
    audioSeconds: seconds, refType: "message", refId, description: "Voice note transcription" });
