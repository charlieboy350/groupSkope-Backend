// 1:1 chats: a direct chat is a wa_groups row with kind = 'direct' (wa_group_id = the person's WhatsApp id), so the inbox,
// notes, flags, tickets and reports work for it unchanged. Captured only for numbers with direct_chats switched on.
exports.up = async (knex) => {
  await knex.schema.alterTable("wa_groups", (t) => {
    t.string("kind", 16).notNullable().defaultTo("group"); // group | direct
    t.string("contact_id").references("id").inTable("contacts").onDelete("SET NULL"); // direct chats: who it's with
    t.index(["organization_id", "kind"]);
  });
  await knex.schema.alterTable("whatsapp_connections", (t) => { t.boolean("direct_chats").notNullable().defaultTo(false); });
};
exports.down = async (knex) => {
  await knex("wa_groups").where({ kind: "direct" }).del();
  await knex.schema.alterTable("whatsapp_connections", (t) => { t.dropColumn("direct_chats"); });
  await knex.schema.alterTable("wa_groups", (t) => { t.dropIndex(["organization_id", "kind"]); t.dropColumn("contact_id"); t.dropColumn("kind"); });
};
