import { Router } from 'express';
import { DealController } from '../controllers/deal.controller.js';
import { authenticate, requireAdmin } from '../middlewares/auth.middleware.js';
import { cacheResponse } from '../middlewares/cache.middleware.js';

const router = Router();

// Storefront: live deals only.
router.get('/', cacheResponse(300), DealController.listPublic);

// Admin management.
router.get('/admin', authenticate, requireAdmin, DealController.listAdmin);
router.post('/', authenticate, requireAdmin, DealController.create);
router.put('/:id', authenticate, requireAdmin, DealController.update);
router.patch('/:id/status', authenticate, requireAdmin, DealController.setStatus);
router.delete('/:id', authenticate, requireAdmin, DealController.remove);

export default router;
