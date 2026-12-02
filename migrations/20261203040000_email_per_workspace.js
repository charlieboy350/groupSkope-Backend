// An email is unique inside a workspace, not across GroupSkope: the same person can be on several teams.
// Login asks which workspace when one email + password matches more than one.
exports.up = async (knex) => {
  await knex.raw("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_unique");
  await knex.raw("DROP INDEX IF EXISTS users_email_unique");
  await knex.raw("CREATE UNIQUE INDEX IF NOT EXISTS users_org_email_unique ON users (organization_id, lower(email))");
  await knex.raw("CREATE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email))");
};
exports.down = async (knex) => {
  await knex.raw("DROP INDEX IF EXISTS users_email_lower_idx");
  await knex.raw("DROP INDEX IF EXISTS users_org_email_unique");
  await knex.raw("ALTER TABLE users ADD CONSTRAINT users_email_unique UNIQUE (email)"); // fails if an email is now on two teams
};
