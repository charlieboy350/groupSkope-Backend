// Groups the linked number has left: hidden from the app but kept so their messages, tickets and campaign history stay.
exports.up = async (knex) => {
  await knex.schema.alterTable("wa_groups", (t) => { t.timestamp("left_at").nullable(); t.text("description").nullable(); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("wa_groups", (t) => { t.dropColumn("left_at"); t.dropColumn("description"); });
};
