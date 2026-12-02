// Team inbox: each chat (group or 1:1) has an owner on the team, assigned by hand or automatically.
exports.up = async (knex) => {
  await knex.schema.alterTable("wa_groups", (t) => {
    t.string("assignee_id").references("id").inTable("users").onDelete("SET NULL");
    t.timestamp("assigned_at");
    t.index(["organization_id", "assignee_id"]);
  });
  await knex.schema.alterTable("users", (t) => {
    t.boolean("accepting_chats").notNullable().defaultTo(true); // off = "away": skipped by auto-assignment
    t.timestamp("last_assigned_at"); // round robin: the teammate assigned longest ago goes next
  });
  await knex.schema.alterTable("organizations", (t) => { t.jsonb("inbox_settings").notNullable().defaultTo("{}"); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => { t.dropColumn("inbox_settings"); });
  await knex.schema.alterTable("users", (t) => { t.dropColumn("last_assigned_at"); t.dropColumn("accepting_chats"); });
  await knex.schema.alterTable("wa_groups", (t) => { t.dropIndex(["organization_id", "assignee_id"]); t.dropColumn("assigned_at"); t.dropColumn("assignee_id"); });
};
