import express from 'express';
import {
  getWalletByCard,
  chargeWallet,
  reverseWalletCharge,
  refundWalletCharge,
  assignWalletBalance,
  setWalletPin,
  setWalletActive,
  listWallets,
  getWalletTransactions,
  getWalletReport,
} from '../controllers/walletController.js';
import { authenticate, requireAdmin, requireSuperAdmin } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticate);

// --- POS (ADMIN o SUPER_ADMIN): consulta, cobro, reversa y devolución ---
router.get('/by-card/:code', requireAdmin, getWalletByCard);
router.post('/charge', requireAdmin, chargeWallet);
router.post('/reverse', requireAdmin, reverseWalletCharge);
router.post('/refund', requireAdmin, refundWalletCharge);

// --- SUPER_ADMIN: saldo, NIP, listado y reportes ---
// (rutas fijas antes de las que llevan :userId)
router.get('/report/summary', requireSuperAdmin, getWalletReport);
router.post('/assign', requireSuperAdmin, assignWalletBalance);
router.get('/', requireSuperAdmin, listWallets);
router.put('/:userId/pin', requireSuperAdmin, setWalletPin);
router.put('/:userId/active', requireSuperAdmin, setWalletActive);
router.get('/:userId/transactions', requireSuperAdmin, getWalletTransactions);

export default router;
