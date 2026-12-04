/** The linked number's place in each group: creator, admin or member (filled on the next group sync). */
exports.up = async knex => {
  if (!(await knex.schema.hasColumn("wa_groups", "my_role"))) await knex.schema.alterTable("wa_groups", t => { t.string("my_role", 16); });
};
exports.down = async knex => {
  if (await knex.schema.hasColumn("wa_groups", "my_role")) await knex.schema.alterTable("wa_groups", t => { t.dropColumn("my_role"); });
};
