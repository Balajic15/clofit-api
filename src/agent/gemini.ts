import { GoogleGenAI, type Content, type GenerateContentParameters, type GenerateContentResponse, type Part as GPart } from '@google/genai';
import { AiUnavailableError, type ChatModel, type DressRequest, type Message, type ModelTurn, type Picture } from './model.js';

/** Tried in turn when the chosen model is busy, slow or retired (Google answers 503 "high demand" at peak times). */
export const BACKUP_MODELS = ['gemini-3.5-flash', 'gemini-flash-lite-latest'];
/** One model gets this long; then the next one is tried. Three models fit inside the app's 40 s. */
const CALL_MS = 10_000; // Google's minimum
/** Image models for try-on pictures, best first. */
export const IMAGE_MODELS = ['gemini-3.1-flash-image', 'gemini-2.5-flash-image'];
/** A try-on picture takes 10–30 s. */
const IMAGE_CALL_MS = 60_000;
/** A model that was busy is skipped for this long. */
const COOL_DOWN_MS = 2 * 60_000;

/** The models to try, in order: GEMINI_MODEL (may list several, comma-separated), then the backups. */
export function modelChain(setting: string): string[] {
  const chosen = setting.split(',').map((m) => m.trim()).filter(Boolean);
  return [...new Set([...chosen, ...BACKUP_MODELS])];
}

/**
 * Busy, slow, rate-limited, retired or failing on Google's side: worth trying the next model.
 * A bad request of ours (400, 401, 403) is not: every model would refuse it.
 */
export function isBusy(e: unknown): boolean {
  const s = (e as { status?: number }).status;
  if (typeof s === 'number') return s === 404 || s === 408 || s === 429 || s >= 500;
  return /"code":\s*(404|408|429|5\d\d)|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE|high demand|no longer available|abort|timed? ?out/i.test(String((e as Error)?.message ?? e));
}

/** No billing on the key ("limit: 0"), or the daily quota is gone: no other model will do better soon. */
export function isNoQuota(e: unknown): boolean {
  return /check your plan and billing|limit:\s*0\b|billing (is )?not enabled|FreeTier/i.test(String((e as Error)?.message ?? e));
}

/** Gemini Flash behind the ChatModel interface. The key never leaves the server. */
export class GeminiModel implements ChatModel {
  private ai: GoogleGenAI;
  private models: string[];
  /** When each busy model may be tried again. */
  private restUntil = new Map<string, number>();

  private imageModels: string[];

  constructor(apiKey: string, model: string, imageModel = '') {
    this.models = modelChain(model);
    this.imageModels = [...new Set([...imageModel.split(',').map((m) => m.trim()).filter(Boolean), ...IMAGE_MODELS])];
    // v1beta: the "-latest" model names and JSON-schema output are not on v1, which this SDK calls by default.
    this.ai = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  }

  private async generate(req: Omit<GenerateContentParameters, 'model'>): Promise<GenerateContentResponse> {
    const now = Date.now();
    const rested = this.models.filter((m) => (this.restUntil.get(m) ?? 0) <= now);
    let last: unknown;
    // If every model is resting, try them all anyway rather than fail without asking.
    for (const model of rested.length ? rested : this.models) {
      try {
        return await this.ai.models.generateContent({ ...req, model, config: { ...req.config, httpOptions: { timeout: CALL_MS } } });
      } catch (e) {
        if (!isBusy(e)) throw e;
        console.warn(`gemini: ${model} busy or slow, trying the next model`);
        this.restUntil.set(model, Date.now() + COOL_DOWN_MS);
        last = e;
      }
    }
    throw last;
  }

  async dress(req: DressRequest): Promise<Picture> {
    const part = (p: Picture) => ({ inlineData: { mimeType: p.mime, data: p.data.toString('base64') } });
    const parts = [part(req.person), part(req.garment), ...(req.reference ? [part(req.reference)] : []), { text: req.prompt }];
    let last: unknown;
    let noQuota = 0;
    for (const model of this.imageModels) {
      try {
        const res = await this.ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts }],
          config: { responseModalities: ['IMAGE'], httpOptions: { timeout: IMAGE_CALL_MS } },
        });
        const img = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
        if (img?.data) return { mime: img.mimeType ?? 'image/png', data: Buffer.from(img.data, 'base64') };
        last = new Error(`gemini: ${model} sent no picture (${res.candidates?.[0]?.finishReason ?? 'no reason'})`);
      } catch (e) {
        if (!isBusy(e)) throw e;
        if (isNoQuota(e)) noQuota++;
        console.warn(`gemini: ${model} could not make the picture, trying the next model`);
        last = e;
      }
    }
    if (noQuota === this.imageModels.length) throw new AiUnavailableError('The image AI is not switched on for this key');
    throw last;
  }

  async json(req: Parameters<ChatModel['json']>[0]): Promise<string> {
    const res = await this.generate({
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: req.image.mime, data: req.image.data.toString('base64') } }, { text: req.prompt }],
        },
      ],
      config: {
        systemInstruction: req.system,
        responseMimeType: 'application/json',
        responseJsonSchema: req.schema,
        temperature: 0,
      },
    });
    return res.text ?? '';
  }

  async turn(req: Parameters<ChatModel['turn']>[0]): Promise<ModelTurn> {
    const res = await this.generate({
      contents: req.history.map(toContent),
      config: {
        systemInstruction: req.system,
        tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }],
        temperature: 0.3,
      },
    });
    const content = res.candidates?.[0]?.content;
    return {
      text: res.text,
      calls: (res.functionCalls ?? []).map((c) => ({ name: c.name ?? '', args: (c.args ?? {}) as Record<string, unknown> })),
      raw: content,
    };
  }
}

function toContent(m: Message): Content {
  if (m.role === 'model' && m.raw) return m.raw as Content;
  return {
    role: m.role,
    parts: m.parts.map((p): GPart => {
      if ('text' in p) return { text: p.text };
      if ('call' in p) return { functionCall: { name: p.call.name, args: p.call.args } };
      return { functionResponse: { name: p.result.name, response: p.result.response } };
    }),
  };
}
