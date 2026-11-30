import QRCode from "qrcode";
import { WhatsAppProvider } from "./types";
// Dev/demo provider: no real WhatsApp credentials needed. Simulates QR scan + group sync + sends.
// The QR is a real image (so the UI looks right) but encodes a demo string — WhatsApp will not accept it.
// Set WHATSAPP_PROVIDER=baileys in apps/api/.env for the real linked-device QR.
export class MockWhatsAppProvider implements WhatsAppProvider {
  name = "mock";
  async createSession(orgId: string, connectionId?: string) {
    const text = `MOCK-QR:groupskope:${orgId}:${connectionId || ""}:${Date.now()}`;
    try { return { qrPayload: await QRCode.toDataURL(text, { margin: 1, scale: 8 }) }; } catch { return { qrPayload: text }; }
  }
  async confirmScan(_orgId: string, connectionId?: string) { return { phoneNumber: "+92 300 " + String(connectionId || "0000000").replace(/\D/g, "").padEnd(7, "0").slice(0, 7) }; }
  async listGroups(_orgId?: string, _connectionId?: string) {
    return [
      { waGroupId: "1203630001@g.us", name: "Group A — VIP Clients", participantCount: 8 },
      { waGroupId: "1203630002@g.us", name: "Group B — Support Clients", participantCount: 6 },
      { waGroupId: "1203630003@g.us", name: "Group C — New Leads", participantCount: 10 },
      { waGroupId: "1203630004@g.us", name: "Family (unselected example)", participantCount: 14 },
    ];
  }
  async sendToGroup(_o: string, _c: string, g: string, _body?: string) { return { waMessageId: `mock-${g}-${Date.now()}` }; }
}
