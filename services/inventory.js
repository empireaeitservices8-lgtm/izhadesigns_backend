const { pool } = require('../db');

const CUSTOMER_CANCELLABLE_STATUSES = new Set([
  'Pending',
  'Order Placed',
  'Confirmed',
  'Processing',
  'Packed',
]);

const NON_CANCELLABLE_STATUSES = new Set([
  'Shipped',
  'Out for Delivery',
  'Delivered',
]);

function normalizeSize(size) {
  return String(size || '').trim().toUpperCase();
}

function makeVariantId(productId, size) {
  const safeProd = String(productId || 'p').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 52);
  const safeSize = normalizeSize(size).replace(/[^A-Z0-9_-]/g, '').slice(0, 24) || 'STD';
  return `pv_${safeProd}_${safeSize}`;
}

function isCustomerCancellableStatus(status) {
  const norm = String(status || '').trim();
  return CUSTOMER_CANCELLABLE_STATUSES.has(norm);
}

function isNonCancellableCustomerStatus(status) {
  const norm = String(status || '').trim();
  return NON_CANCELLABLE_STATUSES.has(norm);
}

function isFailedPaymentStatus(paymentStatus, orderStatus) {
  const ps = String(paymentStatus || '').toLowerCase().trim();
  const os = String(orderStatus || '').toLowerCase().trim();
  return ps.includes('fail') || os === 'failed';
}

function parseOrderItems(rawItems) {
  let items = [];
  if (Array.isArray(rawItems)) {
    items = rawItems;
  } else if (typeof rawItems === 'string' && rawItems.trim()) {
    try {
      const parsed = JSON.parse(rawItems);
      if (Array.isArray(parsed)) items = parsed;
    } catch (_) {}
  }

  return items
    .filter((item) => item && item.id && Number(item.qty) > 0)
    .map((item) => ({
      id: String(item.id).trim(),
      name: item.name ? String(item.name) : '',
      size: item.size ? String(item.size).trim() : 'Standard',
      qty: Math.max(0, Math.floor(Number(item.qty) || 0)),
    }))
    .filter((item) => item.id && item.qty > 0);
}

/**
 * Aggregate purchased quantities per product ID (handles multiple products AND
 * multiple sizes/variants of the same product inside a single order).
 */
function aggregateByProduct(items) {
  const map = new Map();
  for (const item of items) {
    const existing = map.get(item.id) || {
      productId: item.id,
      name: item.name,
      totalQty: 0,
      variants: [],
      sizeMap: new Map(),
    };
    existing.totalQty += item.qty;
    const normSize = normalizeSize(item.size) || 'STANDARD';
    const prev = existing.sizeMap.get(normSize);
    if (prev) {
      prev.qty += item.qty;
    } else {
      existing.sizeMap.set(normSize, {
        size: item.size || normSize,
        normSize,
        qty: item.qty,
      });
    }
    if (!existing.name && item.name) existing.name = item.name;
    map.set(item.id, existing);
  }
  // Sort deterministically by productId to prevent lock-order deadlocks during concurrent operations
  return [...map.values()]
    .map((entry) => ({
      productId: entry.productId,
      name: entry.name,
      totalQty: entry.totalQty,
      variants: [...entry.sizeMap.values()].map((v) => ({
        size: v.size,
        normSize: v.normSize,
        qty: v.qty,
      })),
    }))
    .sort((a, b) => a.productId.localeCompare(b.productId));
}

/**
 * Parse incoming `sizeStock` (Record<string, number>) or `variants` (Array<{ size, stock, sku? }>)
 * from admin create/update product payloads.
 */
