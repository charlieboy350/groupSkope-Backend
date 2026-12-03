// PayPal Subscriptions (alongside the dormant Paddle columns). billing_provider: null (offline/dev) | paddle | paypal.
exports.up = async (knex) => {
  await knex.schema.alterTable("subscriptions", t => {
    t.string("paypal_subscription_id").unique();
    t.string("paypal_plan_id");
    t.string("paypal_payer_email");
    t.text("paypal_pending"); // JSON { url, planId, quantity }: a plan / seat change waiting for the owner to approve in PayPal
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("subscriptions", t => {
    for (const c of ["paypal_subscription_id", "paypal_plan_id", "paypal_payer_email", "paypal_pending"]) t.dropColumn(c);
  });
};
