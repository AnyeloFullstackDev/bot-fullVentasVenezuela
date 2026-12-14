const ALLOWED_VOICE_MIMES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
]);

export const MAX_VOICE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_VOICE_SECONDS = 60;
const MAX_TTS_CHARS = 450;

export type VoiceValidation =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Valida metadatos de notas de voz antes de descargar o transcribir (STT Whisper).
 */
export function validarNotaDeVoz(meta: {
  mimeType: string;
  durationSec: number;
  fileSizeBytes: number;
}): VoiceValidation {
  if (!ALLOWED_VOICE_MIMES.has(meta.mimeType.toLowerCase())) {
    return { ok: false, reason: 'Formato de audio no soportado.' };
  }
  if (meta.durationSec <= 0 || meta.durationSec > MAX_VOICE_SECONDS) {
    return {
      ok: false,
      reason: `La nota de voz debe durar entre 1 y ${MAX_VOICE_SECONDS} segundos.`,
    };
  }
  if (meta.fileSizeBytes <= 0 || meta.fileSizeBytes > MAX_VOICE_BYTES) {
    return { ok: false, reason: 'La nota de voz supera el límite de 5 MB.' };
  }
  return { ok: true };
}

/**
 * Limpia y acorta un texto para síntesis de voz breve y clara en español.
 */
export function prepararTextoParaVoz(text: string): string {
  const cleaned = text
    .replace(/[*_`#]/g, '')
    .replace(/\s*[-•]\s+/g, ', ')
    .replace(/\r?\n+/g, '. ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\.\s*\./g, '.')
    .trim();

  if (cleaned.length <= MAX_TTS_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_TTS_CHARS - 3).trim()}...`;
}

/**
 * Cliente para servicio Whisper/faster-whisper en red privada.
 * Soporta tanto el microservicio local (`/transcribe`) como endpoints OpenAI-compatible (`/v1/audio/transcriptions`).
 * No persiste archivos de audio en disco.
 */
export async function transcribirAudioWhisper(params: {
  whisperUrl: string;
  audioBuffer: Uint8Array;
  mimeType: string;
  hotwords?: string;
}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!params.whisperUrl) {
    return {
      ok: false,
      error: 'Las notas de voz aún no están activadas en este servidor (WHISPER_URL no configurado). Envía tu instrucción por texto.',
    };
  }

  try {
    const base = params.whisperUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/transcribe') || base.endsWith('/transcriptions')
      ? base
      : `${base}/transcribe`;

    const ext = params.mimeType.includes('wav')
      ? 'wav'
      : params.mimeType.includes('mpeg')
        ? 'mp3'
        : 'ogg';

    const form = new FormData();
    const copy = new Uint8Array(params.audioBuffer.byteLength);
    copy.set(params.audioBuffer);
    form.append('file', new Blob([copy.buffer], { type: params.mimeType }), `voice.${ext}`);
    form.append('language', 'es');
    if (params.hotwords?.trim()) {
      form.append('hotwords', params.hotwords.trim().slice(0, 600));
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
      body: form,
    });

    if (!res.ok) {
      console.error(`[voice/stt] HTTP ${res.status} en ${endpoint}`);
      return { ok: false, error: 'No se pudo transcribir el audio en este momento.' };
    }

    const data = (await res.json()) as { text?: string };
    const text = (data.text || '').trim();
    if (!text) {
      return { ok: false, error: 'No entendí el audio. Repite tu mensaje o escríbelo por texto.' };
    }
    return { ok: true, text };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[voice/stt] Error conectando a Whisper: ${detail}`);
    return { ok: false, error: 'Servicio de transcripción de voz temporalmente no disponible.' };
  }
}

/**
 * Cliente para servicio TTS local (Piper / voice-service) en red privada.
 * Devuelve los bytes de audio y el MIME type (OGG/OPUS o WAV) para responder en Telegram.
 */
export async function sintetizarVozTts(params: {
  ttsUrl: string;
  text: string;
}): Promise<{ ok: true; audioBuffer: Uint8Array; mimeType: string } | { ok: false; error: string }> {
  if (!params.ttsUrl) {
    return { ok: false, error: 'PIPER_TTS_URL no configurado.' };
  }

  const spokenText = prepararTextoParaVoz(params.text);
  if (!spokenText) {
    return { ok: false, error: 'Texto vacío para síntesis de voz.' };
  }

  try {
    const base = params.ttsUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/synthesize') || base.endsWith('/tts')
      ? base
      : `${base}/synthesize`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ text: spokenText, language: 'es' }),
    });

    if (!res.ok) {
      console.error(`[voice/tts] HTTP ${res.status} en ${endpoint}`);
      return { ok: false, error: `TTS HTTP ${res.status}` };
    }

    const mimeType = (res.headers.get('content-type') || 'audio/ogg').split(';')[0].trim();
    const audioBuffer = new Uint8Array(await res.arrayBuffer());
    if (audioBuffer.byteLength === 0) {
      return { ok: false, error: 'TTS devolvió audio vacío.' };
    }

    return { ok: true, audioBuffer, mimeType };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[voice/tts] Error generando audio TTS: ${detail}`);
    return { ok: false, error: 'Servicio TTS no disponible.' };
  }
}
