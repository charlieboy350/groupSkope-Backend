// One-time password-reset links (only a SHA-256 of the token is stored).
exports.up = async (knex) => {
  await knex.schema.createTable("password_resets", (t) => {
    t.string("id").primary();
    t.string("user_id").notNullable().references("id").inTable("users").onDelete("CASCADE");
    t.string("token_hash", 64).notNullable().unique();
    t.timestamp("expires_at").notNullable();
    t.timestamp("used_at");
    t.timestamp("created_at").defaultTo(knex.fn.now());
    t.index(["user_id", "created_at"]);
  });
};
exports.down = async (knex) => { await knex.schema.dropTableIfExists("password_resets"); };
