/** Issues and feedback sent from the app ("Report an issue"), read and handled in the superadmin portal. */
exports.up = async knex => {
  if (await knex.schema.hasTable("feedback")) return;
  await knex.schema.createTable("feedback", t => {
    t.string("id").primary();
    t.string("organization_id").references("organizations.id").onDelete("CASCADE");
    t.string("user_id").references("users.id").onDelete("SET NULL");
    t.string("kind", 16).notNullable().defaultTo("issue"); // issue | payment | feedback
    t.string("area", 40);                                   // which part of the app
    t.string("page", 300);                                  // the screen it was sent from
    t.text("message").notNullable();
    t.boolean("wants_call").notNullable().defaultTo(false);
    t.string("contact_phone", 40);
    t.string("user_agent", 300);
    t.string("status", 16).notNullable().defaultTo("new");  // new | in_progress | resolved
    t.text("admin_note");
    t.timestamp("resolved_at", { useTz: true });
    t.timestamps(true, true);
    t.index(["status", "created_at"]);
    t.index(["organization_id", "created_at"]);
  });
};
exports.down = async knex => { await knex.schema.dropTableIfExists("feedback"); };
