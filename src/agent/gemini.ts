import { GoogleGenAI, type Content, type Part as GPart } from '@google/genai';
import type { ChatModel, Message, ModelTurn } from './model.js';

/** Gemini Flash behind the ChatModel interface. The key never leaves the server. */
export class GeminiModel implements ChatModel {
  private ai: GoogleGenAI;

  constructor(
    apiKey: string,
    private model: string,
  ) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async json(req: Parameters<ChatModel['json']>[0]): Promise<string> {
    const res = await this.ai.models.generateContent({
      model: this.model,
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
    const res = await this.ai.models.generateContent({
      model: this.model,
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
