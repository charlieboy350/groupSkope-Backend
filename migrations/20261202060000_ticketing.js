// Ticketing: per-workspace ticket numbers (#42), history + comments, SLA-breach marker, ticket settings.
exports.up = async (knex) => {
  await knex.schema.alterTable("tickets", (t) => {
    t.integer("number");
    t.timestamp("sla_breached_at");
    t.string("source", 16).notNullable().defaultTo("app"); // app | api | automation | emoji | ai
  });
  // Number existing tickets per workspace, oldest first.
  await knex.raw(`UPDATE tickets t SET number = n.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY organization_id ORDER BY created_at, id) AS rn FROM tickets) n WHERE n.id = t.id`);
  await knex.schema.alterTable("tickets", (t) => { t.unique(["organization_id", "number"]); t.index(["organization_id", "status"]); });
  // Overdue tickets from before this change: don't send alerts for old breaches.
  await knex("tickets").whereIn("status", ["OPEN", "IN_PROGRESS"]).where("sla_due_at", "<", knex.fn.now()).update({ sla_breached_at: knex.fn.now() });

  await knex.schema.createTable("ticket_events", (t) => {
    t.string("id").primary();
    t.string("ticket_id").notNullable().references("id").inTable("tickets").onDelete("CASCADE");
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("actor_id").references("id").inTable("users").onDelete("SET NULL");
    t.string("type", 32).notNullable(); // comment | created | status | priority | assignee | title | description | sla_due | sla_breached | customer_notified | notify_failed
    t.text("body");                     // comment text
    t.jsonb("data");                    // { from, to, … }
    t.timestamps(true, true);
    t.index(["ticket_id", "created_at"]);
  });
  await knex.schema.alterTable("organizations", (t) => { t.jsonb("ticket_settings").notNullable().defaultTo("{}"); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => { t.dropColumn("ticket_settings"); });
  await knex.schema.dropTableIfExists("ticket_events");
  await knex.schema.alterTable("tickets", (t) => {
    t.dropUnique(["organization_id", "number"]); t.dropIndex(["organization_id", "status"]);
    t.dropColumn("number"); t.dropColumn("sla_breached_at"); t.dropColumn("source");
  });
};
