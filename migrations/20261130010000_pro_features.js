// Real Pro features: external ticket links + AI robot settings.
exports.up = async (knex) => {
  await knex.schema.alterTable("tickets", t => { t.string("external_url"); });
  await knex.schema.alterTable("ai_configs", t => {
    t.boolean("reply_in_groups").notNullable().defaultTo(true);   // false = draft-only (logs the suggested reply, sends nothing)
    t.boolean("create_ticket_on_handoff").notNullable().defaultTo(true);
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("ai_configs", t => { t.dropColumn("reply_in_groups"); t.dropColumn("create_ticket_on_handoff"); });
  await knex.schema.alterTable("tickets", t => { t.dropColumn("external_url"); });
};
