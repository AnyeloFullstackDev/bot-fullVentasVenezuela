export type ChannelType = 'telegram' | 'whatsapp';

export type IncomingBotMessage = {
  canal: ChannelType;
  providerMessageId: string;
  chatId: string;
  externalUserId: string;
  externalUsername: string | null;
  text: string | null;
  callbackData: string | null;
  callbackQueryId: string | null;
  voice: {
    fileId: string;
    mimeType: string;
    durationSec: number;
    fileSizeBytes: number;
  } | null;
};

export type ConfirmationButtons = {
  confirmData: string;
  cancelData: string;
};

/**
 * Interfaz agnóstica de proveedor de mensajería (Telegram hoy, WhatsApp Cloud API después).
 */
export interface MessagingProvider {
  readonly canal: ChannelType;
  sendMessage(chatId: string, text: string, buttons?: ConfirmationButtons): Promise<void>;
  answerCallback?(callbackQueryId: string, text?: string): Promise<void>;
  downloadVoiceFile?(
    fileId: string,
    maxBytes: number
  ): Promise<{ buffer: Uint8Array; mimeType: string }>;
  sendVoice?(
    chatId: string,
    audioBuffer: Uint8Array,
    mimeType: string,
    caption?: string,
    buttons?: ConfirmationButtons
  ): Promise<void>;
}
