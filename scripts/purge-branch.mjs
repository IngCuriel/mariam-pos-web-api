// Elimina TODO lo relacionado con una sucursal (limpieza de datos de prueba).
//
// Qué borra de la sucursal indicada:
//   ventas y sus renglones, pedidos (ítems, historial y notificaciones del pedido),
//   movimientos de cajero, categorías, productos (presentaciones, inventario, imágenes,
//   tramos de precio, componentes de kits) y, salvo --keep-branch, la sucursal misma
//   (con sus asignaciones de usuarios y tipos de entrega).
// Qué NO borra: usuarios, la configuración de Efectivo Express y las imágenes de Cloudinary.
//
// Uso:
//   DATABASE_URL="postgresql://..." node scripts/purge-branch.mjs --list
//   DATABASE_URL="postgresql://..." node scripts/purge-branch.mjs --branch "Nombre"      (simulación)
//   DATABASE_URL="postgresql://..." node scripts/purge-branch.mjs --branch "Nombre" \
//       --execute --confirm "Nombre" --i-have-a-backup
//
// Opciones:
//   --branch "Nombre" | --branch-id N   Sucursal a limpiar (nombre exacto).
//   --keep-branch                       Borra sus datos pero conserva la sucursal.
//   --execute                           Borra de verdad. Sin esto solo simula.
//   --confirm "Nombre"                  Debe coincidir exactamente con el nombre de la sucursal.
//   --i-have-a-backup                   Confirma que ya exportaste un respaldo de la base.
//
// Seguridad: la URL de la base se toma SOLO de la variable de entorno DATABASE_URL (no del
// archivo .env), se muestra el servidor antes de actuar y todo se ejecuta en UNA transacción:
// si algo falla, no se borra nada.

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const getValue = (name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
};

const MAX_IN_LIST = 30000; // límite de parámetros de Postgres (32767) con margen

function fail(message) {
  console.error(`\n❌ ${message}`);
  process.exit(1);
}

function describeDatabase(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return null;
  }
}

if (!process.env.DATABASE_URL) {
  fail(
    'DATABASE_URL no está definida. Pásala explícitamente en el comando para evitar tocar una base por accidente:\n' +
      '   DATABASE_URL="postgresql://..." node scripts/purge-branch.mjs --list'
  );
}

const databaseLabel = describeDatabase(process.env.DATABASE_URL);
if (!databaseLabel) fail('DATABASE_URL no es una URL válida.');

// Se importa después de validar DATABASE_URL para que Prisma nunca cargue un .env por su cuenta.
const { PrismaClient } = await import('@prisma/client');
const prisma = new PrismaClient();

const inList = (ids) => (ids.length ? { in: ids } : { in: [-1] });

function assertListSize(label, ids) {
  if (ids.length > MAX_IN_LIST) {
    throw new Error(`Demasiados registros en "${label}" (${ids.length}). Divide la limpieza en pasos.`);
  }
}

/** Reúne todo lo que depende de la sucursal. Se usa para la simulación y para borrar. */
async function collect(db, branchId) {
  const categoryIds = (await db.category.findMany({ where: { branchId }, select: { id: true } })).map(
    (c) => c.id
  );

  // Productos de la sucursal + productos que viven en categorías de la sucursal.
  const products = await db.product.findMany({
    where: {
      OR: [{ branchId }, ...(categoryIds.length ? [{ categoryId: { in: categoryIds } }] : [])],
    },
    select: { id: true, name: true, branchId: true },
  });
  const productIds = products.map((p) => p.id);
  assertListSize('productos', productIds);

  // Productos de OTRA sucursal dentro de categorías de esta: no se pueden borrar sin dañarla.
  const foreignProducts = products.filter((p) => p.branchId != null && p.branchId !== branchId);

  const presentations = await db.productPresentation.findMany({
    where: { OR: [{ branchId }, { productId: inList(productIds) }] },
    select: { id: true, productId: true },
  });
  const presentationIds = presentations.map((p) => p.id);
  assertListSize('presentaciones', presentationIds);
  const productIdSet = new Set(productIds);
  const presentationsOnOtherProducts = presentations.filter((p) => !productIdSet.has(p.productId)).length;

  const kitItemWhere = {
    OR: [
      { kitId: inList(productIds) },
      { productId: inList(productIds) },
      { presentationId: inList(presentationIds) },
    ],
  };
  const kitItemsOfOtherKits = await db.kitItem.count({
    where: { AND: [kitItemWhere, { kitId: { notIn: productIds.length ? productIds : [-1] } }] },
  });

  const orderIds = (await db.order.findMany({ where: { branchId }, select: { id: true } })).map((o) => o.id);
  assertListSize('pedidos', orderIds);

  const counts = {
    ventas: await db.sale.count({ where: { branchId } }),
    renglonesDeVenta: await db.saleDetail.count({ where: { sale: { branchId } } }),
    pedidos: orderIds.length,
    itemsDePedido: await db.orderItem.count({ where: { order: { branchId } } }),
    historialDePedidos: await db.orderStatusHistory.count({ where: { order: { branchId } } }),
    notificacionesDePedidos: await db.notification.count({
      where: { type: 'order', entityId: inList(orderIds) },
    }),
    movimientosDeCajero: await db.cashierTransaction.count({ where: { branchId } }),
    categorias: categoryIds.length,
    productos: productIds.length,
    presentaciones: presentationIds.length,
    inventarios: await db.inventory.count({ where: { OR: [{ branchId }, { productId: inList(productIds) }] } }),
    imagenesDeProducto: await db.productImage.count({ where: { productId: inList(productIds) } }),
    tramosDePrecio: await db.productPriceTier.count({ where: { productId: inList(productIds) } }),
    componentesDeKit: await db.kitItem.count({ where: kitItemWhere }),
    usuariosAsignados: await db.userBranch.count({ where: { branchId } }),
    tiposDeEntrega: await db.branchDeliveryType.count({ where: { branchId } }),
  };

  return {
    ids: { categoryIds, productIds, presentationIds, orderIds },
    kitItemWhere,
    counts,
    blockers: foreignProducts.map(
      (p) => `El producto "${p.name}" (id ${p.id}) es de otra sucursal pero está en una categoría de esta.`
    ),
    warnings: [
      presentationsOnOtherProducts > 0 &&
        `${presentationsOnOtherProducts} presentación(es) de esta sucursal pertenecen a productos de otras sucursales.`,
      kitItemsOfOtherKits > 0 &&
        `${kitItemsOfOtherKits} componente(s) de kits de otras sucursales usan productos o presentaciones de esta y se quitarán de esos kits.`,
    ].filter(Boolean),
  };
}

