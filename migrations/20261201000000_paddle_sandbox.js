// Per-company Paddle environment: test accounts (sandbox email domains) pay through Paddle sandbox.
exports.up = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => { t.boolean("paddle_sandbox").notNullable().defaultTo(false); });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("organizations", (t) => { t.dropColumn("paddle_sandbox"); });
};
