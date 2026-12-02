// Inbox tools (private notes, flags, quick replies), contacts directory, and the data reports need.
exports.up = async (knex) => {
  await knex.schema.createTable("chat_notes", (t) => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("group_id").notNullable().references("id").inTable("wa_groups").onDelete("CASCADE");
    t.string("message_id").references("id").inTable("messages").onDelete("SET NULL"); // optional: the message the note is about
    t.string("author_id").references("id").inTable("users").onDelete("SET NULL");
    t.text("body").notNullable();
    t.timestamps(true, true);
    t.index(["organization_id", "group_id", "created_at"]);
  });
  await knex.schema.createTable("reply_templates", (t) => {
    t.string("id").primary();
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("title", 80).notNullable();
    t.string("shortcut", 32);                 // typed after "/" in the composer, e.g. "hours"
    t.text("body").notNullable();
    t.string("created_by_id").references("id").inTable("users").onDelete("SET NULL");
    t.timestamps(true, true);
    t.unique(["organization_id", "shortcut"]);
  });
  await knex.schema.alterTable("messages", (t) => {
    t.string("sent_by_id").references("id").inTable("users").onDelete("SET NULL"); // teammate who replied from groupSkope
    t.timestamp("flagged_at");
    t.string("flagged_by_id").references("id").inTable("users").onDelete("SET NULL");
    t.index(["organization_id", "group_id", "created_at"]);
    t.index(["organization_id", "created_at"]);
  });
  await knex.schema.alterTable("contacts", (t) => {
    t.text("notes"); t.specificType("tags", "text[]").notNullable().defaultTo("{}");
    t.timestamp("last_message_at");
  });
  await knex.schema.createTable("contact_groups", (t) => {
    t.string("contact_id").notNullable().references("id").inTable("contacts").onDelete("CASCADE");
    t.string("group_id").notNullable().references("id").inTable("wa_groups").onDelete("CASCADE");
    t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("role", 16).notNullable().defaultTo("member"); // member | admin | superadmin
    t.timestamps(true, true);
    t.primary(["contact_id", "group_id"]);
    t.index(["organization_id", "group_id"]);
  });
  await knex.schema.alterTable("tickets", (t) => { t.timestamp("resolved_at"); });
  // Existing resolved / closed tickets: best guess of when they were resolved.
  await knex("tickets").whereIn("status", ["RESOLVED", "CLOSED"]).whereNull("resolved_at").update({ resolved_at: knex.ref("updated_at") });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("tickets", (t) => { t.dropColumn("resolved_at"); });
  await knex.schema.dropTableIfExists("contact_groups");
  await knex.schema.alterTable("contacts", (t) => { t.dropColumn("notes"); t.dropColumn("tags"); t.dropColumn("last_message_at"); });
  await knex.schema.alterTable("messages", (t) => {
    t.dropIndex(["organization_id", "group_id", "created_at"]); t.dropIndex(["organization_id", "created_at"]);
    t.dropColumn("sent_by_id"); t.dropColumn("flagged_at"); t.dropColumn("flagged_by_id");
  });
  await knex.schema.dropTableIfExists("reply_templates");
  await knex.schema.dropTableIfExists("chat_notes");
};
