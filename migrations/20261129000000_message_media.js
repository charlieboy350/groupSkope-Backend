// WhatsApp media on messages: type + mime + the serialized media payload needed to download it later
// (media is fetched from WhatsApp on first view and cached on disk at media_path).
exports.up = async (knex) => {
  await knex.schema.alterTable("messages", t => {
    t.string("media_type");          // image | sticker | audio | voice | video | document
    t.string("media_mime");
    t.string("media_name");          // document file name
    t.integer("media_seconds");      // audio / video duration
    t.text("media_meta");            // WAMessage JSON (BufferJSON) — needed to download/decrypt the media
    t.string("media_path");          // local cache file once downloaded
  });
};
exports.down = async (knex) => {
  await knex.schema.alterTable("messages", t => {
    for (const c of ["media_type", "media_mime", "media_name", "media_seconds", "media_meta", "media_path"]) t.dropColumn(c);
  });
};
