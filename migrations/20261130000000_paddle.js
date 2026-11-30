// Paddle Billing: link subscriptions to Paddle + idempotent webhook log.
exports.up = async (knex) => {
  await knex.schema.alterTable("subscriptions", t => {
    t.string("billing_provider");            // null (offline/dev) | paddle
    t.string("paddle_customer_id");
    t.string("paddle_subscription_id").unique();
    t.string("paddle_price_id");
  });
  await knex.schema.alterTable("billing_events", t => { t.string("invoice_number"); t.string("status"); });
  await knex.schema.createTable("webhook_events", t => {
    t.string("id").primary();                // provider event id (e.g. Paddle evt_…) — makes webhook handling idempotent
    t.string("provider").notNullable();
    t.string("type").notNullable();
    t.string("organization_id");
    t.timestamp("received_at").notNullable().defaultTo(knex.fn.now());
  });
};
exports.down = async (knex) => {
  await knex.schema.dropTableIfExists("webhook_events");
  await knex.schema.alterTable("billing_events", t => { t.dropColumn("invoice_number"); t.dropColumn("status"); });
  await knex.schema.alterTable("subscriptions", t => { for (const c of ["billing_provider", "paddle_customer_id", "paddle_subscription_id", "paddle_price_id"]) t.dropColumn(c); });
};
