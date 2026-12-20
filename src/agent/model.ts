/** What the agent needs from a language model. Gemini in production, a script in tests. */

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export type Part =
  | { text: string }
  | { call: ToolCall }
  | { result: { name: string; response: Record<string, unknown> } };

export interface Message {
  role: 'user' | 'model';
  parts: Part[];
  /** The provider's own copy of a model turn, sent back as is (Gemini needs its thought signatures). */
  raw?: unknown;
}

export interface ToolDecl {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ModelTurn {
  text?: string;
  calls: ToolCall[];
  raw?: unknown;
}

export interface Picture {
  mime: string;
  data: Buffer;
}

/** Putting a garment on a person's photo. */
export interface DressRequest {
  prompt: string;
  person: Picture;
  garment: Picture;
  /** Already-dressed front view, so every angle shows the same garment. */
  reference?: Picture;
}

/** Thrown when the image AI is not switched on for this key (no billing) or its daily quota is used up. */
export class AiUnavailableError extends Error {}

export interface ChatModel {
  /** One picture and a prompt in, JSON text out. No tools are offered on this call. */
  json(req: { system: string; prompt: string; image: { mime: string; data: Buffer }; schema: Record<string, unknown> }): Promise<string>;
  /** One chat turn with tools. */
  turn(req: { system: string; history: Message[]; tools: ToolDecl[] }): Promise<ModelTurn>;
  /** The person's photo with the garment on them. Absent when no image model is set up. */
  dress?(req: DressRequest): Promise<Picture>;
}
