import { WEBHOOK_EVENTS } from "./webhooks";

/**
 * OpenAPI 3.1 description of the public API (/api/v1), served at GET /api/v1/openapi.json.
 * Keep in step with routes/v1.ts and the docs page in the web app (/developers/docs).
 */
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: any, description = "OK") => ({ description, content: { "application/json": { schema } } });
const body = (schema: any) => ({ required: true, content: { "application/json": { schema } } });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
const q = (name: string, description: string, schema: any = { type: "string" }) => ({ name, in: "query", required: false, description, schema });
const errors = {
  "400": json(ref("Error"), "Invalid request"), "401": json(ref("Error"), "Missing, invalid or revoked API key"),
  "402": json(ref("Error"), "Your plan doesn't include this, or the free trial limit was reached"), "403": json(ref("Error"), "Not allowed"),
  "404": json(ref("Error"), "Not found"), "429": json(ref("Error"), "Rate limited — see the Retry-After header"),
};
const op = (tag: string, summary: string, { status = "200", ...extra }: any = {}, ok: any = json({ type: "object" })) =>
  ({ tags: [tag], summary, ...extra, responses: { [status]: ok, ...errors } });

export function openApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: { title: "GroupSkope API", version: "1.0.0",
      description: "Send WhatsApp group messages, run campaigns and manage tickets and contacts from your own systems. "
        + "Authenticate with an API key from Settings → Developers: `Authorization: Bearer gsk_live_…`. Pro plan. "
        + "Rate limits per key: 120 requests/minute and 20 WhatsApp actions/minute (sending, campaigns, group changes). "
        + "Keys act as a workspace admin; keys created by the workspace owner can also manage groups (select, create, members, settings)." },
    servers: [{ url: serverUrl }],
    security: [{ apiKey: [] }],
    tags: ["Workspace", "Chats", "Messages", "Campaigns", "Tickets", "Contacts", "Groups", "Webhooks"].map(name => ({ name })),
    paths: {
      "/": { get: op("Workspace", "Check a key: its workspace, plan and rate limits") },
      "/numbers": { get: op("Workspace", "Linked WhatsApp numbers", {}, json({ type: "array", items: ref("Number") })) },
      "/chats": { get: op("Chats", "Selected groups and turned-on 1:1 chats", { parameters: [q("type", "group or direct", { enum: ["group", "direct"] })] },
        json({ type: "array", items: ref("Chat") })) },
      "/groups": {
        get: op("Groups", "All groups of the linked numbers", { parameters: [q("selected", "true = only groups groupSkope manages"), q("connectionId", "Only one number's groups"), q("include", "direct = also 1:1 chats")] },
          json({ type: "array", items: ref("Group") })),
        post: op("Groups", "Create a WhatsApp group (owner keys only)", { status: "201", requestBody: body({ type: "object", required: ["connectionId", "name", "phones"],
          properties: { connectionId: { type: "string" }, name: { type: "string" }, phones: { type: "array", items: { type: "string" } }, description: { type: "string" },
            onlyAdminsSend: { type: "boolean" }, onlyAdminsEdit: { type: "boolean" } } }) }, json({ type: "object" }, "Created")),
      },
      "/groups/{id}/select": { patch: op("Groups", "Choose whether groupSkope manages this group (owner keys only)", { parameters: [idParam], requestBody: body({ type: "object", properties: { selected: { type: "boolean" } } }) }) },
      "/groups/{id}/info": { get: op("Groups", "Live group details from WhatsApp (owner keys only)", { parameters: [idParam] }) },
      "/messages": {
        get: op("Messages", "Messages, newest first", { parameters: [q("groupId", "A chat id from /chats or /groups"), q("direction", "INBOUND or OUTBOUND", { enum: ["INBOUND", "OUTBOUND"] }),
          q("since", "ISO date-time"), q("before", "ISO date-time (use nextBefore to page back)"), q("limit", "1–100, default 50", { type: "integer" })] },
          json({ type: "object", properties: { data: { type: "array", items: ref("Message") }, nextBefore: { type: ["string", "null"] } } })),
        post: op("Messages", "Send a text message to a selected group or 1:1 chat", { status: "201", requestBody: body({ type: "object", required: ["groupId", "text"],
          properties: { groupId: { type: "string" }, text: { type: "string", maxLength: 4096 }, quotedMessageId: { type: "string" } } }) }, json(ref("Message"), "Sent")),
      },
      "/messages/media": { post: op("Messages", "Send a file: the raw file is the body, Content-Type is its type", { status: "201",
        parameters: [q("groupId", "The chat"), q("caption", "Up to 1024 characters"), q("name", "File name for documents"), q("quotedMessageId", "Reply to this message")],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } }, json(ref("Message"), "Sent")) },
      "/campaigns": {
        get: op("Campaigns", "Campaigns, newest first", { parameters: [q("status", "DRAFT, SCHEDULED, SENDING, SENT, FAILED, MISSED, PAUSED or CANCELLED"), q("limit", "1–100", { type: "integer" }), q("offset", "Skip", { type: "integer" })] },
          json({ type: "object", properties: { data: { type: "array", items: ref("Campaign") } } })),
        post: op("Campaigns", "Create a campaign: sends now, or at scheduledAt; can repeat", { status: "201", requestBody: body({ type: "object", required: ["title", "groupIds"],
          properties: { title: { type: "string" }, body: { type: "string", description: "{{group}} and {{business}} are filled in per group" }, groupIds: { type: "array", items: { type: "string" } },
            scheduledAt: { type: "string", format: "date-time" }, repeat: { enum: ["none", "daily", "weekly", "monthly"] }, repeatUntil: { type: "string", format: "date-time" },
            timeZone: { type: "string", description: "IANA time zone for repeats" }, throttlePerMinute: { type: "integer", default: 20 },
            media: { type: "object", description: "The answer of POST /campaigns/media" } } }) }, json(ref("Campaign"), "Created")),
      },
      "/campaigns/media": { post: op("Campaigns", "Upload a photo, video or document to attach to a campaign (raw file body)", { status: "201", parameters: [q("name", "File name")],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } }, json({ type: "object" }, "Uploaded")) },
      "/campaigns/{id}": { get: op("Campaigns", "One campaign with per-group results", { parameters: [idParam] }, json(ref("Campaign"))) },
      "/campaigns/{id}/send": { post: op("Campaigns", "Send now (also retries failed groups)", { status: "202", parameters: [idParam] }, json({ type: "object" }, "Queued")) },
      "/campaigns/{id}/cancel": { post: op("Campaigns", "Cancel a scheduled campaign or stop a repeating series", { parameters: [idParam] }) },
      "/campaigns/{id}/pause": { post: op("Campaigns", "Pause a repeating series", { parameters: [idParam] }) },
      "/campaigns/{id}/resume": { post: op("Campaigns", "Resume a paused series", { parameters: [idParam] }) },
      "/tickets": {
        get: op("Tickets", "Tickets", { parameters: [q("status", "OPEN, IN_PROGRESS, RESOLVED, CLOSED, open or done"), q("priority", "LOW, MEDIUM, HIGH, URGENT"), q("assigneeId", "A user id or none"),
          q("groupId", "A chat"), q("q", "Search"), q("sort", "newest, oldest, due, priority or updated"), q("limit", "", { type: "integer" }), q("offset", "", { type: "integer" })] }),
        post: op("Tickets", "Create a ticket", { status: "201", requestBody: body({ type: "object", required: ["title"], properties: { title: { type: "string" }, description: { type: "string" },
          priority: { enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] }, messageId: { type: "string" }, assigneeId: { type: "string" }, slaHours: { type: "number" } } }) }, json(ref("Ticket"), "Created")),
      },
      "/tickets/{id}": {
        get: op("Tickets", "One ticket with its messages and history", { parameters: [idParam] }),
        patch: op("Tickets", "Update a ticket", { parameters: [idParam], requestBody: body({ type: "object", properties: { status: { enum: ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"] },
          priority: { enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] }, title: { type: "string" }, description: { type: "string" }, assigneeId: { type: ["string", "null"] },
          slaDueAt: { type: ["string", "null"], format: "date-time" }, notifyCustomer: { type: "boolean" } } }) }),
        delete: op("Tickets", "Delete a ticket", { status: "204", parameters: [idParam] }, { description: "Deleted" }),
      },
      "/tickets/{id}/comments": { post: op("Tickets", "Add an internal comment", { status: "201", parameters: [idParam], requestBody: body({ type: "object", required: ["body"], properties: { body: { type: "string" } } }) }) },
      "/contacts": { get: op("Contacts", "Contacts", { parameters: [q("q", "Name or phone"), q("groupId", "Members of a group"), q("tag", "Tag"), q("sort", "recent or name"),
        q("limit", "1–200", { type: "integer" }), q("offset", "", { type: "integer" })] },
        json({ type: "object", properties: { data: { type: "array", items: ref("Contact") }, total: { type: "integer" }, tags: { type: "array", items: { type: "string" } } } })) },
      "/contacts/{id}": {
        get: op("Contacts", "One contact with groups, recent messages and tickets", { parameters: [idParam] }),
        patch: op("Contacts", "Update name, notes or tags", { parameters: [idParam], requestBody: body({ type: "object", properties: { name: { type: "string" }, notes: { type: "string" }, tags: { type: "array", items: { type: "string" } } } }) }),
      },
      "/webhooks": {
        get: op("Webhooks", "Webhooks of the workspace", {}, json({ type: "object", properties: { data: { type: "array", items: ref("Webhook") } } })),
        post: op("Webhooks", "Subscribe a URL to events (REST hooks). Answer includes the signing secret.", { status: "201", requestBody: body({ type: "object", required: ["url", "events"],
          properties: { url: { type: "string", format: "uri" }, events: { type: "array", items: { enum: Object.keys(WEBHOOK_EVENTS) } } } }) },
          json({ type: "object", properties: { webhook: ref("Webhook"), secret: { type: "string" } } }, "Created")),
      },
      "/webhooks/{id}": {
        patch: op("Webhooks", "Change url, events or enabled", { parameters: [idParam] }),
        delete: op("Webhooks", "Unsubscribe", { status: "204", parameters: [idParam] }, { description: "Deleted" }),
      },
      "/webhooks/{id}/deliveries": { get: op("Webhooks", "Last 50 deliveries", { parameters: [idParam] }) },
    },
    webhooks: Object.fromEntries(Object.entries(WEBHOOK_EVENTS).map(([event, description]) => [event, { post: { summary: description,
      parameters: [{ name: "X-GroupSkope-Signature", in: "header", schema: { type: "string" }, description: "t=<unix seconds>,v1=<hex HMAC-SHA256 of \"<t>.<raw body>\" with the webhook's secret>" }],
      requestBody: body({ type: "object", properties: { id: { type: "string" }, event: { const: event }, createdAt: { type: "string", format: "date-time" }, workspaceId: { type: "string" }, data: { type: "object" } } }),
      responses: { "200": { description: "Any 2xx within 10 seconds; otherwise retried with backoff" } } } }])),
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "gsk_live_… from Settings → Developers" } },
      schemas: {
        Error: { type: "object", properties: { error: { type: "string" }, code: { type: "string" } } },
        Number: { type: "object", properties: { id: { type: "string" }, label: { type: ["string", "null"] }, phoneNumber: { type: ["string", "null"] }, connected: { type: "boolean" } } },
        Chat: { type: "object", properties: { id: { type: "string" }, type: { enum: ["group", "direct"] }, name: { type: "string" }, waId: { type: "string" }, numberId: { type: "string" },
          contactId: { type: ["string", "null"] }, participantCount: { type: "integer" }, lastMessageAt: { type: ["string", "null"], format: "date-time" } } },
        Group: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, selected: { type: "boolean" }, participantCount: { type: "integer" }, connectionId: { type: "string" }, myRole: { type: ["string", "null"] } } },
        Message: { type: "object", properties: { id: { type: "string" }, groupId: { type: "string" }, groupName: { type: ["string", "null"] }, chatType: { enum: ["group", "direct"] },
          direction: { enum: ["INBOUND", "OUTBOUND"] }, body: { type: ["string", "null"] }, senderName: { type: ["string", "null"] }, senderWaId: { type: ["string", "null"] },
          media: { type: ["object", "null"] }, quotedMessageId: { type: ["string", "null"] }, labels: { type: "array", items: { type: "string" } }, createdAt: { type: "string", format: "date-time" } } },
        Campaign: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, status: { type: "string" }, scheduledAt: { type: ["string", "null"] },
          repeat: { type: "string" }, seriesId: { type: ["string", "null"] }, media: { type: ["object", "null"] }, deliveries: { type: "array", items: { type: "object" } } } },
        Ticket: { type: "object", properties: { id: { type: "string" }, number: { type: ["integer", "null"] }, title: { type: "string" }, description: { type: ["string", "null"] },
          status: { type: "string" }, priority: { type: "string" }, assigneeId: { type: ["string", "null"] }, messageId: { type: ["string", "null"] }, slaDueAt: { type: ["string", "null"] } } },
        Contact: { type: "object", properties: { id: { type: "string" }, name: { type: ["string", "null"] }, phone: { type: ["string", "null"] }, waId: { type: "string" },
          notes: { type: ["string", "null"] }, tags: { type: "array", items: { type: "string" } }, lastMessageAt: { type: ["string", "null"] }, createdAt: { type: ["string", "null"] } } },
        Webhook: { type: "object", properties: { id: { type: "string" }, url: { type: "string" }, events: { type: "array", items: { type: "string" } }, enabled: { type: "boolean" } } },
      },
    },
  };
}
