import Router from '@koa/router'
import * as ctrl from '../controllers/device-sessions'

export const deviceSessionRoutes = new Router()
deviceSessionRoutes.post('/api/desktop/device-sessions', ctrl.requestDeviceSessions)
