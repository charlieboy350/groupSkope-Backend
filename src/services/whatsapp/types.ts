export interface DiscoveredGroup { waGroupId: string; name: string; participantCount: number }
/** One WhatsApp number = one connection row = one linked-device session. A workspace can have several. */
export interface WhatsAppProvider {
  name: string;
  /** Start a linked-device session for a number; returns a QR payload the phone scans (WhatsApp > Linked devices). */
  createSession(orgId: string, connectionId: string): Promise<{ qrPayload: string }>;
  confirmScan(orgId: string, connectionId: string): Promise<{ phoneNumber: string }>;
  listGroups(orgId: string, connectionId: string): Promise<DiscoveredGroup[]>;
  sendToGroup(orgId: string, connectionId: string, waGroupId: string, body: string): Promise<{ waMessageId: string }>;
}
