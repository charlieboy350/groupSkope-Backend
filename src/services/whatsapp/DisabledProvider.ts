import { WhatsAppProvider } from "./types";
/** WHATSAPP_PROVIDER=disabled — local dev against the LIVE database. WhatsApp runs only on the EC2 server, so this
 *  provider refuses to link or send (the inbox stays read-only locally and nothing fake is written to the live DB). */
const NO = "not_connected_yet: WhatsApp runs on the server — local live mode is read-only for WhatsApp.";
export class DisabledWhatsAppProvider implements WhatsAppProvider {
  name = "disabled";
  async createSession(): Promise<{ qrPayload: string }> { throw new Error(NO); }
  async confirmScan(): Promise<{ phoneNumber: string }> { throw new Error(NO); }
  async listGroups(): Promise<never[]> { throw new Error(NO); }
  async sendToGroup(): Promise<{ waMessageId: string }> { throw new Error(NO); }
  async checkNumber(): Promise<string | null> { throw new Error(NO); }
  async getGroupInfo(): Promise<never> { throw new Error(NO); }
  async createGroup(): Promise<never> { throw new Error(NO); }
  async updateParticipants(): Promise<never> { throw new Error(NO); }
  async updateGroupName(): Promise<never> { throw new Error(NO); }
  async updateGroupDescription(): Promise<never> { throw new Error(NO); }
  async updateGroupSetting(): Promise<never> { throw new Error(NO); }
  async setDisappearing(): Promise<never> { throw new Error(NO); }
  async getInviteLink(): Promise<never> { throw new Error(NO); }
  async revokeInviteLink(): Promise<never> { throw new Error(NO); }
  async leaveGroup(): Promise<never> { throw new Error(NO); }
}
