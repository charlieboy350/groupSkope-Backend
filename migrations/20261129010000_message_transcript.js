// Speech-to-text for voice notes / audio messages.
exports.up = async (knex) => {
  await knex.schema.alterTable("messages", t => {
    t.text("transcript");
    t.string("transcript_status");   // pending | done | failed
    t.text("transcript_error");
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("messages", t => { for (const c of ["transcript", "transcript_status", "transcript_error"]) t.dropColumn(c); });
};
