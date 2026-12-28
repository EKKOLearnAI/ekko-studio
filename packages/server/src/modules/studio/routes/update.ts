import Router from '@koa/router'
import { requireSuperAdmin } from '../public/auth'
import * as ctrl from '../controllers/update'

export const updateRoutes = new Router()
updateRoutes.post('/api/studio/update', requireSuperAdmin, ctrl.handleUpdate)
