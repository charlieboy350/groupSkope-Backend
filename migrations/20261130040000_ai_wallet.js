// Prepaid AI wallet: every Claude / transcription call is paid from the workspace balance.
// Money is stored in micro-dollars (1 USD = 1,000,000) so per-message costs (~$0.003) aren't rounded away.
exports.up = async (knex) => {
  await knex.schema.createTable("wallets", t => {
    t.string("organization_id").primary().references("id").inTable("organizations").onDelete("CASCADE");
    t.bigInteger("balance_micros").notNullable().defaultTo(0);
    t.timestamps(true, true);
  });
  await knex.schema.createTable("wallet_transactions", t => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("type").notNullable();                 // topup | usage | grant | adjustment
    t.bigInteger("amount_micros").notNullable();    // + credit, − debit
    t.bigInteger("balance_after_micros").notNullable();
    t.string("feature");                            // ai_reply | ai_test | transcription
    t.string("description");
    t.string("model");
    t.integer("input_tokens"); t.integer("output_tokens"); t.integer("cache_read_tokens"); t.integer("cache_write_tokens");
    t.decimal("audio_seconds", 10, 2);
    t.string("ref_type"); t.string("ref_id");       // e.g. paddle_txn/txn_…, message/<id>
    t.integer("paid_cents"); t.integer("fee_cents");
    t.string("user_id").references("id").inTable("users").onDelete("SET NULL");
    t.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    t.index(["organization_id", "created_at"]);
  });
  // A Paddle transaction can only ever credit a wallet once (webhook retries are safe).
  await knex.raw(`CREATE UNIQUE INDEX wallet_tx_topup_once ON wallet_transactions (ref_type, ref_id) WHERE type = 'topup'`);
};
exports.down = async (knex) => { await knex.schema.dropTableIfExists("wallet_transactions"); await knex.schema.dropTableIfExists("wallets"); };