function parseSizeStockInput(rawSizeStock, rawVariants, rawSizes) {
  const hasMap =
    rawSizeStock &&
    typeof rawSizeStock === 'object' &&
    !Array.isArray(rawSizeStock) &&
    Object.keys(rawSizeStock).length > 0;
  const hasVariantsArr = Array.isArray(rawVariants) && rawVariants.length > 0;

  if (!hasMap && !hasVariantsArr) {
    return { provided: false, entries: [], invalidNegative: false };
  }

  const orderedSizes = [];
  const seen = new Set();
  const stockByNorm = new Map();
  let invalidNegative = false;

  const pushSize = (label) => {
    const norm = normalizeSize(label);
    if (!norm) return null;
    if (!seen.has(norm)) {
      seen.add(norm);
      orderedSizes.push(norm);
    }
    return norm;
  };

  if (Array.isArray(rawSizes)) {
    for (const s of rawSizes) pushSize(s);
  }

  if (hasVariantsArr) {
    for (const v of rawVariants) {
      if (!v || !v.size) continue;
      const norm = pushSize(v.size);
      if (!norm) continue;
      const num = Number(v.stock);
      if (!Number.isFinite(num) || num < 0) invalidNegative = true;
      stockByNorm.set(norm, {
        size: norm,
        stock: Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0,
        sku: v.sku ? String(v.sku).trim().slice(0, 96) : null,
      });
    }
  }

  if (hasMap) {
    for (const [k, val] of Object.entries(rawSizeStock)) {
      const norm = pushSize(k);
      if (!norm) continue;
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0) invalidNegative = true;
      const existing = stockByNorm.get(norm);
      stockByNorm.set(norm, {
        size: norm,
        stock: Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0,
        sku: existing?.sku || null,
      });
    }
  }

  // Only keep sizes that are in `rawSizes` when `rawSizes` was explicitly supplied
  const activeSet =
    Array.isArray(rawSizes) && rawSizes.length > 0
      ? new Set(rawSizes.map(normalizeSize).filter(Boolean))
      : null;

  const entries = orderedSizes
    .filter((norm) => !activeSet || activeSet.has(norm))
    .map((norm) => {
      const entry = stockByNorm.get(norm);
      return {
        size: norm,
        stock: entry ? entry.stock : 0,
        sku: entry ? entry.sku : null,
      };
    });

  return {
    provided: true,
    entries,
    invalidNegative,
  };
}

/**
 * Recalculates a product's total `products.stock` and `products.sold_out_sizes`
 * from its active `product_variants` rows inside an active transaction.
 * Does NOT overwrite legacy products that have zero variant rows.
 */
async function recalculateProductTotalsInTransaction(connection, productId) {
  const [vRows] = await connection.execute(
    'SELECT size, stock FROM product_variants WHERE product_id = ? AND is_active = TRUE',
    [productId]
  );

  if (vRows.length === 0) {
    return null;
  }

  let totalStock = 0;
  const soldOutSizes = [];
  for (const row of vRows) {
    const qty = Math.max(0, Math.floor(Number(row.stock) || 0));
    totalStock += qty;
    if (qty <= 0) {
      soldOutSizes.push(row.size);
    }
  }

  await connection.execute(
    'UPDATE products SET stock = ?, sold_out_sizes = ? WHERE id = ?',
    [totalStock, JSON.stringify(soldOutSizes), productId]
  );

  return { totalStock, soldOutSizes };
}

/**
 * Upserts per-size variant stock rows for a product inside an active transaction,
 * removes deleted sizes, and syncs `products.stock`, `products.sizes`, and `products.sold_out_sizes`.
 */
async function syncProductVariantsInTransaction(connection, productId, { entries }) {
  const activeSizes = [];
  const sizeStock = {};
  const soldOutSizes = [];
  let totalStock = 0;

  for (const entry of entries) {
    const size = normalizeSize(entry.size);
    if (!size) continue;
    const stock = Math.max(0, Math.floor(Number(entry.stock) || 0));
    const sku = entry.sku || null;
    const variantId = makeVariantId(productId, size);

    await connection.execute(
      `INSERT INTO product_variants (id, product_id, size, stock, sku, is_active)
       VALUES (?, ?, ?, ?, ?, TRUE)
       ON DUPLICATE KEY UPDATE
         stock = VALUES(stock),
         sku = COALESCE(VALUES(sku), sku),
         is_active = TRUE`,
      [variantId, productId, size, stock, sku]
    );

    activeSizes.push(size);
    sizeStock[size] = stock;
    totalStock += stock;
    if (stock <= 0) {
      soldOutSizes.push(size);
    }
  }

  if (activeSizes.length > 0) {
    const placeholders = activeSizes.map(() => '?').join(', ');
    await connection.execute(
      `DELETE FROM product_variants WHERE product_id = ? AND size NOT IN (${placeholders})`,
      [productId, ...activeSizes]
    );
  } else {
    await connection.execute('DELETE FROM product_variants WHERE product_id = ?', [productId]);
  }

  await connection.execute(
    'UPDATE products SET stock = ?, sizes = ?, sold_out_sizes = ? WHERE id = ?',
    [totalStock, JSON.stringify(activeSizes), JSON.stringify(soldOutSizes), productId]
  );

  return { totalStock, sizes: activeSizes, soldOutSizes, sizeStock };
}

