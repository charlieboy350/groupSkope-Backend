/** Helpers shared by the WhatsApp providers' group-management code. */
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Digits of a phone number or the user part of a JID ("923001234567:4@s.whatsapp.net" → "923001234567"). */
export const phoneDigits = (v: string) => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
/** "+92 300 1234567" → "923001234567@s.whatsapp.net". Throws invalid_phone for anything that can't be a full number. */
export const toWaJid = (phone: string) => {
  const d = phoneDigits(phone);
  if (d.length < 8 || d.length > 15) throw new Error(`invalid_phone: "${phone}" isn't a full phone number with country code (e.g. +923001234567).`);
  return `${d}@s.whatsapp.net`;
};
/** Parse a pasted list (commas, spaces, new lines, semicolons) into unique numbers. */
export const parsePhones = (raw: unknown): string[] => {
  const list = Array.isArray(raw) ? raw.map(String) : String(raw || "").split(/[\n,;]+/);
  return [...new Set(list.map(x => x.trim()).filter(Boolean).map(x => x.replace(/[^\d+]/g, "")).filter(x => x.replace(/\D/g, "").length))];
};
/** Plain-English reason for a WhatsApp participant status code. */
export function participantReason(status: string, action: string): string {
  switch (status) {
    case "403": return action === "add" ? "Their privacy settings don't allow being added — send them the invite link instead" : "Not allowed (only group admins can do this)";
    case "408": return "They left this group recently — WhatsApp won't re-add them for a while; send the invite link";
    case "409": return action === "add" ? "Already in the group" : "Already done";
    case "401": return "WhatsApp refused — they may have blocked this number";
    case "404": return action === "add" ? "Not on WhatsApp" : "Not a member of this group";
    case "406": return "Can't change the group creator";
    case "500": return "The group is full";
    default: return `WhatsApp refused (code ${status})`;
  }
}
