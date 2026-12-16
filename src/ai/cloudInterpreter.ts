import { type StructuredIntent, validarIntencionEstructurada } from './intentSchema.ts';
import {
  extractJsonFromModelOutput,
  INTENT_SYSTEM_PROMPT,
  OllamaInterpreter,
} from './ollamaClient.ts';
import { transcribirAudioWhisper } from '../voice/voicePipeline.ts';

export type AiProviderKind = 'groq' | 'gemini' | 'ollama';

export interface IntentInterpreter {
  interpret(
    userMessage: string
  ): Promise<{ ok: true; intent: StructuredIntent } | { ok: false; error: string }>;
}

export type CloudTranscribeFn = typeof transcribirAudioWhisper;

/**
 * Intérprete estructurado vía Groq API (OpenAI-compatible, ultra rápido y con tier gratuito).
 * Nunca recibe credenciales de BD ni ejecuta SQL; toda salida pasa por `validarIntencionEstructurada`.
 */
export class GroqInterpreter implements IntentInterpreter {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(cfg: {
    apiKey: string;
    model?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  }) {
    this.apiKey = cfg.apiKey.trim();
    this.model = (cfg.model || 'llama-3.3-70b-versatile').trim();
    this.timeoutMs = cfg.timeoutMs ?? 20_000;
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  async interpret(
    userMessage: string
  ): Promise<{ ok: true; intent: StructuredIntent } | { ok: false; error: string }> {
    if (Date.now() < this.circuitOpenUntil) {
      return {
        ok: false,
        error: 'El asistente IA está temporalmente saturado. Intenta de nuevo en unos segundos.',
      };
    }

    const sanitizedText = userMessage.replace(/<\/?user_message>/gi, '').trim().slice(0, 600);
    if (!sanitizedText) {
      return { ok: false, error: 'Mensaje vacío.' };
    }

    try {
      const response = await this.fetchFn('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: INTENT_SYSTEM_PROMPT },
            { role: 'user', content: `<user_message>\n${sanitizedText}\n</user_message>` },
          ],
        }),
      });

      if (!response.ok) {
        console.error(`[groq] HTTP ${response.status} al consultar modelo "${this.model}"`);
        this.recordFailure();
        return {
          ok: false,
          error: 'No se pudo procesar tu mensaje con el asistente IA. Intenta de nuevo o usa la app.',
        };
      }

      const data = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const content = data?.choices?.[0]?.message?.content;
      if (!content) {
        this.recordFailure();
        return { ok: false, error: 'El asistente IA devolvió una respuesta vacía.' };
      }

      this.consecutiveFailures = 0;
      let parsed: unknown;
      try {
        parsed = extractJsonFromModelOutput(content);
      } catch {
        return {
          ok: false,
          error: 'No pude interpretar con claridad tu mensaje. Reformúlalo o usa la app.',
        };
      }

      const validated = validarIntencionEstructurada(parsed);
      if (!validated.ok) {
        return { ok: false, error: validated.reason };
      }
      return { ok: true, intent: validated.value };
    } catch (err: unknown) {
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      console.error(`[groq] Error de red/timeout: ${err instanceof Error ? err.message : String(err)}`);
      this.recordFailure();
      return {
        ok: false,
        error: isTimeout
          ? 'Tiempo de espera agotado consultando la IA. Ninguna operación fue ejecutada.'
          : 'Servicio de IA temporalmente no disponible. Intenta en unos segundos.',
      };
    }
  }

  private recordFailure() {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 3) {
      this.circuitOpenUntil = Date.now() + 30_000;
      this.consecutiveFailures = 0;
    }
  }
}

/**
 * Transcripción de notas de voz en la nube usando Groq Whisper (`whisper-large-v3-turbo`).
 * No requiere servidor Python/uvicorn ni escribe archivos en disco.
 */
