-- =====================================================================
-- Limpieza única de producción: elimina las sucursales de prueba con TODO
-- lo relacionado y conserva solo "Mini Super Curiel" (5) y "Papeleria Curiel" (6).
--
-- Se eliminan: 9 "Sucursal Principal", 10 "Novedades", 11 "Sucursal Default",
--              12 "Sucursal Etla"
-- Con: ventas y renglones, pedidos (ítems, historial y notificaciones del pedido),
--      movimientos de cajero, categorías, productos (presentaciones, inventario,
--      imágenes, tramos de precio, componentes de kits), asignaciones de usuarios
--      y tipos de entrega.
-- NO se eliminan: usuarios, Efectivo Express, imágenes en Cloudinary.
--
-- RESCATE (antes de borrar): la sincronización del POS sobrescribe la sucursal de
-- una categoría con la del último POS que la envió, así que hay categorías marcadas
-- como "de prueba" que en realidad tienen productos buenos. Antes de borrar:
--   a) Una categoría de prueba con productos de UNA sola sucursal que se conserva
--      se reasigna a esa sucursal (no se borra; solo se borran sus productos de prueba).
--   b) Presentaciones e inventarios de productos que se conservan, pero marcados con
--      una sucursal de prueba, se reasignan a la sucursal de su producto. Si ya existe
--      la misma presentación en esa sucursal, se borra el duplicado.
--
-- CÓMO USARLO
--   1. Respaldo: Render -> tu base -> Recovery -> Create export.
--   2. Ejecuta el script TAL CUAL (dry_run = true). Es una SIMULACIÓN: muestra
--      qué rescataría y cuántos registros borraría, y al final se revierte con el
--      mensaje "SIMULACION". Ese "error" es esperado: no se cambió nada.
--   3. Si los conteos te parecen correctos, cambia dry_run a false y ejecútalo
--      otra vez. Esa ejecución sí aplica los cambios.
--
-- SEGURIDAD
--   - Todo corre en un solo bloque: si algo falla, no se cambia NADA.
--   - Comprueba que los ids y nombres de las 6 sucursales sean exactamente los
--     esperados (si apuntas a otra base, se detiene).
--   - Se detiene si queda algo ambiguo (p. ej. una categoría con productos de
--     Mini Super y de Papelería a la vez).
--   - Si tu cliente SQL tiene autocommit desactivado, haz COMMIT al terminar.
-- =====================================================================

DO $$
DECLARE
  dry_run   boolean := true;              -- <<< cambia a false para aplicar de verdad
  purge_ids int[]   := ARRAY[9, 10, 11, 12];
  keep_ids  int[]   := ARRAY[5, 6];

  cat_ids   text[];
  prod_ids  int[];
  pres_ids  int[];
  order_ids int[];
  n         int;
  keeper    int;
  r         record;
  problems  text := '';
