/** Company logo (small PNG/JPEG/WebP data URL), shown in the sidebar organisation switcher. */
exports.up = async knex => {
  if (!(await knex.schema.hasColumn("organizations", "logo_url"))) await knex.schema.alterTable("organizations", t => { t.text("logo_url"); });
};
exports.down = async knex => {
  if (await knex.schema.hasColumn("organizations", "logo_url")) await knex.schema.alterTable("organizations", t => { t.dropColumn("logo_url"); });
};
