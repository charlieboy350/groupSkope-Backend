/** The message a reply quotes (WhatsApp shows it above the reply). */
export interface QuoteRef { waMessageId: string; fromMe: boolean; participant?: string | null; body: string }
/** A file to send: image / video / audio / document. */
export interface OutMedia { kind: "image" | "video" | "audio" | "document"; data: Buffer; mime: string; fileName?: string | null;
  /** Recorded voice note: sent as a WhatsApp voice message (OGG/Opus, ptt). */ voice?: boolean; seconds?: number | null }
export interface SendExtra { quoted?: QuoteRef | null; media?: OutMedia | null }
/** myRole: the linked number's place in the group — "creator" (made it), "admin" or "member"; null when WhatsApp didn't say. */
export type GroupRole = "creator" | "admin" | "member";
export interface DiscoveredGroup { waGroupId: string; name: string; participantCount: number; myRole?: GroupRole | null }
/** One WhatsApp number = one connection row = one linked-device session. A workspace can have several. */
export interface WhatsAppProvider extends GroupAdmin {
  name: string;
  /** Start a linked-device session for a number; returns a QR payload the phone scans (WhatsApp > Linked devices). */
  createSession(orgId: string, connectionId: string): Promise<{ qrPayload: string }>;
  confirmScan(orgId: string, connectionId: string): Promise<{ phoneNumber: string }>;
  listGroups(orgId: string, connectionId: string): Promise<DiscoveredGroup[]>;
  /** Send text to a chat: a group (…@g.us) or a person (…@s.whatsapp.net / …@lid). */
  sendToGroup(orgId: string, connectionId: string, waGroupId: string, body: string, extra?: SendExtra): Promise<{ waMessageId: string }>;
  /** A phone number's WhatsApp id, or null if it isn't on WhatsApp (to start a 1:1 chat). */
  checkNumber(orgId: string, connectionId: string, phone: string): Promise<string | null>;
}

// ── Group management ────────────────────────────────────────────────────────
export type ParticipantAction = "add" | "remove" | "promote" | "demote";
export type GroupSetting =
  | "announcement" | "not_announcement"   // only admins / everyone can send messages
  | "locked" | "unlocked"                 // only admins / everyone can edit group info
  | "admin_add" | "all_member_add"        // only admins / everyone can add members
  | "approval_on" | "approval_off";       // new members need admin approval
export interface GroupMember { id: string; phone: string | null; name: string | null; role: "superadmin" | "admin" | "member"; isMe: boolean }
export interface GroupInfo {
  waGroupId: string; name: string; description: string | null; owner: string | null; createdAt: string | null;
  /** only admins can send messages */ announce: boolean;
  /** only admins can edit name, description, photo */ restrict: boolean;
  /** members (not only admins) can add people */ memberAddMode: boolean;
  /** new members need admin approval */ joinApproval: boolean;
  /** disappearing messages, seconds (0 = off) */ ephemeralSeconds: number;
  /** is the linked number an admin of this group (needed for every change) */ meIsAdmin: boolean;
  members: GroupMember[];
}
/** Per-person outcome of add/remove/promote/demote. `ok` false carries WhatsApp's reason. */
export interface ParticipantResult { phone: string; ok: boolean; status: string; reason?: string }
export interface GroupAdmin {
  getGroupInfo(orgId: string, connectionId: string, waGroupId: string): Promise<GroupInfo>;
  createGroup(orgId: string, connectionId: string, name: string, phones: string[]): Promise<{ info: GroupInfo; results: ParticipantResult[] }>;
  updateParticipants(orgId: string, connectionId: string, waGroupId: string, phones: string[], action: ParticipantAction): Promise<ParticipantResult[]>;
  updateGroupName(orgId: string, connectionId: string, waGroupId: string, name: string): Promise<void>;
  updateGroupDescription(orgId: string, connectionId: string, waGroupId: string, description: string): Promise<void>;
  updateGroupSetting(orgId: string, connectionId: string, waGroupId: string, setting: GroupSetting): Promise<void>;
  setDisappearing(orgId: string, connectionId: string, waGroupId: string, seconds: number): Promise<void>;
  getInviteLink(orgId: string, connectionId: string, waGroupId: string): Promise<string>;
  revokeInviteLink(orgId: string, connectionId: string, waGroupId: string): Promise<string>;
  leaveGroup(orgId: string, connectionId: string, waGroupId: string): Promise<void>;
}
