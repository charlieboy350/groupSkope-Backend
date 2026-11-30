const bcrypt = require("bcryptjs"); const { randomUUID } = require("crypto");
exports.seed = async (knex) => {
  // DANGER: this seed DELETES ALL DATA in every table. It may only ever run against a local database.
  const mode = process.env.NODE_ENV || "development";
  const host = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : (process.env.DB_HOST || "localhost");
  if (mode !== "development" || !["localhost", "127.0.0.1", "::1"].includes(host) || process.env.DB_SSL_SERVERNAME) {
    throw new Error(`Refusing to run the demo seed: it wipes all data. Only allowed with NODE_ENV=development on a local database (got NODE_ENV=${mode}, host=${host}${process.env.DB_SSL_SERVERNAME ? ", tunnel to RDS" : ""}).`);
  }
  for (const t of ["campaign_deliveries","campaigns","tickets","messages","automation_rules","integration_configs","wa_groups","whatsapp_connections","contacts","ai_configs","subscriptions","users","organizations"])
    await knex(t).del();
  const org = randomUUID(), owner = randomUUID(), agent = randomUUID(), conn = randomUUID();
  const hash = await bcrypt.hash("demo1234", 10);
  await knex("organizations").insert({ id: org, name: "Demo Martial Arts Academy" });
  await knex("subscriptions").insert({ id: randomUUID(), organization_id: org, plan_id: "pro_40", status: "active" });
  await knex("ai_configs").insert({ id: randomUUID(), organization_id: org, enabled: true,
    knowledge_base: "Classes run Mon-Sat 9am-9pm.\nMonthly membership is $99.\nTo book a free trial, reply TRIAL." });
  await knex("users").insert([
    { id: owner, organization_id: org, email: "owner@demo.test", password_hash: hash, name: "Demo Owner", role: "OWNER" },
    { id: agent, organization_id: org, email: "agent@demo.test", password_hash: hash, name: "Demo Agent", role: "AGENT" }]);
  await knex("whatsapp_connections").insert({ id: conn, organization_id: org, provider: "mock", status: "CONNECTED", phone_number: "+92 300 0000000" });
  const names = ["Group A — VIP Clients", "Group B — Support Clients", "Group C — New Leads"]; const groups = [];
  for (let i = 0; i < 3; i++) { const id = randomUUID(); groups.push(id);
    await knex("wa_groups").insert({ id, organization_id: org, connection_id: conn, wa_group_id: `120363000${i+1}@g.us`, name: names[i], participant_count: 5 + i * 2, selected: true }); }
  const m1 = randomUUID();
  await knex("messages").insert([
    { id: m1, organization_id: org, group_id: groups[1], body: "Hi, the feature is not working for me", sender_name: "Client Sara" },
    { id: randomUUID(), organization_id: org, group_id: groups[0], body: "Loved today's session!", sender_name: "Client Ali" }]);
  await knex("tickets").insert({ id: randomUUID(), organization_id: org, message_id: m1, title: "Feature not working — Sara",
    priority: "HIGH", assignee_id: agent, created_by_id: owner, sla_due_at: new Date(Date.now() + 24 * 3600_000) });
  const camp = randomUUID();
  await knex("campaigns").insert({ id: camp, organization_id: org, created_by_id: owner, title: "Weekend Offer",
    body: "Hi {{group}}! 20% off this weekend.", status: "SENT" });
  await knex("campaign_deliveries").insert(groups.map(g => ({ id: randomUUID(), campaign_id: camp, group_id: g, status: "SENT", sent_at: new Date() })));
  await knex("automation_rules").insert({ id: randomUUID(), organization_id: org, name: "Bug reports -> ticket", trigger_value: "not working", action_type: "CREATE_TICKET" });
  console.log("Seeded GroupSkope demo org. Login: owner@demo.test / demo1234");
};
