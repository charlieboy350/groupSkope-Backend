// One free trial per WhatsApp number, email verification, and the superadmin override.
const crypto = require("crypto");
// Must match src/services/trialGuard.ts phoneHash(): a fixed salt (not a secret) so every server computes the same hash.
const phoneHash = (digits) => crypto.createHash("sha256").update("groupskope-trial-v1:" + digits).digest("hex");

exports.up = async (knex) => {
  // Every WhatsApp number a workspace has linked. Kept when the workspace is deleted (no foreign key), so a number's
  // trial history survives a new sign-up. Only a hash of the number and its last 4 digits are stored.
  await knex.schema.createTable("trial_numbers", (t) => {
    t.string("id").primary();
    t.string("phone_hash", 64).notNullable();
    t.string("last4", 4);
    t.string("organization_id").notNullable();
    t.timestamp("first_linked_at").notNullable().defaultTo(knex.fn.now());
    t.boolean("org_paid").notNullable().defaultTo(false); // snapshot, updated on payment; used if the workspace is gone
    t.unique(["phone_hash", "organization_id"]);
    t.index(["phone_hash"]);
  });
  await knex.schema.alterTable("organizations", (t) => {
    t.boolean("trial_exempt").notNullable().defaultTo(false); // superadmin: allow a trial even if the number was used before
    t.timestamp("trial_blocked_at");
    t.text("trial_blocked_reason");
  });
  await knex.schema.alterTable("users", (t) => {
    t.timestamp("email_verified_at");
    t.string("email_verify_token_hash", 64);
    t.timestamp("email_verify_sent_at");
  });
  // Nobody already signed up is locked out: existing accounts count as verified.
  await knex("users").update({ email_verified_at: knex.fn.now() });

  // Numbers linked before this change also count as having used a trial.
  const rows = await knex("whatsapp_connections as c").leftJoin("subscriptions as s", "s.organization_id", "c.organization_id")
    .whereNotNull("c.phone_number").select("c.organization_id", "c.phone_number", "c.created_at", "s.paddle_subscription_id", "s.status");
  for (const r of rows) {
    const digits = String(r.phone_number).replace(/\D/g, ""); if (digits.length < 8) continue;
    const paid = !!r.paddle_subscription_id || !["trialing", "awaiting_payment"].includes(String(r.status || "trialing"));
    await knex("trial_numbers").insert({ id: crypto.randomUUID(), phone_hash: phoneHash(digits), last4: digits.slice(-4), organization_id: r.organization_id,
      first_linked_at: r.created_at || knex.fn.now(), org_paid: paid }).onConflict(["phone_hash", "organization_id"]).ignore();
  }
};
exports.down = async (knex) => {
  await knex.schema.alterTable("users", (t) => { t.dropColumn("email_verify_sent_at"); t.dropColumn("email_verify_token_hash"); t.dropColumn("email_verified_at"); });
  await knex.schema.alterTable("organizations", (t) => { t.dropColumn("trial_blocked_reason"); t.dropColumn("trial_blocked_at"); t.dropColumn("trial_exempt"); });
  await knex.schema.dropTableIfExists("trial_numbers");
};
