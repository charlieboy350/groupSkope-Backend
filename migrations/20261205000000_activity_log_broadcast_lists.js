// Activity log (small workspace actions: campaign sent / scheduled / paused, ticket created / closed, member added,
// number connected…) and saved broadcast lists (named sets of selected groups for bulk messages).
exports.up = async (knex) => {
  await knex.schema.createTable("activity_log", t => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("actor_id").references("id").inTable("users").onDelete("SET NULL"); // null = the system (scheduler, WhatsApp, automation)
    t.string("type", 48).notNullable();      // e.g. campaign.sent, ticket.created, member.added, number.connected
    t.string("summary", 500).notNullable();  // human-readable line shown in Logs
    t.string("ref_type", 24); t.string("ref_id");
    t.jsonb("data");
    t.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    t.index(["organization_id", "created_at"]);
  });
  await knex.schema.createTable("broadcast_lists", t => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("name", 80).notNullable();
    t.jsonb("group_ids").notNullable().defaultTo("[]");
    t.string("created_by_id").references("id").inTable("users").onDelete("SET NULL");
    t.timestamps(true, true);
    t.unique(["organization_id", "name"]);
  });
};
exports.down = async (knex) => {
  await knex.schema.dropTableIfExists("broadcast_lists");
  await knex.schema.dropTableIfExists("activity_log");
};