BEGIN
  -- 1. ¿Es la base correcta? Ids y nombres deben coincidir exactamente.
  SELECT count(*) INTO n
  FROM "Branch"
  WHERE (id, name) IN (
    (5, 'Mini Super Curiel'), (6, 'Papeleria Curiel'),
    (9, 'Sucursal Principal'), (10, 'Novedades'),
    (11, 'Sucursal Default'), (12, 'Sucursal Etla')
  );
  IF n <> 6 THEN
    RAISE EXCEPTION 'Las sucursales no coinciden con lo esperado (id + nombre). ¿Base equivocada? No se cambió nada.';
  END IF;

  -- 2. RESCATE a) Categorías de prueba con productos de UNA sola sucursal que se conserva.
  RAISE NOTICE '--- Rescate: categorías reasignadas ---';
  FOR r IN
    SELECT c.id, c.name AS categoria, c."branchId" AS from_branch,
           (array_agg(DISTINCT p."branchId"))[1] AS to_branch,
           count(DISTINCT p."branchId") AS kept_branches,
           count(*) AS kept_products
    FROM "Category" c
    JOIN "Product" p ON p."categoryId" = c.id
    WHERE c."branchId" = ANY (purge_ids)
      AND p."branchId" IS NOT NULL
      AND NOT (p."branchId" = ANY (purge_ids))
    GROUP BY c.id, c.name, c."branchId"
    ORDER BY c.name
  LOOP
    IF r.kept_branches = 1 THEN
      UPDATE "Category" SET "branchId" = r.to_branch WHERE id = r.id;
      RAISE NOTICE '%', format('%-28s sucursal %s -> %s (%s productos buenos)',
                               r.categoria, r.from_branch, r.to_branch, r.kept_products);
    ELSE
      problems := problems || format(E'\n - La categoría "%s" tiene productos de %s sucursales que se conservan; decide a cuál pertenece.',
                                     r.categoria, r.kept_branches);
    END IF;
  END LOOP;

  -- 3. Reunir lo que se va a borrar (después del rescate de categorías).
  SELECT coalesce(array_agg(id), '{}') INTO cat_ids
  FROM "Category" WHERE "branchId" = ANY (purge_ids);

  -- Productos de las sucursales de prueba + productos sin sucursal en categorías de prueba.
  SELECT coalesce(array_agg(id), '{}') INTO prod_ids
  FROM "Product"
  WHERE "branchId" = ANY (purge_ids)
     OR ("branchId" IS NULL AND "categoryId" = ANY (cat_ids));

  SELECT coalesce(array_agg(id), '{}') INTO order_ids
  FROM "Order" WHERE "branchId" = ANY (purge_ids);

  -- 4. RESCATE b) Presentaciones de productos que se conservan marcadas con sucursal de prueba.
  RAISE NOTICE '--- Rescate: presentaciones ---';
  FOR r IN
    SELECT pr.id, pr.name, pr."productId", p."branchId" AS target
    FROM "ProductPresentation" pr
    JOIN "Product" p ON p.id = pr."productId"
    WHERE pr."branchId" = ANY (purge_ids)
      AND NOT (pr."productId" = ANY (prod_ids))
    ORDER BY pr.id
  LOOP
    SELECT x.id INTO keeper
    FROM "ProductPresentation" x
    WHERE x."productId" = r."productId" AND x.name = r.name
      AND x."branchId" IS NOT DISTINCT FROM r.target AND x.id <> r.id
    LIMIT 1;

    IF keeper IS NULL THEN
      UPDATE "ProductPresentation" SET "branchId" = r.target WHERE id = r.id;
      RAISE NOTICE '%', format('presentación %s "%s" (producto %s) -> sucursal %s', r.id, r.name, r."productId", r.target);
    ELSE
      -- Duplicado: los kits que la usen pasan a usar la que ya existe; luego se borra.
      UPDATE "KitItem" k SET "presentationId" = keeper
      WHERE k."presentationId" = r.id
        AND NOT EXISTS (SELECT 1 FROM "KitItem" k2
                        WHERE k2."kitId" = k."kitId" AND k2."productId" = k."productId"
                          AND k2."presentationId" = keeper);
      IF EXISTS (SELECT 1 FROM "KitItem" WHERE "presentationId" = r.id) THEN
        problems := problems || format(E'\n - La presentación duplicada %s está en un kit que ya usa la presentación %s.', r.id, keeper);
      ELSE
        DELETE FROM "ProductPresentation" WHERE id = r.id;
        RAISE NOTICE '%', format('presentación %s "%s" (producto %s) duplicada de %s -> eliminada', r.id, r.name, r."productId", keeper);
      END IF;
    END IF;
  END LOOP;

  -- 5. RESCATE c) Inventarios de productos que se conservan marcados con sucursal de prueba.
  UPDATE "Inventory" i SET "branchId" = p."branchId"
  FROM "Product" p
  WHERE p.id = i."productId"
    AND i."branchId" = ANY (purge_ids)
    AND NOT (i."productId" = ANY (prod_ids));
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE '%', format('--- Rescate: inventarios reasignados: %s', n);

  -- Presentaciones a borrar: solo las de productos que se borran o las que siguen en sucursales de prueba.
  SELECT coalesce(array_agg(id), '{}') INTO pres_ids
  FROM "ProductPresentation" WHERE "branchId" = ANY (purge_ids) OR "productId" = ANY (prod_ids);

  -- 6. Bloqueos: lo que siga mezclado después del rescate.
  SELECT count(*) INTO n FROM "Product"
  WHERE "categoryId" = ANY (cat_ids) AND NOT (id = ANY (prod_ids));
  IF n > 0 THEN
    problems := problems || format(E'\n - %s producto(s) que se conservan siguen en categorías que se borrarían.', n);
  END IF;

  SELECT count(*) INTO n FROM "ProductPresentation"
  WHERE id = ANY (pres_ids) AND NOT ("productId" = ANY (prod_ids));
  IF n > 0 THEN
    problems := problems || format(E'\n - %s presentación(es) de productos que se conservan se borrarían.', n);
  END IF;

  SELECT count(*) INTO n FROM "Inventory"
  WHERE "branchId" = ANY (purge_ids) AND NOT ("productId" = ANY (prod_ids));
  IF n > 0 THEN
    problems := problems || format(E'\n - %s inventario(s) de productos que se conservan se borrarían.', n);
  END IF;

  SELECT count(*) INTO n FROM "KitItem"
  WHERE NOT ("kitId" = ANY (prod_ids))
    AND ("productId" = ANY (prod_ids) OR "presentationId" = ANY (pres_ids));
  IF n > 0 THEN
    problems := problems || format(E'\n - %s componente(s) de kits que se conservan usan productos que se borrarían.', n);
  END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'Limpieza cancelada, no se cambió nada:%', problems;
  END IF;

  -- 7. Borrar, de las hojas hacia la raíz (respeta las llaves foráneas).
  RAISE NOTICE '--- Registros eliminados ---';

  DELETE FROM "Notification" WHERE type = 'order' AND "entityId" = ANY (order_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'notificaciones de pedidos', n);

  DELETE FROM "OrderStatusHistory" WHERE "orderId" = ANY (order_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'historial de pedidos', n);

  DELETE FROM "OrderItem" WHERE "orderId" = ANY (order_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'items de pedido', n);

  DELETE FROM "Order" WHERE id = ANY (order_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'pedidos', n);

  DELETE FROM "SaleDetail" WHERE "saleId" IN (SELECT id FROM "Sale" WHERE "branchId" = ANY (purge_ids));
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'renglones de venta', n);

  DELETE FROM "Sale" WHERE "branchId" = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'ventas', n);

  DELETE FROM "CashierTransaction" WHERE "branchId" = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'movimientos de cajero', n);

  DELETE FROM "KitItem"
  WHERE "kitId" = ANY (prod_ids) OR "productId" = ANY (prod_ids) OR "presentationId" = ANY (pres_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'componentes de kit', n);

  DELETE FROM "ProductImage" WHERE "productId" = ANY (prod_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'imágenes de producto', n);

  DELETE FROM "ProductPriceTier" WHERE "productId" = ANY (prod_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'tramos de precio', n);

  DELETE FROM "Inventory" WHERE "productId" = ANY (prod_ids) OR "branchId" = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'inventarios', n);

  DELETE FROM "ProductPresentation" WHERE id = ANY (pres_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'presentaciones', n);

  DELETE FROM "Product" WHERE id = ANY (prod_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'productos', n);

  DELETE FROM "Category" WHERE id = ANY (cat_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'categorías', n);

  DELETE FROM "UserBranch" WHERE "branchId" = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'asignaciones de usuarios', n);

  DELETE FROM "BranchDeliveryType" WHERE "branchId" = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'tipos de entrega', n);

  DELETE FROM "Branch" WHERE id = ANY (purge_ids);
  GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE '%', format('%-26s %s', 'sucursales', n);

  -- 8. Verificación: si queda algo, o falta una sucursal que se conserva, se revierte TODO.
  SELECT (SELECT count(*) FROM "Sale"                WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "Order"               WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "Category"            WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "Product"             WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "ProductPresentation" WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "Inventory"           WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "CashierTransaction"  WHERE "branchId" = ANY (purge_ids))
       + (SELECT count(*) FROM "Branch"              WHERE id = ANY (purge_ids))
  INTO n;
  IF n > 0 THEN
    RAISE EXCEPTION 'Verificación fallida: quedaron % registro(s). Se revirtió todo.', n;
  END IF;

  SELECT count(*) INTO n FROM "Branch" WHERE id = ANY (keep_ids);
  IF n <> 2 THEN
    RAISE EXCEPTION 'Verificación fallida: falta una sucursal que se conserva. Se revirtió todo.';
  END IF;

  IF dry_run THEN
    RAISE EXCEPTION 'SIMULACION: todo salió bien y NO se cambió nada (se revirtió). Para aplicar de verdad cambia dry_run a false y vuelve a ejecutar.';
  END IF;

  RAISE NOTICE 'LISTO: limpieza aplicada. Quedan solo las sucursales 5 y 6.';
END $$;

-- Verificación después de ejecutar con dry_run = false (solo lectura):
-- SELECT id, name FROM "Branch" ORDER BY id;
-- SELECT b.name, count(p.id) AS productos FROM "Branch" b LEFT JOIN "Product" p ON p."branchId" = b.id GROUP BY b.name;
