/**
 * Throwaway / temporary inbox providers. Sign-ups, email changes and team invites from these are refused,
 * so a new free trial can't be made with a 10-minute address. Add more with DISPOSABLE_EMAIL_DOMAINS (comma-separated).
 * Subdomains count too (x.mailinator.com).
 */
const BUILT_IN = `
0-mail.com 10minutemail.com 10minutemail.net 10minutemail.co.uk 10minemail.com 20minutemail.com 30minutemail.com 33mail.com
anonbox.net anonymbox.com armyspy.com binkmail.com bobmail.info boximail.com burnermail.io byom.de
cuvox.de dayrep.com deadaddress.com despam.it discard.email discardmail.com discardmail.de disposableemailaddresses.com
dispostable.com dropmail.me drdrb.com einrot.com email-fake.com emailfake.com emailinator.com emailondeck.com emailtemporanea.com
emltmp.com emlhub.com emlpro.com fakeinbox.com fakemail.net fakemailgenerator.com filzmail.com
fleckens.hu getairmail.com getnada.com gishpuppy.com guerrillamail.biz guerrillamail.com guerrillamail.de guerrillamail.info
guerrillamail.net guerrillamail.org guerrillamailblock.com gustr.com harakirimail.com hidemail.de incognitomail.org
inboxbear.com inboxkitten.com instaddr.ch jetable.org jourrapide.com kasmail.com klzlk.com linshiyouxiang.net
mail-temp.com mail.tm mail7.io mailcatch.com maildrop.cc mailexpire.com mailforspam.com mailinator.com mailinator.net
mailinator2.com mailnesia.com mailnull.com mailpoof.com mailsac.com mailtemp.info mailtothis.com mintemail.com moakt.com
mohmal.com mvrht.com mytemp.email mytrashmail.com nada.email nwytg.net objectmail.com one-time.email oneoffemail.com
owlymail.com pokemail.net proxymail.eu rcpt.at rhyta.com sharklasers.com shitmail.me showmail.me smailpro.com snapmail.cc
spam4.me spambog.com spambox.us spamgourmet.com spamherelots.com spamhole.com spaml.de spamspot.com superrito.com
teleworm.us temp-mail.io temp-mail.org temp-mail.ru tempail.com tempemail.co tempinbox.com tempm.com tempmail.com
tempmail.de tempmail.dev tempmail.net tempmail.plus tempmailo.com tempmailaddress.com tempr.email tempsky.com
throwawaymail.com tmail.ws tmailor.com tmpbox.net tmpmail.net tmpmail.org trash-mail.com trashmail.com trashmail.de
trashmail.io trashmail.me trashmail.net trbvm.com tyldd.com uroid.com vomoto.com wegwerfmail.de wegwerfmail.net
wegwerfmail.org yopmail.com yopmail.fr yopmail.net zetmail.com zippymail.info zoemail.org 1secmail.com 1secmail.net
1secmail.org esiix.com wwjmp.com xojxe.com yoggm.com txcct.com rteet.com dpptd.com bheps.com vjuum.com laafd.com
cyclemail.net fexbox.org fexpost.com mailbox.in.ua inboxes.com minuteinbox.com tempmailbox.com luxusmail.org
`;
const extra = () => (process.env.DISPOSABLE_EMAIL_DOMAINS || "").split(",");
let set: Set<string> | null = null;
const domains = () => (set ??= new Set([...BUILT_IN.split(/\s+/), ...extra()].map(d => d.trim().toLowerCase()).filter(Boolean)));

/** True if the address uses a throwaway inbox provider. */
export function isDisposableEmail(email: string): boolean {
  const domain = String(email || "").trim().toLowerCase().split("@")[1];
  if (!domain) return false;
  const parts = domain.split(".");
  for (let i = 0; i < parts.length - 1; i++) if (domains().has(parts.slice(i).join("."))) return true;
  return false;
}
export const DISPOSABLE_MSG = "Please use a permanent email address — temporary inbox services can't be used for a groupSkope account.";
