// When (and which version of) the Terms of Service & Privacy Policy each user accepted.
exports.up = async (knex) => {
  await knex.schema.alterTable("users", (t) => { t.timestamp("terms_accepted_at").nullable(); t.string("terms_version", 20).nullable(); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("users", (t) => { t.dropColumn("terms_accepted_at"); t.dropColumn("terms_version"); });
};
