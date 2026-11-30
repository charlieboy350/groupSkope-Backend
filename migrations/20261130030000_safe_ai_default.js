// Safety: the AI robot must never start posting into real groups without an explicit opt-in.
// Default to suggest-only and switch every existing workspace to it; multiple ticket links per ticket.
exports.up = async (knex) => {
  await knex.schema.alterTable("ai_configs", t => { t.boolean("reply_in_groups").notNullable().defaultTo(false).alter(); });
  await knex("ai_configs").update({ reply_in_groups: false });
  await knex.schema.alterTable("tickets", t => { t.jsonb("external_links").notNullable().defaultTo("[]"); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("tickets", t => { t.dropColumn("external_links"); });
  await knex.schema.alterTable("ai_configs", t => { t.boolean("reply_in_groups").notNullable().defaultTo(true).alter(); });
};
