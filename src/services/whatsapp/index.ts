import { MockWhatsAppProvider } from './MockProvider';
import { BaileysWhatsAppProvider } from './BaileysProvider';
import { DisabledWhatsAppProvider } from './DisabledProvider';
export const getWhatsAppProvider = () => {
  const p = process.env.WHATSAPP_PROVIDER;
  if (p === 'baileys') return new BaileysWhatsAppProvider();
  if (p === 'disabled') return new DisabledWhatsAppProvider();
  return new MockWhatsAppProvider();
};
