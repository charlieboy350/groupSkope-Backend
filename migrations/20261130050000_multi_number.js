// Multiple WhatsApp numbers per workspace: a friendly label per number + faster per-number lookups.
exports.up = async (knex) => {
  await knex.schema.alterTable("whatsapp_connections", t => { t.string("label"); t.index(["organization_id", "status"]); });
  await knex.schema.alterTable("wa_groups", t => { t.index(["organization_id", "connection_id"]); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("wa_groups", t => { t.dropIndex(["organization_id", "connection_id"]); });
  await knex.schema.alterTable("whatsapp_connections", t => { t.dropIndex(["organization_id", "status"]); t.dropColumn("label"); });
};
