// Public API keys and outgoing webhooks (+ their delivery log).
exports.up = async (knex) => {
  await knex.schema.createTable("api_keys", (t) => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("name").notNullable();
    t.string("prefix", 24).notNullable();          // shown in the UI: "gsk_live_AbCd…"
    t.string("key_hash", 64).notNullable().unique(); // sha256 of the full key; the key itself is never stored
    t.string("created_by_id").references("id").inTable("users").onDelete("SET NULL");
    t.timestamp("last_used_at"); t.timestamp("revoked_at");
    t.timestamps(true, true);
    t.index(["organization_id"]);
  });
  await knex.schema.createTable("webhooks", (t) => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("url", 2048).notNullable();
    t.jsonb("events").notNullable().defaultTo("[]");
    t.text("secret").notNullable();                 // signing secret, encrypted at rest
    t.boolean("enabled").notNullable().defaultTo(true);
    t.integer("consecutive_failures").notNullable().defaultTo(0);
    t.timestamp("last_delivery_at"); t.integer("last_status"); t.text("disabled_reason");
    t.timestamps(true, true);
    t.index(["organization_id"]);
  });
  await knex.schema.createTable("webhook_deliveries", (t) => {
    t.string("id").primary();
    t.string("webhook_id").notNullable().references("id").inTable("webhooks").onDelete("CASCADE");
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("event", 64).notNullable();
    t.jsonb("payload").notNullable();
    t.string("status", 16).notNullable().defaultTo("pending"); // pending | success | failed
    t.integer("attempts").notNullable().defaultTo(0);
    t.integer("response_status"); t.text("error");
    t.timestamp("next_attempt_at").notNullable().defaultTo(knex.fn.now());
    t.timestamp("delivered_at");
    t.timestamps(true, true);
    t.index(["status", "next_attempt_at"]); t.index(["webhook_id", "created_at"]);
  });
};
exports.down = async (knex) => {
  await knex.schema.dropTableIfExists("webhook_deliveries");
  await knex.schema.dropTableIfExists("webhooks");
  await knex.schema.dropTableIfExists("api_keys");
};
