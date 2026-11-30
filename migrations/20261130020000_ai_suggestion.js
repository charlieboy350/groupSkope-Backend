// AI robot "suggest only" mode: the drafted reply is stored on the inbound message for a human to send.
exports.up = async (knex) => { await knex.schema.alterTable("messages", t => { t.text("ai_suggestion"); }); };
exports.down = async (knex) => { await knex.schema.alterTable("messages", t => { t.dropColumn("ai_suggestion"); }); };
