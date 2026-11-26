import type { FastifyInstance } from 'fastify'

/** Liveness probe for the deploy wave (9.12): process is up and answering. */
export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/api/v1/health', async (_request, reply) => {
    return reply.code(200).send({ ok: true })
  })
}
