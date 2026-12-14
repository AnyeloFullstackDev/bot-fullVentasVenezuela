import type {
  ConfirmationButtons,
  IncomingBotMessage,
  MessagingProvider,
} from './types.ts';

export type TelegramUpdate = {
  update_id?: number;
  message?: {
    message_id?: number;
    from?: { id?: number; username?: string };
    chat?: { id?: number };
    text?: string;
    voice?: {
      file_id?: string;
      mime_type?: string;
      duration?: number;
      file_size?: number;
    };
  };
  callback_query?: {
    id?: string;
    from?: { id?: number; username?: string };
    message?: { message_id?: number; chat?: { id?: number } };
    data?: string;
  };
};

export function parseTelegramUpdate(raw: unknown): IncomingBotMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const update = raw as TelegramUpdate;

  if (update.callback_query?.from?.id && update.callback_query.message?.chat?.id) {
    return {
      canal: 'telegram',
      providerMessageId: `cb_${update.update_id ?? update.callback_query.id}`,
      chatId: String(update.callback_query.message.chat.id),
      externalUserId: String(update.callback_query.from.id),
      externalUsername: update.callback_query.from.username ?? null,
      text: null,
      callbackData: update.callback_query.data ?? null,
      callbackQueryId: update.callback_query.id ?? null,
      voice: null,
    };
  }

  const msg = update.message;
  if (!msg?.from?.id || !msg.chat?.id) return null;

  return {
    canal: 'telegram',
    providerMessageId: `msg_${update.update_id ?? msg.message_id}`,
    chatId: String(msg.chat.id),
    externalUserId: String(msg.from.id),
    externalUsername: msg.from.username ?? null,
    text: typeof msg.text === 'string' ? msg.text : null,
    callbackData: null,
    callbackQueryId: null,
    voice: msg.voice?.file_id
      ? {
          fileId: msg.voice.file_id,
          mimeType: msg.voice.mime_type || 'audio/ogg',
          durationSec: Number(msg.voice.duration ?? 0),
          fileSizeBytes: Number(msg.voice.file_size ?? 0),
        }
      : null,
  };
}

export class TelegramProvider implements MessagingProvider {
  readonly canal = 'telegram' as const;
  private readonly botToken: string;

