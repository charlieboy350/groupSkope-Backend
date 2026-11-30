// Settings: user profile fields, company details, subscription cancellation + billing history.
exports.up = async (knex) => {
  await knex.schema.alterTable("users", t => { t.text("avatar_url"); t.string("phone"); t.string("job_title"); });
  await knex.schema.alterTable("organizations", t => { t.string("website"); t.string("phone"); t.string("support_email"); });
  await knex.schema.alterTable("subscriptions", t => { t.boolean("cancel_at_period_end").notNullable().defaultTo(false); });
  await knex.schema.createTable("billing_events", t => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("user_id").references("id").inTable("users").onDelete("SET NULL");
    t.string("type").notNullable();          // plan_changed | cancel_scheduled | resumed | invoice_paid (Stripe)
    t.string("from_plan"); t.string("to_plan");
    t.integer("amount_cents"); t.string("currency").defaultTo("usd");
    t.string("external_id");                 // Stripe invoice / event id
    t.timestamps(true, true);
  });
  // Existing subscriptions without a period: start a 14-day trial window from now so renewal dates are meaningful.
  await knex("subscriptions").whereNull("current_period_end").update({ current_period_end: knex.raw("now() + interval '14 days'") });
};
exports.down = async (knex) => {
  await knex.schema.dropTableIfExists("billing_events");
  await knex.schema.alterTable("subscriptions", t => t.dropColumn("cancel_at_period_end"));
  await knex.schema.alterTable("organizations", t => { t.dropColumn("website"); t.dropColumn("phone"); t.dropColumn("support_email"); });
  await knex.schema.alterTable("users", t => { t.dropColumn("avatar_url"); t.dropColumn("phone"); t.dropColumn("job_title"); });
};
