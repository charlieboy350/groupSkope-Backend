// Repeating campaigns (daily / weekly / monthly), like Periskope's repeating bulk messages.
// Every run is its own campaign row (own delivery status); runs of one series share series_id
// (= the id of the first run). repeat_tz keeps the send time on the same wall-clock time across DST.
exports.up = async (knex) => {
  await knex.schema.alterTable("campaigns", t => {
    t.string("repeat").notNullable().defaultTo("none"); // none | daily | weekly | monthly
    t.timestamp("repeat_until");                          // optional end: no run after this moment
    t.string("repeat_tz");                                // IANA time zone of the person who scheduled it
    t.string("series_id").index();
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("campaigns", t => { t.dropColumn("repeat"); t.dropColumn("repeat_until"); t.dropColumn("repeat_tz"); t.dropColumn("series_id"); });
};
