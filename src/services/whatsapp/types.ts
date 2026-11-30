export interface DiscoveredGroup { waGroupId: string; name: string; participantCount: number }
export interface WhatsAppProvider {
  name: string;
  /** Start a linked-device session; returns a QR payload the phone scans (WhatsApp > Linked devices). */
  createSession(orgId: string): Promise<{ qrPayload: string }>;
  confirmScan(orgId: string): Promise<{ phoneNumber: string }>;
  listGroups(orgId: string): Promise<DiscoveredGroup[]>;
  sendToGroup(orgId: string, waGroupId: string, body: string): Promise<{ waMessageId: string }>;
}
