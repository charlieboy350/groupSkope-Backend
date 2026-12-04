import QRCode from "qrcode";
import { WhatsAppProvider, GroupInfo, GroupSetting, ParticipantAction, ParticipantResult } from "./types";
import { phoneDigits, toWaJid } from "./groupUtils";
// Dev/demo provider: no real WhatsApp credentials needed. Simulates QR scan + group sync + sends + group admin.
// The QR is a real image (so the UI looks right) but encodes a demo string — WhatsApp will not accept it.
// Set WHATSAPP_PROVIDER=baileys in apps/api/.env for the real linked-device QR.
const ME = "923000000000";
type MockGroup = Omit<GroupInfo, "members" | "meIsAdmin"> & { members: Map<string, "superadmin" | "admin" | "member">; invite: string };
/** Demo groups, module-level (a new provider instance is made per request). */
const groups = new Map<string, MockGroup>();
const code = () => Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
const seed = (waGroupId: string, name: string, n: number, mine: "creator" | "admin" | "member" = "creator") => {
  if (groups.has(waGroupId)) return;
  const members = new Map<string, "superadmin" | "admin" | "member">([[ME, mine === "creator" ? "superadmin" : mine]]);
  for (let i = 1; i < n; i++) members.set(`92301${String(1000000 + i * 7919).slice(-7)}`, "member");
  groups.set(waGroupId, { waGroupId, name, description: null, owner: mine === "creator" ? `${ME}@s.whatsapp.net` : "923019999999@s.whatsapp.net", createdAt: new Date().toISOString(),
    announce: false, restrict: false, memberAddMode: false, joinApproval: false, ephemeralSeconds: 0, members, invite: code() });
};
[["1203630001@g.us", "Group A — VIP Clients", 8], ["1203630002@g.us", "Group B — Support Clients", 6],
 ["1203630003@g.us", "Group C — New Leads", 10, "admin"], ["1203630004@g.us", "Family (unselected example)", 14, "member"]].forEach(([id, n, c, r]) => seed(id as string, n as string, c as number, (r || "creator") as any));
const get = (g: string) => { const x = groups.get(g); if (!x) throw new Error("group_not_found: this group no longer exists on WhatsApp."); return x; };
const view = (g: MockGroup): GroupInfo => ({ ...g, meIsAdmin: g.members.get(ME) !== "member",
  members: [...g.members].map(([d, role]) => ({ id: `${d}@s.whatsapp.net`, phone: "+" + d, name: d === ME ? "You" : null, role, isMe: d === ME })) });

export class MockWhatsAppProvider implements WhatsAppProvider {
  name = "mock";
  async createSession(orgId: string, connectionId?: string) {
    const text = `MOCK-QR:groupskope:${orgId}:${connectionId || ""}:${Date.now()}`;
    try { return { qrPayload: await QRCode.toDataURL(text, { margin: 1, scale: 8 }) }; } catch { return { qrPayload: text }; }
  }
  async confirmScan(_orgId: string, connectionId?: string) { return { phoneNumber: "+92 300 " + String(connectionId || "0000000").replace(/\D/g, "").padEnd(7, "0").slice(0, 7) }; }
  async listGroups(_orgId?: string, _connectionId?: string) {
    return [...groups.values()].filter(g => g.members.has(ME)).map(g => ({ waGroupId: g.waGroupId, name: g.name, participantCount: g.members.size,
      myRole: g.owner === `${ME}@s.whatsapp.net` ? "creator" as const : g.members.get(ME) === "member" ? "member" as const : "admin" as const }));
  }
  async checkNumber(_o: string, _c: string, phone: string) { const d = String(phone).replace(/\D/g, ""); return d.length >= 8 ? `${d}@s.whatsapp.net` : null; }
  async sendToGroup(_o: string, _c: string, g: string, _body?: string, _extra?: unknown) { return { waMessageId: `mock-${g}-${Date.now()}` }; }

  async getGroupInfo(_o: string, _c: string, g: string) { return view(get(g)); }
  async createGroup(_o: string, _c: string, name: string, phones: string[]) {
    const id = `1203639${Date.now().toString().slice(-8)}@g.us`;
    groups.set(id, { waGroupId: id, name, description: null, owner: `${ME}@s.whatsapp.net`, createdAt: new Date().toISOString(),
      announce: false, restrict: false, memberAddMode: false, joinApproval: false, ephemeralSeconds: 0, members: new Map([[ME, "superadmin"]]), invite: code() });
    const results = await this.updateParticipants(_o, _c, id, phones, "add");
    return { info: view(get(id)), results };
  }
  async updateParticipants(_o: string, _c: string, g: string, phones: string[], action: ParticipantAction): Promise<ParticipantResult[]> {
    const grp = get(g);
    if (grp.members.get(ME) === "member") throw new Error("not_admin: this WhatsApp number isn't an admin of the group, so it can't change members.");
    return phones.map(p => { const d = phoneDigits(toWaJid(p)); const phone = "+" + d; const has = grp.members.has(d);
      if (action === "add") { if (has) return { phone, ok: false, status: "409", reason: "Already in the group" }; grp.members.set(d, "member"); }
      else if (!has) return { phone, ok: false, status: "404", reason: "Not a member of this group" };
      else if (grp.members.get(d) === "superadmin") return { phone, ok: false, status: "406", reason: "Can't change the group creator" };
      else if (action === "remove") grp.members.delete(d);
      else grp.members.set(d, action === "promote" ? "admin" : "member");
      return { phone, ok: true, status: "200" }; });
  }
  async updateGroupName(_o: string, _c: string, g: string, name: string) { get(g).name = name; }
  async updateGroupDescription(_o: string, _c: string, g: string, d: string) { get(g).description = d || null; }
  async updateGroupSetting(_o: string, _c: string, g: string, s: GroupSetting) {
    const x = get(g);
    if (s === "announcement" || s === "not_announcement") x.announce = s === "announcement";
    else if (s === "locked" || s === "unlocked") x.restrict = s === "locked";
    else if (s === "admin_add" || s === "all_member_add") x.memberAddMode = s === "all_member_add";
    else x.joinApproval = s === "approval_on";
  }
  async setDisappearing(_o: string, _c: string, g: string, seconds: number) { get(g).ephemeralSeconds = seconds; }
  async getInviteLink(_o: string, _c: string, g: string) { return `https://chat.whatsapp.com/${get(g).invite}`; }
  async revokeInviteLink(_o: string, _c: string, g: string) { const x = get(g); x.invite = code(); return `https://chat.whatsapp.com/${x.invite}`; }
  async leaveGroup(_o: string, _c: string, g: string) { get(g).members.delete(ME); }
}
