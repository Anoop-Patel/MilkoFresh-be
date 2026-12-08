import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';
import { q } from '../../lib/http.js';
import { ISO_DATE } from '../../lib/time.js';
import { forecast, sheetToCsv, tomorrowSheet } from './service.js';

export async function demandRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  const admin = { preHandler: app.auth('admin') };
  app.get('/admin/demand/tomorrow', admin, async () => tomorrowSheet(ctx));
  app.get('/admin/demand/tomorrow.csv', admin, async (_req, reply) => {
    const sheet = await tomorrowSheet(ctx);
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="demand-${sheet.deliveryDate}.csv"`);
    return sheetToCsv(sheet);
  });
  app.get('/admin/demand/forecast', admin, async (req) => {
    const date = q(req).date;
    if (date && !ISO_DATE.test(date)) throw badRequest('date must be YYYY-MM-DD');
    return forecast(ctx, date);
  });
}