/**
 * Batch-attaches `variants`, `sizeStock`, and `hasSizeStock` to formatted product objects.
 * For products WITH variant rows: total `stock` is computed as the sum of active size stocks
 * and `soldOutSizes` reflects sizes with 0 stock.
 * For legacy products WITHOUT variant rows: preserves existing `stock` and `soldOutSizes`
 * untouched (never arbitrarily splits legacy common stock across sizes).
 */
async function attachVariantsToProducts(productsList, dbConn = pool) {
  if (!Array.isArray(productsList) || productsList.length === 0) {
    return productsList || [];
  }

  const ids = productsList.map((p) => p && p.id).filter(Boolean);
  if (ids.length === 0) return productsList;

  let variantRows = [];
  try {
    const placeholders = ids.map(() => '?').join(', ');
    const [rows] = await dbConn.execute(
      `SELECT id, product_id, size, stock, sku, is_active
       FROM product_variants
       WHERE product_id IN (${placeholders}) AND is_active = TRUE`,
      ids
    );
    variantRows = rows || [];
  } catch (err) {
    // Gracefully degrade if table is still initializing
    variantRows = [];
  }

  const byProduct = new Map();
  for (const r of variantRows) {
    const list = byProduct.get(r.product_id) || [];
    list.push(r);
    byProduct.set(r.product_id, list);
  }

  return productsList.map((product) => {
    if (!product) return product;
    const rows = byProduct.get(product.id);
    if (!rows || rows.length === 0) {
      return {
        ...product,
        hasSizeStock: false,
        sizeStock: {},
        variants: [],
      };
    }

    const rowByNorm = new Map();
    for (const r of rows) {
      rowByNorm.set(normalizeSize(r.size), r);
    }

    const orderedSizes = [];
    const seen = new Set();
    for (const s of Array.isArray(product.sizes) ? product.sizes : []) {
      const norm = normalizeSize(s);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        orderedSizes.push(norm);
      }
    }
    for (const r of rows) {
      const norm = normalizeSize(r.size);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        orderedSizes.push(norm);
      }
    }

    const sizeStock = {};
    const variants = [];
    const soldOutSizes = [];
    let totalStock = 0;

    for (const sz of orderedSizes) {
      const row = rowByNorm.get(sz);
      const qty = row ? Math.max(0, Math.floor(Number(row.stock) || 0)) : 0;
      sizeStock[sz] = qty;
      totalStock += qty;
      if (qty <= 0) soldOutSizes.push(sz);
      variants.push({
        id: row ? row.id : makeVariantId(product.id, sz),
        productId: product.id,
        size: sz,
        stock: qty,
        sku: row ? row.sku || null : null,
        isActive: true,
      });
    }

    return {
      ...product,
      sizes: orderedSizes,
      stock: totalStock,
      inStock: totalStock > 0,
      soldOutSizes,
      hasSizeStock: true,
      sizeStock,
      variants,
    };
  });
}

/**
 * Atomically validates and deducts stock for an order inside an active MySQL transaction.
 * - For size-managed products (rows in `product_variants`), locks & deducts ONLY the selected
 *   `(product_id, size)` variant and recalculates `products.stock` & `products.sold_out_sizes`.
 * - For legacy unreconciled products (no rows in `product_variants`), locks & deducts `products.stock`
 *   cleanly without breaking checkout.
 */
