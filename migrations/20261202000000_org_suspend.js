// Superadmin can suspend a company (no logins, no sending, WhatsApp sessions stopped) and reactivate it.
exports.up = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => {
    t.timestamp("suspended_at").nullable();
    t.string("suspended_reason", 300).nullable();
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => { t.dropColumn("suspended_at"); t.dropColumn("suspended_reason"); });
};
