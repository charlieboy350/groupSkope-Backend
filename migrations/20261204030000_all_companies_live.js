// Payments default to live (real PayPal). Earlier, every company was put on sandbox while live billing wasn't set up;
// from now on the superadmin switches single companies to sandbox (Superadmin → Customers → Payments).
exports.up = async (knex) => {
  await knex.schema.alterTable("organizations", t => { t.boolean("paddle_sandbox").notNullable().defaultTo(false).alter(); });
  await knex("organizations").update({ paddle_sandbox: false });
};
exports.down = async () => {};