async function deductOrderStockInTransaction(connection, rawItems) {
  const items = parseOrderItems(rawItems);
  const aggregated = aggregateByProduct(items);

  for (const entry of aggregated) {
    const [pRows] = await connection.execute(
      'SELECT id, name, stock FROM products WHERE id = ? FOR UPDATE',
      [entry.productId]
    );

    if (pRows.length === 0) {
      // Fallback for mock/demo products not in DB
      continue;
    }

    const productName = pRows[0].name || entry.name || 'This product';

    // Lock all active variant rows for this product deterministically
    const [variantRows] = await connection.execute(
      'SELECT id, size, stock FROM product_variants WHERE product_id = ? AND is_active = TRUE ORDER BY size ASC FOR UPDATE',
      [entry.productId]
    );

    if (variantRows.length > 0) {
      const variantByNorm = new Map();
      for (const v of variantRows) {
        variantByNorm.set(normalizeSize(v.size), v);
      }

      // 1. Validate EVERY requested size before deducting any
      for (const reqVar of entry.variants) {
        const matched = variantByNorm.get(reqVar.normSize);
        const avail = matched ? Math.max(0, Math.floor(Number(matched.stock) || 0)) : 0;

        if (!matched || avail <= 0) {
          return {
            ok: false,
            status: 400,
            payload: {
              success: false,
              insufficientStock: true,
              productId: entry.productId,
              size: reqVar.size,
              availableStock: 0,
              message: `Sorry! Size ${reqVar.size} of "${productName}" is currently out of stock.`,
            },
          };
        }

        if (reqVar.qty > avail) {
          return {
            ok: false,
            status: 400,
            payload: {
              success: false,
              insufficientStock: true,
              productId: entry.productId,
              size: reqVar.size,
              availableStock: avail,
              message: `Sorry! Only ${avail} unit${avail === 1 ? '' : 's'} of "${productName}" (Size ${reqVar.size}) available in stock. Please update your cart quantity.`,
            },
          };
        }
      }

      // 2. Deduct ONLY the selected size variant(s)
      for (const reqVar of entry.variants) {
        const matched = variantByNorm.get(reqVar.normSize);
        await connection.execute(
          'UPDATE product_variants SET stock = GREATEST(0, stock - ?) WHERE id = ?',
          [reqVar.qty, matched.id]
        );
      }

      // 3. Recalculate and sync `products.stock` (sum) and `products.sold_out_sizes`
      await recalculateProductTotalsInTransaction(connection, entry.productId);
    } else {
      // Legacy unreconciled product fallback (preserves backward compatibility)
      const currentStock =
        pRows[0].stock !== undefined && pRows[0].stock !== null ? Number(pRows[0].stock) : 15;

      if (currentStock <= 0) {
        return {
          ok: false,
          status: 400,
          payload: {
            success: false,
            insufficientStock: true,
            productId: entry.productId,
            availableStock: 0,
            message: `Sorry! "${productName}" is currently out of stock.`,
          },
        };
      }

      if (entry.totalQty > currentStock) {
        return {
          ok: false,
          status: 400,
          payload: {
            success: false,
            insufficientStock: true,
            productId: entry.productId,
            availableStock: currentStock,
            message: `Sorry! Only ${currentStock} unit${currentStock === 1 ? '' : 's'} of "${productName}" available in stock. Please update your cart quantity.`,
          },
        };
      }

      await connection.execute(
        'UPDATE products SET stock = GREATEST(0, stock - ?) WHERE id = ?',
        [entry.totalQty, entry.productId]
      );
    }
  }

  return { ok: true };
}

/**
 * Atomically and idempotently restores product inventory for a cancelled order inside an active MySQL transaction.
 * Restores ONLY the exact `(product_id, size)` variant(s) when the product uses size-wise inventory,
 * then recalculates `products.stock` and `products.sold_out_sizes`.
 *
 * Safeguards against duplicate restoration:
 * 1. Caller holds row lock (`SELECT * FROM orders ... FOR UPDATE`).
 * 2. Verifies `orderRow.stock_deducted` is truthy (prevents restoring failed-payment orders where stock was never deducted).
 * 3. Verifies `orderRow.stock_restored` is falsy.
 * 4. Inserts into `stock_restorations` (which has `UNIQUE (order_id)`) using `INSERT IGNORE` and ONLY increments
 *    inventory when `affectedRows === 1`.
 */
