import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { products } from '../../db/schema.js';
import type { Actor, Ctx } from '../../context.js';
import { notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toIstIso } from '../../lib/time.js';
import { parse } from '../../lib/validate.js';
import { diff, writeAudit } from '../audit/service.js';
import type { Product } from '../../types/api.js';

type Row = typeof products.$inferSelect;
export const toProduct = (p: Row): Product => ({
  id: p.id,
  name: p.name,
  category: p.category as Product['category'],
  unit: p.unit,
  price: p.price,
  isActive: p.isActive,
  returnableBottle: p.returnableBottle,
  createdAt: toIstIso(p.createdAt),
});

const inputSchema = z.object({
  name: z.string().trim().min(1, 'Name and unit are required'),
  category: z.enum(['milk', 'curd', 'paneer', 'ghee', 'butter', 'other']),
  unit: z.string().trim().min(1, 'Name and unit are required'),
  price: z.number().int('Price must be in whole paise').positive('Price must be more than 0'),
  isActive: z.boolean(),
  returnableBottle: z.boolean(),
});

export async function listProducts(ctx: Ctx, onlyActive = false): Promise<Product[]> {
  const rows = await ctx.db
    .select()
    .from(products)
    .where(onlyActive ? eq(products.isActive, true) : undefined)
    .orderBy(asc(products.createdAt), asc(products.name), asc(products.unit));
  return rows.map(toProduct);
}

export async function createProduct(ctx: Ctx, body: unknown, actor: Actor): Promise<Product> {
  const b = parse(inputSchema, body);
  return ctx.db.transaction(async (tx) => {
    const now = ctx.clock.now();
    const [row] = await tx.insert(products).values({ id: newId(), ...b, createdAt: now }).returning();
    await writeAudit(tx, now, actor, {
      action: 'product.create',
      entity: { type: 'product', id: row.id, label: `${row.name} ${row.unit}` },
      summary: `Added ${row.name} ${row.unit} at ₹${(row.price / 100).toFixed(2)}`,
    });
    return toProduct(row);
  });
}

export async function updateProduct(ctx: Ctx, id: string, body: unknown, actor: Actor): Promise<Product> {
  const patch = parse(inputSchema.partial(), body ?? {});
  return ctx.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(products).where(eq(products.id, id));
    if (!cur) throw notFound('Product');
    const [row] = Object.keys(patch).length ? await tx.update(products).set(patch).where(eq(products.id, id)).returning() : [cur];
    const changes = diff(cur as unknown as Record<string, unknown>, patch);
    await writeAudit(tx, ctx.clock.now(), actor, {
      action: 'product.update',
      entity: { type: 'product', id, label: `${row.name} ${row.unit}` },
      summary: changes.length ? `Changed ${changes.map((c) => c.field).join(', ')}` : 'Saved product (no change)',
      changes,
    });
    return toProduct(row);
  });
}
