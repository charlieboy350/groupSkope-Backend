// Calls log: WhatsApp calls to a linked number. GroupSkope can't answer them (WhatsApp doesn't allow calls on
// linked devices through unofficial clients); it records them so the team sees who called and calls back.
exports.up = async (knex) => {
  await knex.schema.createTable("wa_calls", t => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("connection_id").notNullable().references("id").inTable("whatsapp_connections").onDelete("CASCADE");
    t.string("call_id", 128).notNullable();           // WhatsApp's call id
    t.string("from_jid", 128).notNullable();          // caller: …@s.whatsapp.net or a private …@lid id
    t.string("phone", 32);                            // +923001234567 when WhatsApp shares it
    t.string("caller_name");
    t.string("contact_id").references("id").inTable("contacts").onDelete("SET NULL");
    t.string("chat_id").references("id").inTable("wa_groups").onDelete("SET NULL"); // their 1:1 chat, or the group of a group call
    t.boolean("is_group").notNullable().defaultTo(false);
    t.boolean("is_video").notNullable().defaultTo(false);
    t.string("status", 16).notNullable().defaultTo("ringing"); // ringing | missed | answered (on the phone) | declined
    t.timestamp("started_at").notNullable().defaultTo(knex.fn.now());
    t.timestamp("ended_at");
    t.timestamps(true, true);
    t.unique(["connection_id", "call_id"]);
    t.index(["organization_id", "started_at"]);
  });
};
exports.down = async (knex) => { await knex.schema.dropTableIfExists("wa_calls"); };
