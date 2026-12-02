// A campaign can carry one photo, video or document (the message becomes its caption).
exports.up = async (knex) => {
  await knex.schema.alterTable("campaigns", t => {
    t.string("media_path"); t.string("media_type"); t.string("media_mime"); t.string("media_name");
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("campaigns", t => { t.dropColumn("media_path"); t.dropColumn("media_type"); t.dropColumn("media_mime"); t.dropColumn("media_name"); });
};
