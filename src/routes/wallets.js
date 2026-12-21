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
  createWallet,
  getMyWallet,
  getMyWalletTransactions,
  listWalletsForPos,
  getWalletMovementsForPos,
  setMyWalletPin,
} from '../controllers/walletController.js';
import { authenticate, requireAdmin, requireSuperAdmin } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticate);

// --- CLIENTE (cualquier usuario autenticado): su propio monedero ---
// (antes de las rutas con :userId, para que "me" no se interprete como un id)
router.get('/me', getMyWallet);
router.get('/me/transactions', getMyWalletTransactions);
router.put('/me/pin', setMyWalletPin);

// --- POS (ADMIN o SUPER_ADMIN): consulta, cobro, reversa y devolución ---
router.get('/by-card/:code', requireAdmin, getWalletByCard);
router.post('/charge', requireAdmin, chargeWallet);
router.post('/reverse', requireAdmin, reverseWalletCharge);
router.post('/refund', requireAdmin, refundWalletCharge);

// --- POS (ADMIN o SUPER_ADMIN): consulta de monederos (solo lectura) ---
// Los monederos del personal (ADMIN/SUPER_ADMIN) no exponen saldo ni movimientos.
router.get('/pos/list', requireAdmin, listWalletsForPos);
router.get('/pos/:userId/movements', requireAdmin, getWalletMovementsForPos);

// --- SUPER_ADMIN: saldo, NIP, listado y reportes ---
// (rutas fijas antes de las que llevan :userId)
router.get('/report/summary', requireSuperAdmin, getWalletReport);
router.post('/create', requireSuperAdmin, createWallet);
router.post('/assign', requireSuperAdmin, assignWalletBalance);
router.get('/', requireSuperAdmin, listWallets);
router.put('/:userId/pin', requireSuperAdmin, setWalletPin);
router.put('/:userId/active', requireSuperAdmin, setWalletActive);
router.get('/:userId/transactions', requireSuperAdmin, getWalletTransactions);

export default router;