export function createGroqTranscribeFn(cfg: {
  apiKey: string;
  model?: string;
  fetchFn?: typeof fetch;
}): CloudTranscribeFn {
  const apiKey = cfg.apiKey.trim();
  const model = (cfg.model || 'whisper-large-v3-turbo').trim();
  const doFetch = cfg.fetchFn ?? fetch;

  return async (params) => {
    try {
      const ext = params.mimeType.includes('wav')
        ? 'wav'
        : params.mimeType.includes('mpeg')
          ? 'mp3'
          : 'ogg';

      const form = new FormData();
      const copy = new Uint8Array(params.audioBuffer.byteLength);
      copy.set(params.audioBuffer);
      form.append('file', new Blob([copy.buffer], { type: params.mimeType }), `voice.${ext}`);
      form.append('model', model);
      form.append('language', 'es');
      form.append('response_format', 'json');
      if (params.hotwords?.trim()) {
        form.append(
          'prompt',
          `Productos y depósitos del comercio: ${params.hotwords.trim().slice(0, 450)}`
        );
      }

      const res = await doFetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(30_000),
        body: form,
      });

      if (!res.ok) {
        console.error(`[groq/stt] HTTP ${res.status}`);
        return { ok: false, error: 'No se pudo transcribir la nota de voz en este momento.' };
      }

      const data = (await res.json()) as { text?: string };
      const text = (data.text || '').trim();
      if (!text) {
        return { ok: false, error: 'No entendí la nota de voz. Repítela o escríbela por texto.' };
      }
      return { ok: true, text };
    } catch (err: unknown) {
      console.error(`[groq/stt] Error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: 'Servicio de voz temporalmente no disponible.' };
    }
  };
}

/**
 * Resuelve el endpoint REST de Gemini:
 * - Por defecto (`studio`): Google AI Studio (`generativelanguage.googleapis.com/v1beta/models/...`)
 *   soporta claves `AQ.*` y `AIza*` enviadas siempre en el encabezado `x-goog-api-key`.
 * - Modo explícito `vertex` (`GEMINI_API_MODE=vertex`): Vertex AI Express (`aiplatform.googleapis.com/...`).
 */
export function resolveGeminiEndpoint(
  apiKey: string,
  model: string,
  mode: 'studio' | 'vertex' = 'studio'
): {
  url: string;
  headers: Record<string, string>;
} {
  const cleanKey = apiKey.trim();
  const cleanModel = encodeURIComponent(model.trim());
  const url =
    mode === 'vertex'
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${cleanModel}:generateContent`
      : `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`;

  return {
    url,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': cleanKey,
    },
  };
}

/**
 * Intérprete estructurado vía Google Gemini API (`gemini-3.5-flash-lite`).
 * Soporta tanto intención por texto como transcripción nativa de audio sin servicios extra.
 */
export class GeminiInterpreter implements IntentInterpreter {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly mode: 'studio' | 'vertex';
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(cfg: {
    apiKey: string;
    model?: string;
    mode?: 'studio' | 'vertex';
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  }) {
    this.apiKey = cfg.apiKey.trim();
    this.model = (cfg.model || 'gemini-3.5-flash-lite').trim();
    this.mode = cfg.mode ?? 'studio';
    this.timeoutMs = cfg.timeoutMs ?? 25_000;
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  async interpret(
    userMessage: string
  ): Promise<{ ok: true; intent: StructuredIntent } | { ok: false; error: string }> {
    if (Date.now() < this.circuitOpenUntil) {
      return {
        ok: false,
        error: 'El asistente IA está temporalmente saturado. Intenta de nuevo en unos segundos.',
      };
    }

    const sanitizedText = userMessage.replace(/<\/?user_message>/gi, '').trim().slice(0, 600);
    if (!sanitizedText) {
      return { ok: false, error: 'Mensaje vacío.' };
    }

    try {
      const { url: endpoint, headers } = resolveGeminiEndpoint(this.apiKey, this.model, this.mode);
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: INTENT_SYSTEM_PROMPT }] },
          contents: [
            {
              role: 'user',
              parts: [{ text: `<user_message>\n${sanitizedText}\n</user_message>` }],
            },
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!response.ok) {
        console.error(`[gemini] HTTP ${response.status} al consultar modelo "${this.model}"`);
        this.recordFailure();
        return {
          ok: false,
          error: 'No se pudo procesar tu mensaje con el asistente IA. Intenta de nuevo o usa la app.',
        };
      }

      const data = (await response.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const content = data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim();

      if (!content) {
        this.recordFailure();
        return { ok: false, error: 'El asistente IA devolvió una respuesta vacía.' };
      }

      this.consecutiveFailures = 0;
      let parsed: unknown;
      try {
        parsed = extractJsonFromModelOutput(content);
      } catch {
        return {
          ok: false,
          error: 'No pude interpretar con claridad tu mensaje. Reformúlalo o usa la app.',
        };
      }

      const validated = validarIntencionEstructurada(parsed);
      if (!validated.ok) {
        return { ok: false, error: validated.reason };
      }
      return { ok: true, intent: validated.value };
    } catch (err: unknown) {
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      console.error(`[gemini] Error de red/timeout: ${err instanceof Error ? err.message : String(err)}`);
      this.recordFailure();
      return {
        ok: false,
        error: isTimeout
          ? 'Tiempo de espera agotado consultando la IA. Ninguna operación fue ejecutada.'
          : 'Servicio de IA temporalmente no disponible. Intenta en unos segundos.',
      };
    }
  }

  private recordFailure() {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 3) {
      this.circuitOpenUntil = Date.now() + 30_000;
      this.consecutiveFailures = 0;
    }
  }
}

