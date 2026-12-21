// Monedero electrónico (saldo para comprar).
//
// - El saldo vive aquí (fuente única) en CENTAVOS enteros. Cada cambio genera un
//   WalletTransaction (libro de movimientos, solo se agrega) y Wallet.balanceCents
//   es la caché de ese libro, actualizada en la misma transacción.
// - El POS (usuario ADMIN/SUPER_ADMIN) consulta la tarjeta, cobra con NIP, reversa
//   y devuelve. El SUPER_ADMIN asigna saldo, define NIP y ve reportes.
// - Cada operación que mueve saldo es IDEMPOTENTE (idempotencyKey único).
// - Los errores usan 403/409/423 (no 401): el POS cierra sesión ante un 401.
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import prisma from './prisma.js';

const PIN_RE = /^\d{4}$/;
const MAX_PIN_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const MAX_AMOUNT_CENTS = 100_000_000_00; // $100,000,000.00

const toPesos = (cents) => Math.round(cents || 0) / 100;

class WalletError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function sendError(res, error, fallbackMessage) {
  if (error instanceof WalletError) {
    return res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
  }
  console.error(fallbackMessage, error);
  return res.status(500).json({ error: fallbackMessage });
}

/** Pesos (número) -> centavos enteros > 0. */
function parseAmountCents(value, { allowNegative = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) {
    throw new WalletError(400, 'INVALID_AMOUNT', 'El monto debe ser un número distinto de cero.', { field: 'amount' });
  }
  if (n < 0 && !allowNegative) {
    throw new WalletError(400, 'INVALID_AMOUNT', 'El monto debe ser mayor a cero.', { field: 'amount' });
  }
  const cents = Math.round(n * 100);
  if (cents === 0 || Math.abs(cents) > MAX_AMOUNT_CENTS) {
    throw new WalletError(400, 'INVALID_AMOUNT', 'El monto no es válido.', { field: 'amount' });
  }
  return cents;
}

function requirePin(pin) {
  if (!PIN_RE.test(String(pin ?? ''))) {
    throw new WalletError(400, 'INVALID_PIN_FORMAT', 'El NIP debe tener 4 dígitos.', { field: 'pin' });
  }
  return String(pin);
}

const normalizeCardCode = (code) => String(code ?? '').replace(/\D/g, '');

