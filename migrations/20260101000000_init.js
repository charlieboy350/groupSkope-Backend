/** Initial schema — Knex schema builder. All tenant tables carry organization_id. */
exports.up = async (knex) => {
  await knex.schema.createTable("organizations", t => { t.string("id").primary(); t.string("name").notNullable(); t.timestamps(true, true); });
  await knex.schema.createTable("users", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("email").notNullable().unique(); t.string("password_hash").notNullable(); t.string("name").notNullable(); t.string("role").notNullable().defaultTo("OWNER"); t.timestamps(true, true); });
  await knex.schema.createTable("subscriptions", t => { t.string("id").primary(); t.string("organization_id").notNullable().unique().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("plan_id").notNullable().defaultTo("core_29"); t.string("status").notNullable().defaultTo("trialing");
    t.string("stripe_customer_id"); t.string("stripe_subscription_id"); t.timestamp("current_period_end"); t.timestamps(true, true); });
  await knex.schema.createTable("ai_configs", t => { t.string("id").primary(); t.string("organization_id").notNullable().unique().references("id").inTable("organizations").onDelete("CASCADE");
    t.boolean("enabled").notNullable().defaultTo(false); t.string("provider").notNullable().defaultTo("mock"); t.string("model"); t.text("knowledge_base").notNullable().defaultTo(""); t.timestamps(true, true); });
  await knex.schema.createTable("whatsapp_connections", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("phone_number"); t.string("provider").notNullable().defaultTo("mock"); t.string("status").notNullable().defaultTo("PENDING_QR");
    t.text("qr_payload"); t.timestamp("last_synced_at"); t.timestamps(true, true); });
  await knex.schema.createTable("wa_groups", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("connection_id").notNullable().references("id").inTable("whatsapp_connections").onDelete("CASCADE");
    t.string("wa_group_id").notNullable(); t.string("name").notNullable(); t.integer("participant_count").notNullable().defaultTo(0);
    t.boolean("selected").notNullable().defaultTo(false); t.unique(["connection_id", "wa_group_id"]); t.timestamps(true, true); });
  await knex.schema.createTable("contacts", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("wa_id").notNullable(); t.string("name"); t.string("phone"); t.boolean("opted_out").notNullable().defaultTo(false);
    t.unique(["organization_id", "wa_id"]); t.timestamps(true, true); });
  await knex.schema.createTable("messages", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("group_id").references("id").inTable("wa_groups").onDelete("SET NULL"); t.string("contact_id").references("id").inTable("contacts").onDelete("SET NULL");
    t.string("direction").notNullable().defaultTo("INBOUND"); t.text("body").notNullable(); t.string("sender_name"); t.string("sender_wa_id");
    t.string("wa_message_id"); t.boolean("is_group").notNullable().defaultTo(true); t.specificType("labels", "text[]").notNullable().defaultTo("{}");
    t.string("assigned_to_id").references("id").inTable("users").onDelete("SET NULL"); t.timestamps(true, true); });
  await knex.schema.createTable("campaigns", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("created_by_id").references("id").inTable("users").onDelete("SET NULL"); t.string("title").notNullable(); t.text("body").notNullable();
    t.string("status").notNullable().defaultTo("DRAFT"); t.timestamp("scheduled_at"); t.integer("throttle_per_minute").notNullable().defaultTo(20); t.timestamps(true, true); });
  await knex.schema.createTable("campaign_deliveries", t => { t.string("id").primary(); t.string("campaign_id").notNullable().references("id").inTable("campaigns").onDelete("CASCADE");
    t.string("group_id").notNullable().references("id").inTable("wa_groups").onDelete("CASCADE"); t.string("status").notNullable().defaultTo("QUEUED");
    t.text("error"); t.timestamp("sent_at"); t.unique(["campaign_id", "group_id"]); t.timestamps(true, true); });
  await knex.schema.createTable("tickets", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("message_id").references("id").inTable("messages").onDelete("SET NULL"); t.string("title").notNullable(); t.text("description");
    t.string("status").notNullable().defaultTo("OPEN"); t.string("priority").notNullable().defaultTo("MEDIUM"); t.timestamp("sla_due_at");
    t.string("assignee_id").references("id").inTable("users").onDelete("SET NULL"); t.string("created_by_id").references("id").inTable("users").onDelete("SET NULL");
    t.string("external_provider"); t.string("external_id"); t.timestamps(true, true); });
  await knex.schema.createTable("automation_rules", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("name").notNullable(); t.string("trigger_type").notNullable().defaultTo("KEYWORD"); t.string("trigger_value").notNullable();
    t.string("action_type").notNullable(); t.jsonb("action_config").notNullable().defaultTo("{}"); t.boolean("enabled").notNullable().defaultTo(true); t.timestamps(true, true); });
  await knex.schema.createTable("integration_configs", t => { t.string("id").primary(); t.string("organization_id").notNullable().references("id").inTable("organizations").onDelete("CASCADE");
    t.string("provider").notNullable(); t.boolean("enabled").notNullable().defaultTo(false); t.jsonb("config").notNullable().defaultTo("{}");
    t.unique(["organization_id", "provider"]); t.timestamps(true, true); });
};
exports.down = async (knex) => {
  for (const t of ["integration_configs","automation_rules","tickets","campaign_deliveries","campaigns","messages","contacts","wa_groups","whatsapp_connections","ai_configs","subscriptions","users","organizations"])
    await knex.schema.dropTableIfExists(t);
};
