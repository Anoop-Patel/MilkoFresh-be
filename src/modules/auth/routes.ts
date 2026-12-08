import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { adminLogin, adminMe, customerVerifyOtp, requestOtp, riderVerifyOtp } from './service.js';

export async function authRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }) {
  app.post('/admin/auth/login', async (req) => {
    const user = await adminLogin(ctx, req.body);
    return { token: app.signToken({ sub: user.id, role: 'admin', name: user.name }), user };
  });
  app.get('/admin/auth/me', { preHandler: app.auth('admin') }, async (req) => adminMe(ctx, req.actor.id));

  app.post('/rider/auth/otp/request', async (req) => requestOtp(ctx, req.body));
  app.post('/rider/auth/otp/verify', async (req) => {
    const rider = await riderVerifyOtp(ctx, req.body);
    return { token: app.signToken({ sub: rider.id, role: 'rider', name: rider.name }), rider };
  });

  app.post('/app/auth/otp/request', async (req) => requestOtp(ctx, req.body));
  app.post('/app/auth/otp/verify', async (req) => {
    const c = await customerVerifyOtp(ctx, req.body);
    return { token: app.signToken({ sub: c.id, role: 'customer', name: c.name }), customer: c };
  });
}