/** "Juan Pérez López" -> "Juan P." (el cajero confirma identidad sin ver el nombre completo). */
function maskName(name) {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1].charAt(0).toUpperCase()}.`;
}

async function generateCardCode() {
  for (let i = 0; i < 10; i++) {
    const code = crypto.randomInt(0, 1_000_000_000_000).toString().padStart(12, '0');
    const exists = await prisma.wallet.findUnique({ where: { cardCode: code }, select: { id: true } });
    if (!exists) return code;
  }
  throw new WalletError(500, 'CARD_CODE', 'No se pudo generar un código de tarjeta único.');
}

const referenceFor = (id) => `WAL-${String(id).padStart(6, '0')}`;

async function resolveBranchId(name) {
  const clean = String(name ?? '').trim();
  if (!clean) return null;
  const branch = await prisma.branch.findUnique({ where: { name: clean }, select: { id: true } });
  return branch?.id ?? null;
}

const walletSummary = (wallet) => ({
  id: wallet.id,
  cardCode: wallet.cardCode,
  balance: toPesos(wallet.balanceCents),
  hasPin: Boolean(wallet.pinHash),
  isActive: wallet.isActive,
  lockedUntil: wallet.pinLockedUntil && wallet.pinLockedUntil > new Date() ? wallet.pinLockedUntil : null,
  perChargeLimit: wallet.perChargeLimitCents == null ? null : toPesos(wallet.perChargeLimitCents),
  dailyLimit: wallet.dailyLimitCents == null ? null : toPesos(wallet.dailyLimitCents),
});

const transactionView = (t) => ({
  id: t.id,
  type: t.type,
  amount: toPesos(t.amountCents),
  balanceAfter: toPesos(t.balanceAfterCents),
  reference: t.reference,
  branch: t.branch?.name ?? null,
  cashierName: t.cashierName,
  saleFolio: t.saleFolio,
  note: t.note,
  createdAt: t.createdAt,
});

// ===========================================================================
// POS: consulta, cobro, reversa y devolución
// ===========================================================================

/** GET /wallets/by-card/:code — datos mínimos para que el cajero confirme. */
export const getWalletByCard = async (req, res) => {
  try {
    const code = normalizeCardCode(req.params.code);
    const wallet = code
      ? await prisma.wallet.findUnique({
          where: { cardCode: code },
          include: { user: { select: { id: true, name: true, isActive: true } } },
        })
      : null;
    if (!wallet) throw new WalletError(404, 'WALLET_NOT_FOUND', 'No se encontró un monedero con ese código.');
    const usable = wallet.isActive && wallet.user.isActive;
    return res.json({
      ownerName: maskName(wallet.user.name),
      balance: toPesos(wallet.balanceCents),
      hasPin: Boolean(wallet.pinHash),
      isActive: usable,
      lockedUntil: wallet.pinLockedUntil && wallet.pinLockedUntil > new Date() ? wallet.pinLockedUntil : null,
    });
  } catch (error) {
    return sendError(res, error, 'Error al consultar el monedero');
  }
};

/** Cobro ya aplicado con esa clave: se devuelve igual (no se descuenta de nuevo). */
async function chargeResponseFromExisting(existing, wallet, owner) {
  const reversed = await prisma.walletTransaction.findUnique({
    where: { idempotencyKey: `reverse:${existing.idempotencyKey?.replace(/^charge:/, '')}` },
    select: { id: true },
  });
  if (reversed) {
    throw new WalletError(409, 'CHARGE_REVERSED', 'Este cobro ya fue reversado. Genera un nuevo intento de cobro.');
  }
  return {
    duplicate: true,
    reference: existing.reference,
    amount: toPesos(-existing.amountCents),
    balance: toPesos(wallet.balanceCents),
    owner,
  };
}

/** POST /wallets/charge { cardCode, pin, amount, chargeId, branch, cashierName, saleFolio } */
export const chargeWallet = async (req, res) => {
  try {
    const { cardCode, pin, amount, chargeId, branch, cashierName, saleFolio } = req.body ?? {};
    const code = normalizeCardCode(cardCode);
    if (!code) throw new WalletError(400, 'INVALID_CARD', 'Falta el código de la tarjeta.', { field: 'cardCode' });
    requirePin(pin);
    const cents = parseAmountCents(amount);
    const key = String(chargeId ?? '').trim();
    if (key.length < 8 || key.length > 100) {
      throw new WalletError(400, 'INVALID_CHARGE_ID', 'chargeId es obligatorio (8 a 100 caracteres).', { field: 'chargeId' });
    }
    const idempotencyKey = `charge:${key}`;

    const wallet = await prisma.wallet.findUnique({
      where: { cardCode: code },
      include: { user: { select: { id: true, name: true, phone: true, isActive: true } } },
    });
    if (!wallet) throw new WalletError(404, 'WALLET_NOT_FOUND', 'No se encontró un monedero con ese código.');
    const owner = { userId: wallet.user.id, name: wallet.user.name, phone: wallet.user.phone ?? null };

    // Reintento del mismo cobro: devuelve el resultado anterior.
    const existing = await prisma.walletTransaction.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (existing.walletId !== wallet.id) {
        throw new WalletError(409, 'CHARGE_ID_IN_USE', 'El chargeId ya se usó con otro monedero.');
      }
      return res.json(await chargeResponseFromExisting(existing, wallet, owner));
    }

    if (!wallet.isActive || !wallet.user.isActive) {
      throw new WalletError(403, 'WALLET_INACTIVE', 'Este monedero está desactivado.');
    }
    if (!wallet.pinHash) {
      throw new WalletError(409, 'NO_PIN', 'Este monedero aún no tiene NIP. El cliente puede crearlo en la app, en "Mi monedero".');
    }
    const now = new Date();
    if (wallet.pinLockedUntil && wallet.pinLockedUntil > now) {
      const minutes = Math.ceil((wallet.pinLockedUntil.getTime() - now.getTime()) / 60000);
      throw new WalletError(423, 'WALLET_LOCKED', `Monedero bloqueado por NIP incorrecto. Intenta en ${minutes} min.`, {
        lockedUntil: wallet.pinLockedUntil,
      });
    }

    const pinOk = await bcrypt.compare(String(pin), wallet.pinHash);
    if (!pinOk) {
      const updated = await prisma.wallet.update({
        where: { id: wallet.id },
        data: { pinFailedAttempts: { increment: 1 } },
        select: { pinFailedAttempts: true },
      });
      if (updated.pinFailedAttempts >= MAX_PIN_ATTEMPTS) {
        const lockedUntil = new Date(now.getTime() + LOCK_MINUTES * 60000);
        await prisma.wallet.update({
          where: { id: wallet.id },
          data: { pinFailedAttempts: 0, pinLockedUntil: lockedUntil },
        });
        throw new WalletError(423, 'WALLET_LOCKED', `NIP incorrecto. Monedero bloqueado ${LOCK_MINUTES} minutos.`, { lockedUntil });
      }
      throw new WalletError(403, 'INVALID_PIN', 'NIP incorrecto.', {
        attemptsLeft: MAX_PIN_ATTEMPTS - updated.pinFailedAttempts,
      });
    }
    if (wallet.pinFailedAttempts > 0 || wallet.pinLockedUntil) {
      await prisma.wallet.update({ where: { id: wallet.id }, data: { pinFailedAttempts: 0, pinLockedUntil: null } });
    }

    // Límites opcionales (null = sin límite).
    if (wallet.perChargeLimitCents != null && cents > wallet.perChargeLimitCents) {
      throw new WalletError(409, 'LIMIT_EXCEEDED', `El cobro excede el límite por operación (${toPesos(wallet.perChargeLimitCents)}).`);
    }
    if (wallet.dailyLimitCents != null) {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const spentToday = await prisma.walletTransaction.aggregate({
        where: { walletId: wallet.id, type: 'SPEND', createdAt: { gte: startOfDay } },
        _sum: { amountCents: true },
      });
      const spent = Math.abs(spentToday._sum.amountCents ?? 0);
      if (spent + cents > wallet.dailyLimitCents) {
        throw new WalletError(409, 'LIMIT_EXCEEDED', 'El cobro excede el límite diario del monedero.');
      }
    }

    const branchId = await resolveBranchId(branch);
    let result;
    try {
      result = await prisma.$transaction(async (tx) => {
        // Descuento atómico: solo si hay saldo suficiente (nunca queda negativo).
        const debited = await tx.wallet.updateMany({
          where: { id: wallet.id, isActive: true, balanceCents: { gte: cents } },
          data: { balanceCents: { decrement: cents } },
        });
        if (debited.count === 0) {
          const current = await tx.wallet.findUnique({ where: { id: wallet.id }, select: { balanceCents: true } });
          throw new WalletError(409, 'INSUFFICIENT_FUNDS', 'Saldo insuficiente.', { balance: toPesos(current?.balanceCents) });
        }
        const after = await tx.wallet.findUnique({ where: { id: wallet.id }, select: { balanceCents: true } });
        const created = await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: 'SPEND',
            amountCents: -cents,
            balanceAfterCents: after.balanceCents,
            idempotencyKey,
            branchId,
            cashierName: cashierName ? String(cashierName).slice(0, 100) : null,
            saleFolio: saleFolio ? String(saleFolio).slice(0, 60) : null,
            createdBy: req.userId ?? null,
          },
        });
        const withRef = await tx.walletTransaction.update({
          where: { id: created.id },
          data: { reference: referenceFor(created.id) },
        });
        return { transaction: withRef, balanceCents: after.balanceCents };
      });
    } catch (error) {
      // Carrera con un reintento: la otra llamada ya aplicó el cobro.
      if (error?.code === 'P2002') {
        const again = await prisma.walletTransaction.findUnique({ where: { idempotencyKey } });
        if (again) {
          const fresh = await prisma.wallet.findUnique({ where: { id: wallet.id } });
          return res.json(await chargeResponseFromExisting(again, fresh, owner));
        }
      }
      throw error;
    }

    return res.status(201).json({
      duplicate: false,
      reference: result.transaction.reference,
      amount: toPesos(cents),
      balance: toPesos(result.balanceCents),
      owner,
    });
  } catch (error) {
    return sendError(res, error, 'Error al cobrar con monedero');
  }
};

/** Aplica un abono (reversa/devolución/asignación) de forma atómica e idempotente. */
async function creditWallet({ walletId, cents, type, idempotencyKey, relatedTransactionId, reference, req, note, branchId, cashierName, saleFolio }) {
  return prisma.$transaction(async (tx) => {
    await tx.wallet.update({ where: { id: walletId }, data: { balanceCents: { increment: cents } } });
    const after = await tx.wallet.findUnique({ where: { id: walletId }, select: { balanceCents: true } });
    const created = await tx.walletTransaction.create({
      data: {
        walletId,
        type,
        amountCents: cents,
        balanceAfterCents: after.balanceCents,
        idempotencyKey,
        relatedTransactionId: relatedTransactionId ?? null,
        reference: reference ?? null,
        branchId: branchId ?? null,
        cashierName: cashierName ? String(cashierName).slice(0, 100) : null,
        saleFolio: saleFolio ? String(saleFolio).slice(0, 60) : null,
        note: note ? String(note).slice(0, 200) : null,
        createdBy: req.userId ?? null,
      },
    });
    return { transaction: created, balanceCents: after.balanceCents };
  });
}

/** POST /wallets/reverse { chargeId, reason } — el cobro se hizo pero la venta no se guardó. */
export const reverseWalletCharge = async (req, res) => {
  try {
    const key = String(req.body?.chargeId ?? '').trim();
    if (!key) throw new WalletError(400, 'INVALID_CHARGE_ID', 'chargeId es obligatorio.', { field: 'chargeId' });
    const charge = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: `charge:${key}` } });
    if (!charge || charge.type !== 'SPEND') throw new WalletError(404, 'CHARGE_NOT_FOUND', 'No se encontró ese cobro.');

    const reverseKey = `reverse:${key}`;
    const existing = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: reverseKey } });
    if (existing) {
      return res.json({ duplicate: true, reference: existing.reference, balance: toPesos(existing.balanceAfterCents) });
    }
    const refunded = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: `refund:${charge.id}` }, select: { id: true } });
    if (refunded) throw new WalletError(409, 'ALREADY_REFUNDED', 'Este cobro ya fue devuelto.');

    try {
      const result = await creditWallet({
        walletId: charge.walletId,
        cents: -charge.amountCents,
        type: 'REVERSAL',
        idempotencyKey: reverseKey,
        relatedTransactionId: charge.id,
        reference: `${charge.reference}-R`,
        req,
        note: req.body?.reason || 'Reversa: la venta no se pudo guardar',
        branchId: charge.branchId,
        cashierName: charge.cashierName,
      });
      return res.status(201).json({ duplicate: false, reference: result.transaction.reference, balance: toPesos(result.balanceCents) });
    } catch (error) {
      if (error?.code === 'P2002') {
        const again = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: reverseKey } });
        if (again) return res.json({ duplicate: true, reference: again.reference, balance: toPesos(again.balanceAfterCents) });
      }
      throw error;
    }
  } catch (error) {
    return sendError(res, error, 'Error al reversar el cobro');
  }
};

/** POST /wallets/refund { reference, note, saleFolio } — devuelve el saldo al cancelar una venta. */
export const refundWalletCharge = async (req, res) => {
  try {
    const reference = String(req.body?.reference ?? '').trim().toUpperCase();
    if (!/^WAL-\d{6,}$/.test(reference)) {
      throw new WalletError(400, 'INVALID_REFERENCE', 'La referencia del monedero no es válida.', { field: 'reference' });
    }
    const charge = await prisma.walletTransaction.findUnique({ where: { reference } });
    if (!charge || charge.type !== 'SPEND') throw new WalletError(404, 'CHARGE_NOT_FOUND', 'No se encontró ese cobro.');

    const refundKey = `refund:${charge.id}`;
    const existing = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: refundKey } });
    if (existing) {
      return res.json({ duplicate: true, reference: existing.reference, balance: toPesos(existing.balanceAfterCents), amount: toPesos(existing.amountCents) });
    }
    const chargeKey = charge.idempotencyKey?.replace(/^charge:/, '');
    const reversed = chargeKey
      ? await prisma.walletTransaction.findUnique({ where: { idempotencyKey: `reverse:${chargeKey}` }, select: { id: true } })
      : null;
    if (reversed) throw new WalletError(409, 'ALREADY_REVERSED', 'Este cobro ya fue reversado.');

    try {
      const result = await creditWallet({
        walletId: charge.walletId,
        cents: -charge.amountCents,
        type: 'REFUND',
        idempotencyKey: refundKey,
        relatedTransactionId: charge.id,
        reference: `${reference}-D`,
        req,
        note: req.body?.note || 'Devolución por venta cancelada',
        branchId: await resolveBranchId(req.body?.branch),
        cashierName: req.body?.cashierName,
        saleFolio: req.body?.saleFolio,
      });
      return res.status(201).json({
        duplicate: false,
        reference: result.transaction.reference,
        balance: toPesos(result.balanceCents),
        amount: toPesos(result.transaction.amountCents),
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        const again = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: refundKey } });
        if (again) return res.json({ duplicate: true, reference: again.reference, balance: toPesos(again.balanceAfterCents), amount: toPesos(again.amountCents) });
      }
      throw error;
    }
  } catch (error) {
    return sendError(res, error, 'Error al devolver el saldo');
  }
};

// ===========================================================================
// CLIENTE: su propio monedero (tarjeta con código de barras y movimientos)
// ===========================================================================

/** GET /wallets/me — el usuario autenticado ve SU monedero (nunca el de otro). */
export const getMyWallet = async (req, res) => {
  try {
    const wallet = await prisma.wallet.findUnique({
      where: { userId: req.userId },
      include: { user: { select: { name: true } } },
    });
    if (!wallet) return res.json({ exists: false });
    return res.json({
      exists: true,
      ownerName: wallet.user.name,
      cardCode: wallet.cardCode,
      balance: toPesos(wallet.balanceCents),
      hasPin: Boolean(wallet.pinHash),
      isActive: wallet.isActive,
    });
  } catch (error) {
    return sendError(res, error, 'Error al obtener tu monedero');
  }
};

/** GET /wallets/me/transactions?page=&pageSize= — sin datos internos (cajero, folio). */
export const getMyWalletTransactions = async (req, res) => {
  try {
    const wallet = await prisma.wallet.findUnique({ where: { userId: req.userId }, select: { id: true } });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
    if (!wallet) return res.json({ data: [], pagination: { page, pageSize, total: 0, totalPages: 1 } });
    const [total, rows] = await Promise.all([
      prisma.walletTransaction.count({ where: { walletId: wallet.id } }),
      prisma.walletTransaction.findMany({
        where: { walletId: wallet.id },
        include: { branch: { select: { name: true } } },
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return res.json({
      data: rows.map((t) => ({
        id: t.id,
        type: t.type,
        amount: toPesos(t.amountCents),
        balanceAfter: toPesos(t.balanceAfterCents),
        reference: t.reference,
        branch: t.branch?.name ?? null,
        createdAt: t.createdAt,
      })),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    return sendError(res, error, 'Error al obtener tus movimientos');
  }
};

// ===========================================================================
// SUPER_ADMIN: saldo, NIP, listado, movimientos y reporte
// ===========================================================================

async function findOrCreateWallet(userId, { pinHash } = {}) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, isActive: true } });
  if (!user) throw new WalletError(404, 'USER_NOT_FOUND', 'No se encontró el usuario.', { field: 'userId' });
  const existing = await prisma.wallet.findUnique({ where: { userId } });
  if (existing) return existing;
  const cardCode = await generateCardCode();
  try {
    return await prisma.wallet.create({ data: { userId, cardCode, pinHash: pinHash ?? null } });
  } catch (error) {
    // Dos creaciones simultáneas del mismo usuario: gana la primera.
    if (error?.code === 'P2002') {
      const again = await prisma.wallet.findUnique({ where: { userId } });
      if (again) return again;
    }
    throw error;
  }
}

const parseUserId = (value) => {
  const id = Number.parseInt(value, 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new WalletError(400, 'INVALID_USER', 'El usuario no es válido.', { field: 'userId' });
  }
  return id;
};

/** POST /wallets/create { userId } — monedero en $0 para un usuario ya existente (idempotente). */
export const createWallet = async (req, res) => {
  try {
    const userId = parseUserId(req.body?.userId);
    const existing = await prisma.wallet.findUnique({ where: { userId }, select: { id: true } });
    const wallet = await findOrCreateWallet(userId);
    return res.status(existing ? 200 : 201).json({ created: !existing, wallet: walletSummary(wallet) });
  } catch (error) {
    return sendError(res, error, 'Error al crear el monedero');
  }
};

/** POST /wallets/assign { userId, amount, note, pin? } — amount negativo = ajuste a la baja. */
export const assignWalletBalance = async (req, res) => {
  try {
    const userId = parseUserId(req.body?.userId);
    const cents = parseAmountCents(req.body?.amount, { allowNegative: true });
    const note = req.body?.note ? String(req.body.note).slice(0, 200) : null;
    const pinHash = req.body?.pin !== undefined && req.body?.pin !== '' ? await bcrypt.hash(requirePin(req.body.pin), 10) : undefined;

    const wallet = await findOrCreateWallet(userId, { pinHash });
    if (pinHash && !wallet.pinHash) {
      await prisma.wallet.update({ where: { id: wallet.id }, data: { pinHash } });
    }

    const result = await prisma.$transaction(async (tx) => {
      if (cents < 0) {
        const debited = await tx.wallet.updateMany({
          where: { id: wallet.id, balanceCents: { gte: -cents } },
          data: { balanceCents: { decrement: -cents } },
        });
        if (debited.count === 0) throw new WalletError(409, 'INSUFFICIENT_FUNDS', 'El ajuste deja el saldo en negativo.');
      } else {
        await tx.wallet.update({ where: { id: wallet.id }, data: { balanceCents: { increment: cents } } });
      }
      const after = await tx.wallet.findUnique({ where: { id: wallet.id } });
      const created = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: cents < 0 ? 'ADJUST' : 'ASSIGN',
          amountCents: cents,
          balanceAfterCents: after.balanceCents,
          note,
          createdBy: req.userId ?? null,
        },
      });
      const withRef = await tx.walletTransaction.update({ where: { id: created.id }, data: { reference: `ASG-${String(created.id).padStart(6, '0')}` } });
      return { wallet: after, transaction: withRef };
    });

    return res.status(201).json({ wallet: walletSummary(result.wallet), transaction: transactionView(result.transaction) });
  } catch (error) {
    return sendError(res, error, 'Error al asignar saldo');
  }
};

/** PUT /wallets/:userId/pin { pin } — define o restablece el NIP (crea el monedero si falta). */
export const setWalletPin = async (req, res) => {
  try {
    const userId = parseUserId(req.params.userId);
    const pin = requirePin(req.body?.pin);
    const pinHash = await bcrypt.hash(pin, 10);
    const wallet = await findOrCreateWallet(userId, { pinHash });
    const updated = await prisma.wallet.update({
      where: { id: wallet.id },
      data: { pinHash, pinFailedAttempts: 0, pinLockedUntil: null },
    });
    return res.json({ wallet: walletSummary(updated) });
  } catch (error) {
    return sendError(res, error, 'Error al definir el NIP');
  }
};

/** PUT /wallets/:userId/active { isActive } */
export const setWalletActive = async (req, res) => {
  try {
    const userId = parseUserId(req.params.userId);
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) throw new WalletError(404, 'WALLET_NOT_FOUND', 'El usuario no tiene monedero.');
    const updated = await prisma.wallet.update({ where: { id: wallet.id }, data: { isActive: Boolean(req.body?.isActive) } });
    return res.json({ wallet: walletSummary(updated) });
  } catch (error) {
    return sendError(res, error, 'Error al actualizar el monedero');
  }
};

/** GET /wallets?search=&page=&pageSize= — usuarios (clientes) con o sin monedero. */
export const listWallets = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 10));
    const search = String(req.query.search ?? '').trim();
    const where = {
      OR: [{ role: 'CLIENTE' }, { wallet: { isNot: null } }],
      isActive: true,
      ...(search
        ? {
            AND: [
              {
                OR: [
                  { name: { contains: search, mode: 'insensitive' } },
                  { email: { contains: search, mode: 'insensitive' } },
                  { phone: { contains: search } },
                  { wallet: { is: { cardCode: { contains: search.replace(/\D/g, '') || '__none__' } } } },
                ],
              },
            ],
          }
        : {}),
    };
    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: { id: true, name: true, email: true, phone: true, wallet: true },
        orderBy: { name: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return res.json({
      data: users.map((u) => ({
        userId: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        wallet: u.wallet ? walletSummary(u.wallet) : null,
      })),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    return sendError(res, error, 'Error al listar monederos');
  }
};

/** GET /wallets/:userId/transactions?page=&pageSize= */
export const getWalletTransactions = async (req, res) => {
  try {
    const userId = parseUserId(req.params.userId);
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) return res.json({ wallet: null, data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 } });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
    const [total, rows] = await Promise.all([
      prisma.walletTransaction.count({ where: { walletId: wallet.id } }),
      prisma.walletTransaction.findMany({
        where: { walletId: wallet.id },
        include: { branch: { select: { name: true } } },
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return res.json({
      wallet: walletSummary(wallet),
      data: rows.map(transactionView),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    return sendError(res, error, 'Error al obtener los movimientos');
  }
};

/** GET /wallets/report/summary — saldo pendiente (pasivo) y totales por tipo. */
export const getWalletReport = async (_req, res) => {
  try {
    const [balance, wallets, withBalance, byType] = await Promise.all([
      prisma.wallet.aggregate({ _sum: { balanceCents: true } }),
      prisma.wallet.count(),
      prisma.wallet.count({ where: { balanceCents: { gt: 0 } } }),
      prisma.walletTransaction.groupBy({ by: ['type'], _sum: { amountCents: true }, _count: { _all: true } }),
    ]);
    const sums = Object.fromEntries(byType.map((r) => [r.type, { total: toPesos(r._sum.amountCents), count: r._count._all }]));
    return res.json({
      outstandingBalance: toPesos(balance._sum.balanceCents),
      wallets,
      walletsWithBalance: withBalance,
      assigned: sums.ASSIGN ?? { total: 0, count: 0 },
      spent: sums.SPEND ? { total: Math.abs(sums.SPEND.total), count: sums.SPEND.count } : { total: 0, count: 0 },
      refunded: sums.REFUND ?? { total: 0, count: 0 },
      reversed: sums.REVERSAL ?? { total: 0, count: 0 },
      adjusted: sums.ADJUST ?? { total: 0, count: 0 },
    });
  } catch (error) {
    return sendError(res, error, 'Error al generar el reporte de monederos');
  }
};

// ===========================================================================
// POS: consulta de monederos (módulo "Monedero electrónico")
// ===========================================================================

/** Los monederos del personal (ADMIN / SUPER_ADMIN) no muestran saldo ni movimientos. */
const STAFF_ROLES = ['ADMIN', 'SUPER_ADMIN'];
const isStaffRole = (role) => STAFF_ROLES.includes(role);

/**
 * GET /wallets/pos/list?search=&page=&pageSize=&withBalance=1
 *
 * Lista paginada de quienes tienen monedero con su saldo. Si el dueño es ADMIN o
 * SUPER_ADMIN la fila se marca `restricted` y NO incluye saldo. Los totales del
 * encabezado tampoco cuentan esos monederos.
 */
export const listWalletsForPos = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
    const search = String(req.query.search ?? '').trim();
    const withBalance = ['1', 'true'].includes(String(req.query.withBalance ?? ''));
    const digits = search.replace(/\D/g, '');

    const where = {
      wallet: {
        is: {
          ...(withBalance ? { balanceCents: { gt: 0 } } : {}),
        },
      },
      // Con el filtro "con saldo" el personal queda fuera: no se debe deducir su saldo.
      ...(withBalance ? { role: { notIn: STAFF_ROLES } } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
            ],
          }
        : {}),
    };

    const [total, users, totals, withBalanceCount] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          phone: true,
          role: true,
          wallet: {
            select: { id: true, cardCode: true, balanceCents: true, isActive: true, pinHash: true },
          },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.wallet.aggregate({
        where: { user: { role: { notIn: STAFF_ROLES } } },
        _sum: { balanceCents: true },
        _count: { _all: true },
      }),
      prisma.wallet.count({
        where: { balanceCents: { gt: 0 }, user: { role: { notIn: STAFF_ROLES } } },
      }),
    ]);

    // Último movimiento de las cuentas de esta página (una sola consulta).
    const walletIds = users.filter((u) => u.wallet && !isStaffRole(u.role)).map((u) => u.wallet.id);
    const lastMoves = walletIds.length
      ? await prisma.walletTransaction.groupBy({
          by: ['walletId'],
          where: { walletId: { in: walletIds } },
          _max: { createdAt: true },
        })
      : [];
    const lastByWallet = new Map(lastMoves.map((m) => [m.walletId, m._max.createdAt]));

    return res.json({
      summary: {
        wallets: totals._count._all,
        withBalance: withBalanceCount,
        totalBalance: toPesos(totals._sum.balanceCents),
      },
      data: users.map((u) => {
        const restricted = isStaffRole(u.role);
        return {
          userId: u.id,
          name: u.name,
          phone: u.phone,
          restricted,
          // Solo se expone el final de la tarjeta para identificarla.
          cardLast4: u.wallet.cardCode.slice(-4),
          isActive: u.wallet.isActive,
          hasPin: Boolean(u.wallet.pinHash),
          balance: restricted ? null : toPesos(u.wallet.balanceCents),
          lastMovementAt: restricted ? null : (lastByWallet.get(u.wallet.id) ?? null),
        };
      }),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    return sendError(res, error, 'Error al listar los monederos');
  }
};

/**
 * GET /wallets/pos/:userId/movements?days=30&page=&pageSize=
 *
 * Movimientos recientes de un monedero. Por defecto solo los últimos 30 días
 * (máximo 90) para no cargar todo el historial. Responde 403 si el dueño es
 * ADMIN o SUPER_ADMIN.
 */
export const getWalletMovementsForPos = async (req, res) => {
  try {
    const userId = parseUserId(req.params.userId);
    const days = Math.min(90, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 15));

    const owner = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, wallet: { select: { id: true, balanceCents: true } } },
    });
    if (!owner?.wallet) throw new WalletError(404, 'WALLET_NOT_FOUND', 'Este usuario no tiene monedero.');
    if (isStaffRole(owner.role)) {
      throw new WalletError(403, 'WALLET_RESTRICTED', 'Los movimientos de este monedero no están disponibles.');
    }

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const where = { walletId: owner.wallet.id, createdAt: { gte: since } };
    const [total, rows] = await Promise.all([
      prisma.walletTransaction.count({ where }),
      prisma.walletTransaction.findMany({
        where,
        include: { branch: { select: { name: true } } },
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return res.json({
      balance: toPesos(owner.wallet.balanceCents),
      periodDays: days,
      since,
      data: rows.map(transactionView),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    return sendError(res, error, 'Error al obtener los movimientos');
  }
};

// ===========================================================================
// CLIENTE: crear o cambiar su propio NIP
// ===========================================================================

/** NIPs fáciles de adivinar: todos iguales (1111) o consecutivos (1234, 4321). */
function isWeakPin(pin) {
  if (/^(\d)\1{3}$/.test(pin)) return true;
  const d = pin.split('').map(Number);
  const steps = d.slice(1).map((n, i) => n - d[i]);
  return steps.every((s) => s === 1) || steps.every((s) => s === -1);
}

/**
 * PUT /wallets/me/pin { newPin, currentPin?, password? }
 *
 * - Si el monedero YA tiene NIP: se pide el NIP actual. Los intentos fallidos
 *   cuentan igual que en caja (5 errores → bloqueo de 15 minutos).
 * - Si aún NO tiene NIP: se pide la contraseña de la cuenta, para que una sesión
 *   abierta y olvidada no baste para definirlo.
 * Errores con 403/409/423 (nunca 401: el cliente cerraría la sesión).
 */
export const setMyWalletPin = async (req, res) => {
  try {
    const newPin = requirePin(req.body?.newPin);
    if (isWeakPin(newPin)) {
      throw new WalletError(400, 'WEAK_PIN', 'Elige un NIP menos obvio (no 1111 ni 1234).', { field: 'newPin' });
    }

    const wallet = await prisma.wallet.findUnique({ where: { userId: req.userId } });
    if (!wallet) throw new WalletError(404, 'WALLET_NOT_FOUND', 'Aún no tienes monedero.');
    if (!wallet.isActive) throw new WalletError(403, 'WALLET_INACTIVE', 'Tu monedero está desactivado. Consulta en caja.');

    const now = new Date();
    if (wallet.pinHash) {
      if (wallet.pinLockedUntil && wallet.pinLockedUntil > now) {
        const minutes = Math.ceil((wallet.pinLockedUntil.getTime() - now.getTime()) / 60000);
        throw new WalletError(423, 'WALLET_LOCKED', `Demasiados intentos. Intenta en ${minutes} min.`, {
          lockedUntil: wallet.pinLockedUntil,
        });
      }
      const currentPin = String(req.body?.currentPin ?? '');
      if (!PIN_RE.test(currentPin)) {
        throw new WalletError(400, 'INVALID_PIN_FORMAT', 'Escribe tu NIP actual de 4 dígitos.', { field: 'currentPin' });
      }
      const ok = await bcrypt.compare(currentPin, wallet.pinHash);
      if (!ok) {
        const updated = await prisma.wallet.update({
          where: { id: wallet.id },
          data: { pinFailedAttempts: { increment: 1 } },
          select: { pinFailedAttempts: true },
        });
        if (updated.pinFailedAttempts >= MAX_PIN_ATTEMPTS) {
          const lockedUntil = new Date(now.getTime() + LOCK_MINUTES * 60000);
          await prisma.wallet.update({ where: { id: wallet.id }, data: { pinFailedAttempts: 0, pinLockedUntil: lockedUntil } });
          throw new WalletError(423, 'WALLET_LOCKED', `NIP incorrecto. Monedero bloqueado ${LOCK_MINUTES} minutos.`, { lockedUntil });
        }
        throw new WalletError(403, 'INVALID_PIN', 'El NIP actual no es correcto.', {
          field: 'currentPin',
          attemptsLeft: MAX_PIN_ATTEMPTS - updated.pinFailedAttempts,
        });
      }
      if (await bcrypt.compare(newPin, wallet.pinHash)) {
        throw new WalletError(400, 'SAME_PIN', 'El nuevo NIP debe ser distinto al actual.', { field: 'newPin' });
      }
    } else {
      const password = String(req.body?.password ?? '');
      if (!password) {
        throw new WalletError(400, 'PASSWORD_REQUIRED', 'Escribe la contraseña de tu cuenta.', { field: 'password' });
      }
      const user = await prisma.user.findUnique({ where: { id: req.userId }, select: { password: true } });
      const ok = user?.password ? await bcrypt.compare(password, user.password) : false;
      if (!ok) {
        throw new WalletError(403, 'INVALID_PASSWORD', 'La contraseña no es correcta.', { field: 'password' });
      }
    }

    const pinHash = await bcrypt.hash(newPin, 10);
    await prisma.wallet.update({
      where: { id: wallet.id },
      data: { pinHash, pinFailedAttempts: 0, pinLockedUntil: null },
    });
    return res.json({ ok: true, created: !wallet.pinHash });
  } catch (error) {
    return sendError(res, error, 'Error al guardar tu NIP');
  }
};