/**
 * Transcripción literal de audio usando Gemini multimodal (sin uvicorn ni Whisper externo).
 */
export function createGeminiTranscribeFn(cfg: {
  apiKey: string;
  model?: string;
  mode?: 'studio' | 'vertex';
  fetchFn?: typeof fetch;
}): CloudTranscribeFn {
  const apiKey = cfg.apiKey.trim();
  const model = (cfg.model || 'gemini-3.5-flash-lite').trim();
  const mode = cfg.mode ?? 'studio';
  const doFetch = cfg.fetchFn ?? fetch;

  return async (params) => {
    try {
      const base64Audio = Buffer.from(params.audioBuffer).toString('base64');
      const hint = params.hotwords?.trim()
        ? ` Vocabulario de referencia (productos/depósitos): ${params.hotwords.trim().slice(0, 400)}.`
        : '';

      const { url: endpoint, headers } = resolveGeminiEndpoint(apiKey, model, mode);
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text:
                    'Transcribe literalmente en español el audio adjunto. Devuelve ÚNICAMENTE la transcripción exacta sin comentarios ni comillas.' +
                    hint,
                },
                {
                  inlineData: {
                    mimeType: params.mimeType || 'audio/ogg',
                    data: base64Audio,
                  },
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      });

      if (!res.ok) {
        console.error(`[gemini/stt] HTTP ${res.status}`);
        return { ok: false, error: 'No se pudo transcribir la nota de voz en este momento.' };
      }

      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = (
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('') || ''
      ).trim();

      if (!text) {
        return { ok: false, error: 'No entendí la nota de voz. Repítela o escríbela por texto.' };
      }
      return { ok: true, text };
    } catch (err: unknown) {
      console.error(`[gemini/stt] Error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: 'Servicio de voz temporalmente no disponible.' };
    }
  };
}

/**
 * Resuelve automáticamente el proveedor de IA + Voz desde variables de entorno:
 *   1. `groq` (si `AI_PROVIDER=groq` o existe `GROQ_API_KEY`)
 *   2. `gemini` (si `AI_PROVIDER=gemini` o existe `GEMINI_API_KEY`)
 *   3. `ollama` (fallback local con `OLLAMA_BASE_URL` y `WHISPER_URL`)
 */
export function createAiRuntimeFromEnv(env: NodeJS.ProcessEnv = process.env): {
  providerKind: AiProviderKind;
  interpreter: IntentInterpreter;
  transcribeFn?: CloudTranscribeFn;
  whisperUrl?: string;
  voiceEnabled: boolean;
} {
  const explicit = (env.AI_PROVIDER || '').trim().toLowerCase();
  const groqKey = (env.GROQ_API_KEY || '').trim();
  const geminiKey = (env.GEMINI_API_KEY || '').trim();
  const whisperUrl = (env.WHISPER_URL || '').trim() || undefined;

  if (explicit === 'groq' || (!explicit && groqKey)) {
    if (!groqKey) {
      throw new Error('AI_PROVIDER=groq requiere GROQ_API_KEY.');
    }
    return {
      providerKind: 'groq',
      interpreter: new GroqInterpreter({
        apiKey: groqKey,
        model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        timeoutMs: Number(env.AI_TIMEOUT_MS || 20_000),
      }),
      transcribeFn: createGroqTranscribeFn({
        apiKey: groqKey,
        model: env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo',
      }),
      voiceEnabled: true,
    };
  }

  if (explicit === 'gemini' || (!explicit && geminiKey)) {
    if (!geminiKey) {
      throw new Error('AI_PROVIDER=gemini requiere GEMINI_API_KEY.');
    }
    const geminiMode =
      (env.GEMINI_API_MODE || '').trim().toLowerCase() === 'vertex' ? 'vertex' : 'studio';
    const geminiModel = (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
    return {
      providerKind: 'gemini',
      interpreter: new GeminiInterpreter({
        apiKey: geminiKey,
        model: geminiModel,
        mode: geminiMode,
        timeoutMs: Number(env.AI_TIMEOUT_MS || 25_000),
      }),
      transcribeFn: createGeminiTranscribeFn({
        apiKey: geminiKey,
        model: geminiModel,
        mode: geminiMode,
      }),
      voiceEnabled: true,
    };
  }

  return {
    providerKind: 'ollama',
    interpreter: new OllamaInterpreter({
      baseUrl: env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
      model: env.OLLAMA_MODEL || 'qwen3.5:4b',
      timeoutMs: Number(env.OLLAMA_TIMEOUT_MS || 30_000),
    }),
    whisperUrl,
    voiceEnabled: Boolean(whisperUrl),
  };
}