  constructor(botToken: string) {
    this.botToken = botToken;
  }

  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.botToken}/${method}`;
  }

  async sendMessage(
    chatId: string,
    text: string,
    buttons?: ConfirmationButtons
  ): Promise<void> {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: text.slice(0, 4000),
    };

    if (buttons) {
      body.reply_markup = {
        inline_keyboard: [
          [
            { text: 'Confirmar', callback_data: buttons.confirmData },
            { text: 'Cancelar', callback_data: buttons.cancelData },
          ],
        ],
      };
    }

    await fetch(this.apiUrl('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(body),
    });
  }

  async answerCallback(callbackQueryId: string, text?: string): Promise<void> {
    await fetch(this.apiUrl('answerCallbackQuery'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
      }),
    });
  }

  /**
   * Descarga una nota de voz de Telegram en memoria aplicando límite estricto de tamaño.
   * No persiste archivos temporales en disco ni expone el token en logs de error.
   */
  async downloadVoiceFile(
    fileId: string,
    maxBytes: number
  ): Promise<{ buffer: Uint8Array; mimeType: string }> {
    const metaRes = await fetch(this.apiUrl('getFile'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ file_id: fileId }),
    });

    if (!metaRes.ok) {
      throw new Error(`No se pudo consultar el archivo de voz en Telegram (HTTP ${metaRes.status}).`);
    }

    const meta = (await metaRes.json()) as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
    };

    const filePath = meta.result?.file_path;
    if (!meta.ok || !filePath || filePath.includes('..')) {
      throw new Error('Metadatos de archivo de voz inválidos.');
    }
    if (typeof meta.result?.file_size === 'number' && meta.result.file_size > maxBytes) {
      throw new Error('La nota de voz supera el tamaño máximo permitido.');
    }

    const fileRes = await fetch(
      `https://api.telegram.org/file/bot${this.botToken}/${filePath.replace(/^\/+/, '')}`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
      }
    );

    if (!fileRes.ok) {
      throw new Error(`No se pudo descargar el audio desde Telegram (HTTP ${fileRes.status}).`);
    }

    const arr = new Uint8Array(await fileRes.arrayBuffer());
    if (arr.byteLength === 0 || arr.byteLength > maxBytes) {
      throw new Error('Tamaño de audio descargado fuera de límites permitidos.');
    }

    const mimeType = filePath.endsWith('.oga') || filePath.endsWith('.ogg')
      ? 'audio/ogg'
      : filePath.endsWith('.mp3')
        ? 'audio/mpeg'
        : filePath.endsWith('.wav')
          ? 'audio/wav'
          : 'audio/ogg';

    return { buffer: arr, mimeType };
  }

  /**
   * Envía respuesta de voz a Telegram:
   * - Usa `sendVoice` cuando el audio es OGG/OPUS (burbuja nativa con onda de sonido).
   * - Usa `sendAudio` cuando es WAV/MP3 (reproductor nativo inline en Telegram).
   */
  async sendVoice(
    chatId: string,
    audioBuffer: Uint8Array,
    mimeType: string,
    caption?: string,
    buttons?: ConfirmationButtons
  ): Promise<void> {
    const lowerMime = mimeType.toLowerCase();
    const isOgg = lowerMime.includes('ogg') || lowerMime.includes('opus');
    const method = isOgg ? 'sendVoice' : 'sendAudio';
    const fieldName = isOgg ? 'voice' : 'audio';
    const filename = isOgg
      ? 'respuesta.ogg'
      : lowerMime.includes('mpeg') || lowerMime.includes('mp3')
        ? 'respuesta.mp3'
        : 'respuesta.wav';

    const copy = new Uint8Array(audioBuffer.byteLength);
    copy.set(audioBuffer);

    const form = new FormData();
    form.append('chat_id', chatId);
    form.append(fieldName, new Blob([copy.buffer], { type: mimeType }), filename);

    if (!isOgg) {
      form.append('title', 'Respuesta FullVentas');
      form.append('performer', 'Asistente IA');
    }

    if (caption) {
      form.append('caption', caption.slice(0, 1000));
    }

    if (buttons) {
      form.append(
        'reply_markup',
        JSON.stringify({
          inline_keyboard: [
            [
              { text: 'Confirmar', callback_data: buttons.confirmData },
              { text: 'Cancelar', callback_data: buttons.cancelData },
            ],
          ],
        })
      );
    }

    const res = await fetch(this.apiUrl(method), {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      body: form,
    });

    if (!res.ok) {
      throw new Error(`Telegram ${method} devolvió HTTP ${res.status}`);
    }
  }

  /**
   * Solo para pruebas locales en modo long-polling: desactiva el webhook previo
   * para poder consumir updates mediante getUpdates.
   */
  async deleteWebhook(dropPendingUpdates = false): Promise<void> {
    const res = await fetch(this.apiUrl('deleteWebhook'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ drop_pending_updates: dropPendingUpdates }),
    });
    if (!res.ok) {
      throw new Error(`Telegram deleteWebhook devolvió HTTP ${res.status}`);
    }
  }

  async getUpdates(offset: number, timeoutSec = 25): Promise<TelegramUpdate[]> {
    const res = await fetch(this.apiUrl('getUpdates'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout((timeoutSec + 10) * 1000),
      body: JSON.stringify({
        offset,
        timeout: timeoutSec,
        allowed_updates: ['message', 'callback_query'],
      }),
    });
    if (!res.ok) {
      throw new Error(`Telegram getUpdates devolvió HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { ok?: boolean; result?: TelegramUpdate[] };
    if (!payload.ok || !Array.isArray(payload.result)) {
      throw new Error('Respuesta inválida de Telegram getUpdates.');
    }
    return payload.result;
  }
}
