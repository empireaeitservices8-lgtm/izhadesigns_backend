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
      size: item.size ? String(item.size) : 'Standard',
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
    };
    existing.totalQty += item.qty;
    existing.variants.push({ size: item.size, qty: item.qty });
    if (!existing.name && item.name) existing.name = item.name;
    map.set(item.id, existing);
  }
  // Sort deterministically by productId to prevent lock-order deadlocks during concurrent cancellations
  return [...map.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

/**
 * Atomically and idempotently restores product inventory for a cancelled order inside an active MySQL transaction.
 *
 * Safeguards against duplicate restoration:
 * 1. Caller holds row lock (`SELECT * FROM orders ... FOR UPDATE`).
 * 2. Verifies `orderRow.stock_deducted` is truthy (prevents restoring failed-payment orders where stock was never deducted).
 * 3. Verifies `orderRow.stock_restored` is falsy.
 * 4. Inserts into `stock_restorations` (which has `UNIQUE (order_id)`) using `INSERT IGNORE` and ONLY increments
 *    `products.stock` when `affectedRows === 1`.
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

    const prevStock =
      pRows[0].stock !== undefined && pRows[0].stock !== null ? Number(pRows[0].stock) : 0;
    const nextStock = prevStock + entry.totalQty;

    await connection.execute(
      'UPDATE products SET stock = COALESCE(stock, 0) + ? WHERE id = ?',
      [entry.totalQty, entry.productId]
    );

    totalUnitsRestored += entry.totalQty;
    restoredItems.push({
      productId: entry.productId,
      name: pRows[0].name || entry.name,
      restoredQty: entry.totalQty,
      previousStock: prevStock,
      newStock: nextStock,
      variants: entry.variants,
    });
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

    await connection.execute(
      'UPDATE products SET stock = GREATEST(0, COALESCE(stock, 0) - ?) WHERE id = ?',
      [entry.totalQty, entry.productId]
    );
    totalUnitsDeducted += entry.totalQty;
  }

  // Clear restoration lock so a future cancellation can restore stock once again
  await connection.execute('DELETE FROM stock_restorations WHERE order_id = ?', [orderRow.id]);

  return { rededucted: true, totalUnitsDeducted };
}

module.exports = {
  CUSTOMER_CANCELLABLE_STATUSES,
  NON_CANCELLABLE_STATUSES,
  isCustomerCancellableStatus,
  isNonCancellableCustomerStatus,
  isFailedPaymentStatus,
  parseOrderItems,
  aggregateByProduct,
  restoreOrderStockInTransaction,
  redeductOrderStockInTransaction,
};
