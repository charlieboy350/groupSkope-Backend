// Quoted replies: a message can answer an earlier one (sent from groupSkope, or quoted on a phone).
exports.up = async (knex) => {
  await knex.schema.alterTable("messages", (t) => {
    t.string("quoted_message_id").references("id").inTable("messages").onDelete("SET NULL");
    t.string("quoted_wa_id"); // WhatsApp id of the quoted message (kept even if we never stored that message)
    t.index(["organization_id", "wa_message_id"]); // looking up quoted / reacted-to messages
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("messages", (t) => { t.dropIndex(["organization_id", "wa_message_id"]); t.dropColumn("quoted_wa_id"); t.dropColumn("quoted_message_id"); });
};