async function restoreOrderStockInTransaction(
  connection,
  orderRow,
  { restoredBy = 'customer', reason = 'Order cancelled' } = {}
) {
  const stockDeducted = orderRow.stock_deducted !== 0 && orderRow.stock_deducted !== false;
  const alreadyRestored = orderRow.stock_restored === 1 || orderRow.stock_restored === true;

  if (alreadyRestored) {
    return {
      restored: false,
      skippedReason: 'already_restored',
      restoredItems: [],
      totalUnitsRestored: 0,
    };
  }

  if (!stockDeducted) {
    return {
      restored: false,
      skippedReason: 'stock_not_deducted',
      restoredItems: [],
      totalUnitsRestored: 0,
    };
  }

  const items = parseOrderItems(orderRow.items);
  const aggregated = aggregateByProduct(items);

  // Claim idempotency lock row via UNIQUE(order_id) before mutating any product stock
  const restorationId = `rst_${orderRow.id}`;
  const [claimResult] = await connection.execute(
    `INSERT IGNORE INTO stock_restorations (
      id, order_id, order_number, restored_by, reason, restored_items, total_units_restored
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      restorationId,
      orderRow.id,
      orderRow.order_number || orderRow.id,
      String(restoredBy || 'customer').slice(0, 64),
      reason ? String(reason).slice(0, 255) : null,
      JSON.stringify([]),
      0,
    ]
  );

  if (!claimResult || claimResult.affectedRows === 0) {
    // Another request already restored stock for this order
    return {
      restored: false,
      skippedReason: 'already_restored',
      restoredItems: [],
      totalUnitsRestored: 0,
    };
  }

  const restoredItems = [];
  let totalUnitsRestored = 0;

  for (const entry of aggregated) {
    const [pRows] = await connection.execute(
      'SELECT id, name, stock FROM products WHERE id = ? FOR UPDATE',
      [entry.productId]
    );

    if (pRows.length === 0) {
      continue;
    }

    const prevTotalStock =
      pRows[0].stock !== undefined && pRows[0].stock !== null ? Number(pRows[0].stock) : 0;

    const [variantRows] = await connection.execute(
      'SELECT id, size, stock FROM product_variants WHERE product_id = ? AND is_active = TRUE ORDER BY size ASC FOR UPDATE',
      [entry.productId]
    );

    if (variantRows.length > 0) {
      const variantByNorm = new Map();
      for (const v of variantRows) {
        variantByNorm.set(normalizeSize(v.size), v);
      }

      const restoredVariants = [];
      let productUnitsRestored = 0;

      for (const reqVar of entry.variants) {
        const matched = variantByNorm.get(reqVar.normSize);
        if (matched) {
          const prevVarStock = Math.max(0, Math.floor(Number(matched.stock) || 0));
          const nextVarStock = prevVarStock + reqVar.qty;
          await connection.execute(
            'UPDATE product_variants SET stock = COALESCE(stock, 0) + ? WHERE id = ?',
            [reqVar.qty, matched.id]
          );
          productUnitsRestored += reqVar.qty;
          restoredVariants.push({
            size: matched.size,
            qty: reqVar.qty,
            previousStock: prevVarStock,
            newStock: nextVarStock,
          });
        } else if (reqVar.normSize && reqVar.normSize !== 'STANDARD') {
          // If the size was temporarily removed after order placement, restore its variant row cleanly
          const variantId = makeVariantId(entry.productId, reqVar.normSize);
          await connection.execute(
            `INSERT INTO product_variants (id, product_id, size, stock, is_active)
             VALUES (?, ?, ?, ?, TRUE)
             ON DUPLICATE KEY UPDATE stock = COALESCE(stock, 0) + VALUES(stock), is_active = TRUE`,
            [variantId, entry.productId, reqVar.normSize, reqVar.qty]
          );
          productUnitsRestored += reqVar.qty;
          restoredVariants.push({
            size: reqVar.normSize,
            qty: reqVar.qty,
            previousStock: 0,
            newStock: reqVar.qty,
          });
        }
      }

      const totals = await recalculateProductTotalsInTransaction(connection, entry.productId);
      const nextTotalStock = totals ? totals.totalStock : prevTotalStock + productUnitsRestored;

      totalUnitsRestored += productUnitsRestored;
      restoredItems.push({
        productId: entry.productId,
        name: pRows[0].name || entry.name,
        restoredQty: productUnitsRestored,
        previousStock: prevTotalStock,
        newStock: nextTotalStock,
        variants: restoredVariants,
      });
    } else {
      // Legacy unreconciled product
      const nextStock = prevTotalStock + entry.totalQty;

      await connection.execute(
        'UPDATE products SET stock = COALESCE(stock, 0) + ? WHERE id = ?',
        [entry.totalQty, entry.productId]
      );

      totalUnitsRestored += entry.totalQty;
      restoredItems.push({
        productId: entry.productId,
        name: pRows[0].name || entry.name,
        restoredQty: entry.totalQty,
        previousStock: prevTotalStock,
        newStock: nextStock,
        variants: entry.variants.map((v) => ({ size: v.size, qty: v.qty })),
      });
    }
  }

  // Persist exact restoration breakdown in the audit record
  await connection.execute(
    `UPDATE stock_restorations
     SET restored_items = ?, total_units_restored = ?
     WHERE order_id = ?`,
    [JSON.stringify(restoredItems), totalUnitsRestored, orderRow.id]
  );

  return {
    restored: true,
    skippedReason: null,
    restoredItems,
    totalUnitsRestored,
  };
}

/**
 * Re-deducts product inventory if an Admin explicitly moves an order FROM 'Cancelled' back to an active status.
 */
async function redeductOrderStockInTransaction(connection, orderRow) {
  const stockDeducted = orderRow.stock_deducted !== 0 && orderRow.stock_deducted !== false;
  if (stockDeducted) {
    return { rededucted: false, totalUnitsDeducted: 0 };
  }

  const items = parseOrderItems(orderRow.items);
  const aggregated = aggregateByProduct(items);
  let totalUnitsDeducted = 0;

  for (const entry of aggregated) {
    const [pRows] = await connection.execute(
      'SELECT id, stock FROM products WHERE id = ? FOR UPDATE',
      [entry.productId]
    );
    if (pRows.length === 0) continue;

    const [variantRows] = await connection.execute(
      'SELECT id, size, stock FROM product_variants WHERE product_id = ? AND is_active = TRUE ORDER BY size ASC FOR UPDATE',
      [entry.productId]
    );

    if (variantRows.length > 0) {
      const variantByNorm = new Map();
      for (const v of variantRows) {
        variantByNorm.set(normalizeSize(v.size), v);
      }

      for (const reqVar of entry.variants) {
        const matched = variantByNorm.get(reqVar.normSize);
        if (!matched) continue;
        await connection.execute(
          'UPDATE product_variants SET stock = GREATEST(0, COALESCE(stock, 0) - ?) WHERE id = ?',
          [reqVar.qty, matched.id]
        );
        totalUnitsDeducted += reqVar.qty;
      }

      await recalculateProductTotalsInTransaction(connection, entry.productId);
    } else {
      await connection.execute(
        'UPDATE products SET stock = GREATEST(0, COALESCE(stock, 0) - ?) WHERE id = ?',
        [entry.totalQty, entry.productId]
      );
      totalUnitsDeducted += entry.totalQty;
    }
  }

  // Clear restoration lock so a future cancellation can restore stock once again
  await connection.execute('DELETE FROM stock_restorations WHERE order_id = ?', [orderRow.id]);

  return { rededucted: true, totalUnitsDeducted };
}

module.exports = {
  CUSTOMER_CANCELLABLE_STATUSES,
  NON_CANCELLABLE_STATUSES,
  normalizeSize,
  makeVariantId,
  isCustomerCancellableStatus,
  isNonCancellableCustomerStatus,
  isFailedPaymentStatus,
  parseOrderItems,
  aggregateByProduct,
  parseSizeStockInput,
  recalculateProductTotalsInTransaction,
  syncProductVariantsInTransaction,
  attachVariantsToProducts,
  deductOrderStockInTransaction,
  restoreOrderStockInTransaction,
  redeductOrderStockInTransaction,
};
