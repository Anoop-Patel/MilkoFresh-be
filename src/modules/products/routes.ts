import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { p } from '../../lib/http.js';
import { createProduct, listProducts, updateProduct } from './service.js';

export async function productRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/products', admin, async () => listProducts(ctx));
  app.post('/admin/products', admin, async (req) => createProduct(ctx, req.body, req.actor));
  app.patch('/admin/products/:id', admin, async (req) => updateProduct(ctx, p(req).id, req.body, req.actor));
}
