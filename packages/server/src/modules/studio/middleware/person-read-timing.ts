import { randomUUID } from 'node:crypto'
import type { Middleware } from 'koa'
import { personReadOperation, SLOW_PERSON_READ_MS } from '../../../../../shared/person-read'
import { logger } from '../public/logging'

interface ReadTiming {
  handlerStart?: number
  handlerEnd?: number
}

/** Start before auth so a denied request or a client disconnect is observable too. */
export const personReadTiming: Middleware = async (ctx, next) => {
  const operation = personReadOperation(ctx.method, ctx.path)
  if (!operation) return next()
  const start = performance.now()
  const incoming = ctx.get('x-request-id')
  const requestId = /^(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-z\d]{8,10}(?:-[a-z\d]{8}){2})$/i.test(incoming)
    ? incoming : randomUUID()
  ctx.set('X-Request-Id', requestId)
  const timing: ReadTiming = {}
  ctx.state.personReadTiming = timing
  const res = ctx.res
  function report() {
    res.off('finish', report)
    res.off('close', report)
    const end = performance.now()
    const { handlerStart, handlerEnd } = timing
    const status = res.headersSent ? res.statusCode : undefined
    const closed = !res.writableFinished
    const data = {
      operation, requestId, status, closed,
      beforeHandlerMs: Math.round((handlerStart ?? end) - start),
      handlerMs: handlerStart === undefined ? undefined : Math.round((handlerEnd ?? end) - handlerStart),
      afterHandlerMs: handlerEnd === undefined ? undefined : Math.round(end - handlerEnd),
      totalMs: Math.round(end - start),
    }
    if (closed || !status || status >= 400 || end - start >= SLOW_PERSON_READ_MS) logger.warn(data, '[person-read]')
    else logger.debug(data, '[person-read]')
  }
  res.once('finish', report)
  res.once('close', report)
  await next()
}
