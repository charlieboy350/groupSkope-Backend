/**
 * One-time PayPal setup for an environment: creates the GroupSkope product, the Core / Pro monthly per-user plans
 * and the webhook, then prints (and, with --write, saves to .env) the ids the API needs.
 *
 *   npm run paypal:setup -- sandbox --write
 *   npm run paypal:setup -- live            (prints the lines to add to the server's .env)
 *
 * Needs PAYPAL_<SANDBOX|LIVE>_CLIENT_ID / _CLIENT_SECRET. Safe to re-run: existing plans / webhook are reused.
 * Webhook URL: PAYPAL_WEBHOOK_URL or https://api.groupskope.com/api/billing/paypal/webhook
 */
import "../lib/loadEnv";
import fs from "fs";
import path from "path";
import { PLANS, PlanId } from "../shared";
import { paypal, paypalCfg, paypalHasKeys, PaypalEnv } from "../services/paypal";

const WEBHOOK_EVENTS = [
  "BILLING.SUBSCRIPTION.ACTIVATED", "BILLING.SUBSCRIPTION.UPDATED", "BILLING.SUBSCRIPTION.RE-ACTIVATED", "BILLING.SUBSCRIPTION.CANCELLED",
  "BILLING.SUBSCRIPTION.SUSPENDED", "BILLING.SUBSCRIPTION.EXPIRED", "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
  "PAYMENT.SALE.COMPLETED", "PAYMENT.SALE.REFUNDED", "PAYMENT.SALE.REVERSED",
  "PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.REFUNDED", "PAYMENT.CAPTURE.REVERSED",
];

async function main() {
  const arg = process.argv[2]; const write = process.argv.includes("--write");
  if (arg !== "sandbox" && arg !== "live") { console.error("Usage: npm run paypal:setup -- sandbox|live [--write]"); process.exit(1); }
  const env: PaypalEnv = arg === "live" ? "production" : "sandbox"; const KEY = arg === "live" ? "LIVE" : "SANDBOX";
  if (!paypalHasKeys(env)) { console.error(`Set PAYPAL_${KEY}_CLIENT_ID and PAYPAL_${KEY}_CLIENT_SECRET first.`); process.exit(1); }
  const cfg = paypalCfg(env);

  // Product (reuse one named GroupSkope).
  const products = await paypal<any>(env, "GET", "/v1/catalogs/products?page_size=20");
  let product = (products.products || []).find((p: any) => p.name === "GroupSkope");
  if (!product) product = await paypal<any>(env, "POST", "/v1/catalogs/products", {
    name: "GroupSkope", description: "Customer support tool for WhatsApp groups", type: "SERVICE", category: "SOFTWARE", home_url: "https://groupskope.com" });
  console.log("Product:", product.id);

  // Plans: monthly, per user (quantity = seats), price from shared.ts.
  const existing = await paypal<any>(env, "GET", `/v1/billing/plans?product_id=${product.id}&page_size=20`);
  const planIds: Record<PlanId, string> = { core_29: "", pro_40: "" };
  for (const id of Object.keys(PLANS) as PlanId[]) {
    const p = PLANS[id]; const name = `GroupSkope ${p.name} (per user / month)`;
    const configured = cfg.plans[id];
    const hit = (existing.plans || []).find((x: any) => (configured && x.id === configured) || (x.name === name && x.status === "ACTIVE"));
    if (hit) { planIds[id] = hit.id; console.log(`${p.name} plan (existing):`, hit.id); continue; }
    const plan = await paypal<any>(env, "POST", "/v1/billing/plans", {
      product_id: product.id, name, status: "ACTIVE", quantity_supported: true,
      description: `${p.name} — $${p.priceUsd} per user per month`,
      billing_cycles: [{ frequency: { interval_unit: "MONTH", interval_count: 1 }, tenure_type: "REGULAR", sequence: 1, total_cycles: 0,
        pricing_scheme: { fixed_price: { value: String(p.priceUsd), currency_code: "USD" } } }],
      payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: "CANCEL", payment_failure_threshold: 3 },
    });
    planIds[id] = plan.id; console.log(`${p.name} plan (created):`, plan.id);
  }

  // Webhook (reuse one with the same URL, making sure it listens to every event we handle).
  const url = process.env.PAYPAL_WEBHOOK_URL || "https://api.groupskope.com/api/billing/paypal/webhook";
  const hooks = await paypal<any>(env, "GET", "/v1/notifications/webhooks");
  let hook = (hooks.webhooks || []).find((w: any) => w.url === url);
  if (!hook) hook = await paypal<any>(env, "POST", "/v1/notifications/webhooks", { url, event_types: WEBHOOK_EVENTS.map(name => ({ name })) });
  else await paypal(env, "PATCH", `/v1/notifications/webhooks/${hook.id}`, [{ op: "replace", path: "/event_types", value: WEBHOOK_EVENTS.map(name => ({ name })) }]);
  console.log("Webhook:", hook.id, "→", url);

  const lines = { [`PAYPAL_${KEY}_PLAN_CORE`]: planIds.core_29, [`PAYPAL_${KEY}_PLAN_PRO`]: planIds.pro_40, [`PAYPAL_${KEY}_WEBHOOK_ID`]: hook.id };
  if (write) {
    const file = path.join(process.cwd(), ".env"); let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    for (const [k, v] of Object.entries(lines)) text = new RegExp(`^${k}=.*$`, "m").test(text) ? text.replace(new RegExp(`^${k}=.*$`, "m"), `${k}=${v}`) : text + `\n${k}=${v}`;
    fs.writeFileSync(file, text.endsWith("\n") ? text : text + "\n"); console.log("\nSaved to .env");
  } else console.log("\nAdd to the server's .env:\n" + Object.entries(lines).map(([k, v]) => `${k}=${v}`).join("\n"));
}
main().catch(e => { console.error(String(e?.message || e)); process.exit(1); });