function printCounts(counts) {
  const width = Math.max(...Object.keys(counts).map((k) => k.length));
  for (const [key, value] of Object.entries(counts)) {
    console.log(`   ${key.padEnd(width)}  ${String(value).padStart(7)}`);
  }
}

async function listBranches() {
  const branches = await prisma.branch.findMany({
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      isActive: true,
      _count: {
        select: {
          products: true,
          categories: true,
          sales: true,
          orders: true,
          cashierTransactions: true,
        },
      },
    },
  });
  console.log('\nSucursales:\n');
  console.log('   id  activa  productos  categorías  ventas  pedidos  cajero  nombre');
  for (const b of branches) {
    const c = b._count;
    console.log(
      `${String(b.id).padStart(5)}  ${(b.isActive ? 'sí' : 'no').padEnd(6)}  ${String(c.products).padStart(9)}  ` +
        `${String(c.categories).padStart(10)}  ${String(c.sales).padStart(6)}  ${String(c.orders).padStart(7)}  ` +
        `${String(c.cashierTransactions).padStart(6)}  ${b.name}`
    );
  }
}

async function findBranch() {
  const idValue = getValue('--branch-id');
  const nameValue = getValue('--branch');
  if (!idValue && !nameValue) {
    fail('Indica la sucursal con --branch "Nombre" o --branch-id N (usa --list para verlas).');
  }

  if (idValue) {
    const id = Number.parseInt(idValue, 10);
    if (!Number.isInteger(id)) fail('--branch-id debe ser un número.');
    const branch = await prisma.branch.findUnique({ where: { id } });
    if (!branch) fail(`No existe una sucursal con id ${id}.`);
    return branch;
  }

  const branch = await prisma.branch.findUnique({ where: { name: nameValue } });
  if (!branch) {
    const similar = await prisma.branch.findMany({
      where: { name: { contains: nameValue.slice(0, 4), mode: 'insensitive' } },
      select: { id: true, name: true },
      take: 5,
    });
    const hint = similar.length
      ? `\n   ¿Quisiste decir: ${similar.map((s) => `"${s.name}" (id ${s.id})`).join(', ')}?`
      : '';
    fail(`No existe una sucursal llamada "${nameValue}" (el nombre debe ser exacto).${hint}`);
  }
  return branch;
}

