import { ObjectId } from 'mongodb';
import { parseId, type Db, type GarmentDoc } from '../db.js';
import { garmentView } from '../garments/garments.js';
import { deltaE, toHex } from '../shared/color.js';
import { SHAPES, type GarmentSpec } from '../shared/garment-spec.js';
import type { ChatModel, ToolDecl } from './model.js';
import type { NotSupported } from './read-garment.js';
import { readGarment } from './read-garment.js';

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string }
  | { type: 'items'; items: ReturnType<typeof garmentView>[] }
  | { type: 'wear'; garment: ReturnType<typeof garmentView> }
  | { type: 'spec'; spec: GarmentSpec }
  | { type: 'not_supported'; code: NotSupported }
  | { type: 'confirm'; id: string; tool: 'save_look'; name: string; garmentIds: string[] }
  | { type: 'saved'; lookId: string }
  | { type: 'error'; message: string }
  | { type: 'done' };

export interface ToolCtx {
  db: Db;
  model: ChatModel;
  userId?: ObjectId;
  rackToken?: string;
  attachment?: { mime: string; data: Buffer };
}

export interface ToolOutcome {
  /** What the model sees. Only fixed words, ids and the shop's own item fields. */
  response: Record<string, unknown>;
  events?: AgentEvent[];
  /** Ends the turn: used when the user has to answer first. */
  waitForUser?: { id: string; garmentIds: string[]; name: string };
}

export const TOOL_DECLS: ToolDecl[] = [
  {
    name: 'read_garment',
    description: 'Reads the clothing photo the user attached to this message and returns its type, sleeve, length, colour and surface.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'search_rack',
    description: "Finds items on the rack of the shop the user is visiting, by colour, type or occasion. Returns at most 6 items, best first.",
    parameters: {
      type: 'object',
      properties: {
        shape: { type: 'string', enum: [...SHAPES], description: 'Garment type' },
        color: { type: 'string', description: 'A colour word such as "blue", or a hex value such as "#1f3a5f"' },
        occasion: { type: 'string', description: 'One word such as "wedding", "office" or "party"' },
      },
    },
  },
  {
    name: 'wear',
    description: 'Picks one garment for the user to try on with their photo.',
    parameters: { type: 'object', properties: { garmentId: { type: 'string' } }, required: ['garmentId'] },
  },
  {
    name: 'save_look',
    description: "Saves garments to the user's looks. The app asks the user to say yes first, so only call it when the user asked to save.",
    parameters: {
      type: 'object',
      properties: {
        garmentIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
        name: { type: 'string', description: 'A short name for the look' },
      },
      required: ['garmentIds', 'name'],
    },
  },
];

async function shopFor(ctx: ToolCtx) {
  return ctx.rackToken ? ctx.db.shops.findOne({ qrToken: ctx.rackToken }) : null;
}

/** A garment this user may wear: their own, or an item on the rack they are visiting. */
async function reachableGarment(ctx: ToolCtx, rawId: unknown): Promise<GarmentDoc | null> {
  const id = parseId(rawId);
  if (!id) return null;
  const shop = await shopFor(ctx);
  const or: object[] = [];
  if (ctx.userId) or.push({ ownerId: ctx.userId });
  if (shop) or.push({ shopId: shop._id });
  if (!or.length) return null;
  return ctx.db.garments.findOne({ _id: id, $or: or });
}

export async function runTool(ctx: ToolCtx, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  switch (name) {
    case 'read_garment': {
      if (!ctx.attachment) return { response: { error: 'No photo is attached to this message.' } };
      const out = await readGarment(ctx.model, ctx.attachment.data, ctx.attachment.mime);
      if ('notSupported' in out) return { response: { notSupported: out.notSupported }, events: [{ type: 'not_supported', code: out.notSupported }] };
      return { response: { spec: out }, events: [{ type: 'spec', spec: out }] };
    }

    case 'search_rack': {
      const shop = await shopFor(ctx);
      if (!shop) return { response: { error: "The user is not in a shop. Ask them to scan the shop's code." } };
      const shape = typeof args.shape === 'string' && (SHAPES as readonly string[]).includes(args.shape) ? args.shape : undefined;
      const hex = typeof args.color === 'string' ? toHex(args.color) : null;
      const occasion = typeof args.occasion === 'string' ? args.occasion.trim().toLowerCase() : '';
      const all = await ctx.db.garments.find({ shopId: shop._id, ...(shape ? { 'spec.shape': shape } : {}) }).limit(500).toArray();
      const scored = all
        .map((g) => {
          let score = 0;
          if (hex) score += deltaE(hex, g.spec.baseColor);
          if (occasion && !(g.tags ?? []).includes(occasion)) score += 25;
          return { g, score };
        })
        .filter((x) => !hex || x.score < 60)
        .sort((a, b) => a.score - b.score)
        .slice(0, 6)
        .map((x) => garmentView(x.g, shop.qrToken));
      return {
        response: { items: scored.map((i) => ({ id: i.id, name: i.name, shape: i.spec.shape, color: i.spec.baseColor, price: i.price, tags: i.tags })) },
        events: [{ type: 'items', items: scored }],
      };
    }

    case 'wear': {
      const g = await reachableGarment(ctx, args.garmentId);
      if (!g) return { response: { error: 'No such garment.' } };
      return { response: { ok: true, wearing: g.name }, events: [{ type: 'wear', garment: garmentView(g, ctx.rackToken) }] };
    }

    case 'save_look': {
      if (!ctx.userId) return { response: { error: 'The user must log in to save looks.' } };
      const ids = Array.isArray(args.garmentIds) ? args.garmentIds.filter((x): x is string => typeof x === 'string').slice(0, 4) : [];
      if (!ids.length) return { response: { error: 'No garments given.' } };
      for (const id of ids) if (!(await reachableGarment(ctx, id))) return { response: { error: `No such garment: ${id}` } };
      const name = (typeof args.name === 'string' ? args.name : 'My look').trim().slice(0, 80) || 'My look';
      const id = new ObjectId().toHexString();
      return {
        response: { waitingForUser: true },
        events: [{ type: 'confirm', id, tool: 'save_look', name, garmentIds: ids }],
        waitForUser: { id, garmentIds: ids, name },
      };
    }

    default:
      return { response: { error: `Unknown tool ${name}` } };
  }
}
