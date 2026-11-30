import { MockWhatsAppProvider } from './MockProvider';
import { BaileysWhatsAppProvider } from './BaileysProvider';
export const getWhatsAppProvider = () => (process.env.WHATSAPP_PROVIDER === 'baileys' ? new BaileysWhatsAppProvider() : new MockWhatsAppProvider());
