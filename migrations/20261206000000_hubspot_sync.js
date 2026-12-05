// HubSpot sync: which GroupSkope contact/ticket is which HubSpot object, plus per-integration sync state.
exports.up = async (knex) => {
  await knex.schema.createTable("integration_links", (t) => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("provider", 32).notNullable();      // HUBSPOT
    t.string("local_type", 16).notNullable();    // contact | ticket
    t.string("local_id").notNullable();
    t.string("external_id", 64).notNullable();
    t.timestamp("synced_at").notNullable().defaultTo(knex.fn.now());
    t.unique(["organization_id", "provider", "local_type", "local_id"]);
  });
  await knex.schema.alterTable("integration_configs", (t) => {
    t.jsonb("sync_state").notNullable().defaultTo("{}"); // cursors for the background sync
    t.timestamp("last_sync_at");
    t.text("last_sync_error");
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("integration_configs", (t) => { t.dropColumn("sync_state"); t.dropColumn("last_sync_at"); t.dropColumn("last_sync_error"); });
  await knex.schema.dropTableIfExists("integration_links");
};