async function purge(branch, keepBranch) {
  const branchId = branch.id;

  return prisma.$transaction(
    async (tx) => {
      // Se vuelve a reunir DENTRO de la transacción para borrar exactamente lo que se ve ahora.
      const plan = await collect(tx, branchId);
      if (plan.blockers.length > 0) {
        throw new Error(`Hay datos que impiden la limpieza:\n   - ${plan.blockers.join('\n   - ')}`);
      }
      const { categoryIds, productIds, presentationIds, orderIds } = plan.ids;
      const deleted = {};
      const run = async (label, operation) => {
        deleted[label] = (await operation).count;
      };

      // Orden: de las hojas hacia la raíz, para respetar las llaves foráneas.
      await run(
        'notificacionesDePedidos',
        tx.notification.deleteMany({ where: { type: 'order', entityId: inList(orderIds) } })
      );
      await run('historialDePedidos', tx.orderStatusHistory.deleteMany({ where: { order: { branchId } } }));
      await run('itemsDePedido', tx.orderItem.deleteMany({ where: { order: { branchId } } }));
      await run('pedidos', tx.order.deleteMany({ where: { branchId } }));
      await run('renglonesDeVenta', tx.saleDetail.deleteMany({ where: { sale: { branchId } } }));
      await run('ventas', tx.sale.deleteMany({ where: { branchId } }));
      await run('movimientosDeCajero', tx.cashierTransaction.deleteMany({ where: { branchId } }));
      await run('componentesDeKit', tx.kitItem.deleteMany({ where: plan.kitItemWhere }));
      await run('imagenesDeProducto', tx.productImage.deleteMany({ where: { productId: inList(productIds) } }));
      await run('tramosDePrecio', tx.productPriceTier.deleteMany({ where: { productId: inList(productIds) } }));
      await run(
        'inventarios',
        tx.inventory.deleteMany({ where: { OR: [{ branchId }, { productId: inList(productIds) }] } })
      );
      await run('presentaciones', tx.productPresentation.deleteMany({ where: { id: inList(presentationIds) } }));
      await run('productos', tx.product.deleteMany({ where: { id: inList(productIds) } }));
      await run('categorias', tx.category.deleteMany({ where: { id: inList(categoryIds) } }));

      if (!keepBranch) {
        await run('usuariosAsignados', tx.userBranch.deleteMany({ where: { branchId } }));
        await run('tiposDeEntrega', tx.branchDeliveryType.deleteMany({ where: { branchId } }));
        await run('sucursal', tx.branch.deleteMany({ where: { id: branchId } }));
      }

      // Verificación final: si queda algo, se revierte TODO.
      const leftovers = {
        ventas: await tx.sale.count({ where: { branchId } }),
        pedidos: await tx.order.count({ where: { branchId } }),
        movimientosDeCajero: await tx.cashierTransaction.count({ where: { branchId } }),
        categorias: await tx.category.count({ where: { branchId } }),
        productos: await tx.product.count({ where: { OR: [{ branchId }, { id: inList(productIds) }] } }),
        presentaciones: await tx.productPresentation.count({ where: { branchId } }),
        inventarios: await tx.inventory.count({ where: { branchId } }),
      };
      const remaining = Object.entries(leftovers).filter(([, count]) => count > 0);
      if (remaining.length > 0) {
        throw new Error(
          `Verificación fallida, se revierte todo. Quedaron: ${remaining.map(([k, v]) => `${k}=${v}`).join(', ')}`
        );
      }

      return deleted;
    },
    { timeout: 300000, maxWait: 30000 }
  );
}

async function main() {
  console.log(`\nBase de datos: ${databaseLabel}`);

  if (hasFlag('--list')) {
    await listBranches();
    return;
  }

  const branch = await findBranch();
  const keepBranch = hasFlag('--keep-branch');
  const plan = await collect(prisma, branch.id);

  console.log(`Sucursal: "${branch.name}" (id ${branch.id})${branch.isActive ? '' : ' [inactiva]'}`);
  console.log(`\nSe eliminará${keepBranch ? ' (conservando la sucursal)' : ' (incluida la sucursal)'}:\n`);
  printCounts(plan.counts);

  if (plan.warnings.length > 0) {
    console.log('\n⚠️  Avisos:');
    plan.warnings.forEach((w) => console.log(`   - ${w}`));
  }
  if (plan.blockers.length > 0) {
    console.log('\n⛔ Bloqueos (resuélvelos antes de ejecutar):');
    plan.blockers.forEach((b) => console.log(`   - ${b}`));
  }

  if (!hasFlag('--execute')) {
    console.log('\n🔎 SIMULACIÓN: no se borró nada.');
    console.log(
      `   Para ejecutar: --branch "${branch.name}" --execute --confirm "${branch.name}" --i-have-a-backup`
    );
    return;
  }

  if (plan.blockers.length > 0) fail('Hay bloqueos. No se borró nada.');
  if (getValue('--confirm') !== branch.name) {
    fail(`Confirmación incorrecta. Debes pasar --confirm "${branch.name}" (nombre exacto).`);
  }
  if (!hasFlag('--i-have-a-backup')) {
    fail(
      'Falta --i-have-a-backup. Exporta antes un respaldo de la base (Render → tu base → Recovery → Create export).'
    );
  }

  console.log('\n🗑️  Ejecutando en una sola transacción...');
  const deleted = await purge(branch, keepBranch);
  console.log('\n✅ Limpieza completada. Registros eliminados:\n');
  printCounts(deleted);
  console.log('\nNota: las imágenes en Cloudinary no se borran.');
}

main()
  .catch((error) => {
    console.error(`\n❌ ${error.message}`);
    console.error('No se borró nada (la transacción se revirtió).');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
