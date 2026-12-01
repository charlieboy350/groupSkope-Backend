// Invite links reuse password_resets: purpose = 'reset' (forgot password) or 'invite' (account created by the superadmin).
exports.up = async (knex) => {
  await knex.schema.alterTable("password_resets", (t) => { t.string("purpose", 20).notNullable().defaultTo("reset"); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("password_resets", (t) => { t.dropColumn("purpose"); });
};
