import { Router } from 'express';
import tenantRoutes from '../modules/tenant/tenantRoutes';
import auditRoutes from '../modules/audit/auditRoutes';
import healthRoutes from '../modules/health/healthRoutes';

const router = Router();

router.use('/tenants', tenantRoutes);
router.use('/audit', auditRoutes);
router.use('/health', healthRoutes);
router.use('/metrics', healthRoutes); // Alias — same router handles both

export default router;
