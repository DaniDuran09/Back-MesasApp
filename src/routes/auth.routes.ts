import { Router } from 'express';
import { registerBusiness, login } from '../controllers/auth.controller';
import { authenticate, requireAdmin } from '../middlewares/auth.middleware';

const router = Router();

router.post('/register', registerBusiness);
router.post('/login', login);

// Rutas de ejemplo protegidas
router.get('/me', authenticate, (req, res) => {
  // `req.user` fue inyectado por el middleware `authenticate`
  res.json({ message: 'Ruta protegida, hola!', user: (req as any).user });
});

router.get('/admin-only', authenticate, requireAdmin, (req, res) => {
  res.json({ message: 'Bienvenido, administrador.' });
});

export default router;
