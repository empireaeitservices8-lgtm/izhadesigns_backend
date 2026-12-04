const crypto = require('crypto');
const { pool } = require('../db');
const shiprocket = require('./shiprocket');
const inventory = require('./inventory');

const ORDER_STATUS_RANK = {
  'Order Placed': 1,
  Confirmed: 2,
  Processing: 3,
  Packed: 4,
  Shipped: 5,
  'Out for Delivery': 6,
  Delivered: 7,
  Cancelled: 8,
};

let pollerTimer = null;
let initialPollTimeout = null;
let isPolling = false;

/**
 * Sanitize error messages so no API keys, bearer tokens, emails, or phone numbers are logged.
 */
function sanitizeLogMessage(errOrMsg) {
  const raw = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg || 'Unknown error');
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\b(?:\+?91[\s-]?)?[6-9]\d{9}\b/g, '[REDACTED_PHONE]')
    .slice(0, 300);
}

/**
 * Validate incoming Shiprocket webhook request using constant-time token comparison.
 * Shiprocket sends the configured secret token in the `x-api-key` header.
 */
function verifyWebhookRequest(req) {
  const { webhookToken } = shiprocket.getConfig();
  if (!webhookToken) {
    return {
      valid: false,
      statusCode: 503,
      message: 'Shiprocket webhook authentication is not configured.',
    };
  }

  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  const providedToken = String(
    req.headers['x-api-key'] ||
      req.headers['x-shiprocket-token'] ||
      req.headers['x-webhook-token'] ||
      bearerToken ||
      ''
  ).trim();

  if (!providedToken) {
    return {
      valid: false,
      statusCode: 401,
      message: 'Missing webhook authentication token.',
    };
  }

  const expectedBuf = Buffer.from(webhookToken, 'utf-8');
  const providedBuf = Buffer.from(providedToken, 'utf-8');

  const isValid =
    expectedBuf.length === providedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, providedBuf);

  if (!isValid) {
    return {
      valid: false,
      statusCode: 401,
      message: 'Invalid webhook authentication token.',
    };
  }

  return { valid: true };
}

/**
 * Compute deterministic SHA-256 hash for idempotent tracking event deduplication.
 */
function computeEventHash({ orderId, awb, srStatus, srStatusId, activity, location, eventTimestamp }) {
  const normalized = [
    String(orderId || '').trim(),
    String(awb || '').trim().toUpperCase(),
    String(srStatus || '').trim().toUpperCase(),
    srStatusId !== undefined && srStatusId !== null ? String(srStatusId).trim() : '',
    String(activity || '').trim().toUpperCase(),
    String(location || '').trim().toUpperCase(),
    String(eventTimestamp || '').trim(),
  ].join('|');

  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * Determine whether order status should advance without regressing terminal states.
 */
function resolveNextOrderStatus(currentOrderStatus, candidateStatus) {
  if (!candidateStatus) return currentOrderStatus || 'Processing';
  const cur = currentOrderStatus || 'Order Placed';

  // Never regress a Delivered order to an earlier in-transit status from a delayed webhook
  if (cur === 'Delivered' && candidateStatus !== 'Delivered') {
    return cur;
  }

  // Allow Cancelled from non-delivered states
  if (candidateStatus === 'Cancelled') {
    return cur === 'Delivered' ? cur : 'Cancelled';
  }

  const curRank = ORDER_STATUS_RANK[cur] || 0;
  const nextRank = ORDER_STATUS_RANK[candidateStatus] || 0;
  return nextRank >= curRank ? candidateStatus : cur;
}

/**
 * Find matching order row in MySQL using Shiprocket order ID, shipment ID, order number, or AWB.
 */
async function findMatchingOrder({ orderNumber, shiprocketOrderId, shiprocketShipmentId, awb }) {
  if (orderNumber) {
    const [rows] = await pool.execute(
      'SELECT * FROM orders WHERE order_number = ? OR id = ? LIMIT 1',
      [orderNumber, orderNumber]
    );
    if (rows.length > 0) return rows[0];
  }

  if (shiprocketOrderId) {
    const [rows] = await pool.execute(
      'SELECT * FROM orders WHERE shiprocket_order_id = ? LIMIT 1',
      [String(shiprocketOrderId)]
    );
    if (rows.length > 0) return rows[0];
  }

  if (shiprocketShipmentId) {
    const [rows] = await pool.execute(
      'SELECT * FROM orders WHERE shiprocket_shipment_id = ? LIMIT 1',
      [String(shiprocketShipmentId)]
    );
    if (rows.length > 0) return rows[0];
  }

  if (awb) {
    const [rows] = await pool.execute(
      'SELECT * FROM orders WHERE tracking_number = ? LIMIT 1',
      [String(awb)]
    );
    if (rows.length > 0) return rows[0];

    const [sRows] = await pool.execute(
      `SELECT o.* FROM orders o
       INNER JOIN shipments s ON s.order_id = o.id
       WHERE s.awb_code = ? LIMIT 1`,
      [String(awb)]
    );
    if (sRows.length > 0) return sRows[0];
  }

  return null;
}

/**
 * Ensure a `shipments` row exists for an order (called on shipment creation, webhook, or poll).
 */
async function upsertShipmentRecord({
  orderId,
  orderNumber,
  shiprocketOrderId = null,
  shiprocketShipmentId = null,
  awbCode = null,
  courierName = null,
  trackingUrl = null,
  currentStatus = 'NEW',
  currentStatusId = null,
  mappedOrderStatus = null,
  etd = null,
  lastEventHash = null,
  source = 'manual',
}, existingConnection = null) {
  const conn = existingConnection || pool;
  const shipmentRowId = `shp_${orderId}`;
  const isWebhook = source === 'webhook';
  const isPoll = source === 'poll';

  await conn.execute(
    `INSERT INTO shipments (
      id, order_id, order_number, shiprocket_order_id, shiprocket_shipment_id,
      awb_code, courier_name, tracking_url, current_status, current_status_id,
      mapped_order_status, etd, last_event_hash, last_webhook_at, last_polled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      shiprocket_order_id = COALESCE(VALUES(shiprocket_order_id), shiprocket_order_id),
      shiprocket_shipment_id = COALESCE(VALUES(shiprocket_shipment_id), shiprocket_shipment_id),
      awb_code = COALESCE(VALUES(awb_code), awb_code),
      courier_name = COALESCE(VALUES(courier_name), courier_name),
      tracking_url = COALESCE(VALUES(tracking_url), tracking_url),
      current_status = COALESCE(VALUES(current_status), current_status),
      current_status_id = COALESCE(VALUES(current_status_id), current_status_id),
      mapped_order_status = COALESCE(VALUES(mapped_order_status), mapped_order_status),
      etd = COALESCE(VALUES(etd), etd),
      last_event_hash = COALESCE(VALUES(last_event_hash), last_event_hash),
      last_webhook_at = IF(VALUES(last_webhook_at) IS NOT NULL, VALUES(last_webhook_at), last_webhook_at),
      last_polled_at = IF(VALUES(last_polled_at) IS NOT NULL, VALUES(last_polled_at), last_polled_at)`,
    [
      shipmentRowId,
      orderId,
      orderNumber,
      shiprocketOrderId ? String(shiprocketOrderId) : null,
      shiprocketShipmentId ? String(shiprocketShipmentId) : null,
      awbCode ? String(awbCode) : null,
      courierName || null,
      trackingUrl || null,
      currentStatus || null,
      currentStatusId !== null && currentStatusId !== undefined && !Number.isNaN(Number(currentStatusId))
        ? Number(currentStatusId)
        : null,
      mappedOrderStatus || null,
      etd || null,
      lastEventHash || null,
      isWebhook ? new Date() : null,
      isPoll ? new Date() : null,
    ]
  );

  return shipmentRowId;
}

/**
 * Normalize scans/activities from either Shiprocket webhook payload or Tracking API response.
 */
function extractScans(payload) {
  const rawScans = Array.isArray(payload.scans)
    ? payload.scans
    : Array.isArray(payload.activities)
      ? payload.activities
      : [];

  return rawScans
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      eventTimestamp: String(s.date || s.timestamp || '').trim(),
      srStatus: String(s['sr-status-label'] || s.status || s.activity || '').trim(),
      srStatusId:
        s['sr-status'] !== undefined && s['sr-status'] !== '' && !Number.isNaN(Number(s['sr-status']))
          ? Number(s['sr-status'])
          : null,
      activity: String(s.activity || s.status || s['sr-status-label'] || '').trim(),
      location: String(s.location || '').trim(),
    }))
    .filter((s) => s.srStatus || s.activity);
}

/**
 * Idempotently record a Shiprocket tracking update (from webhook or fallback poll) into:
 *   1. `shipments`
 *   2. `shipment_tracking_history` (deduplicated via UNIQUE `event_hash`)
 *   3. `orders` (automatic customer order tracking & status sync)
 */
async function processTrackingUpdate({ orderRow, payload, source = 'webhook' }) {
  const awb = payload.awb || payload.awbCode || payload.awb_code || orderRow.tracking_number || null;
  const cleanAwb = awb ? String(awb).trim() : null;
  const srOrderId =
    payload.sr_order_id || payload.shiprocket_order_id || orderRow.shiprocket_order_id || null;
  const srShipmentId =
    payload.shipment_id || payload.shiprocket_shipment_id || orderRow.shiprocket_shipment_id || null;
  const courierName =
    payload.courier_name || payload.courierName || orderRow.courier_name || null;
  const srStatus = String(
    payload.current_status || payload.currentStatus || payload.shipment_status || ''
  ).trim();
  const srStatusIdRaw =
    payload.current_status_id ?? payload.shipment_status_id ?? payload.shipmentStatus ?? null;
  const srStatusId =
    srStatusIdRaw !== null && srStatusIdRaw !== '' && !Number.isNaN(Number(srStatusIdRaw))
      ? Number(srStatusIdRaw)
      : null;
  const eventTimestamp = String(
    payload.current_timestamp || payload.timestamp || ''
  ).trim();
  const etd = payload.etd ? String(payload.etd).trim() : null;
  const trackingUrl =
    payload.trackingUrl ||
    payload.track_url ||
    (cleanAwb ? `https://shiprocket.co/tracking/${encodeURIComponent(cleanAwb)}` : orderRow.tracking_url || null);

  const candidateMappedStatus = shiprocket.mapShiprocketStatus(srStatus, srStatusId);
  const nextOrderStatus = resolveNextOrderStatus(orderRow.status, candidateMappedStatus);

  const scans = extractScans(payload);
  const primaryHash = srStatus
    ? computeEventHash({
        orderId: orderRow.id,
        awb: cleanAwb,
        srStatus,
        srStatusId,
        activity: scans[0]?.activity || srStatus,
        location: scans[0]?.location || '',
        eventTimestamp: eventTimestamp || scans[0]?.eventTimestamp || '',
      })
    : null;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Lock order row for atomic status & history update
    const [lockedOrders] = await connection.execute(
      'SELECT * FROM orders WHERE id = ? FOR UPDATE',
      [orderRow.id]
    );
    if (lockedOrders.length === 0) {
      await connection.rollback();
      return { matched: false, duplicate: false, insertedEvents: 0 };
    }
    const lockedOrder = lockedOrders[0];
    const effectiveNextOrderStatus = resolveNextOrderStatus(lockedOrder.status, candidateMappedStatus);

    // Check if shipment already processed this exact event hash
    const [existingShipments] = await connection.execute(
      'SELECT id, last_event_hash, current_status FROM shipments WHERE order_id = ? FOR UPDATE',
      [lockedOrder.id]
    );
    const prevHash = existingShipments.length > 0 ? existingShipments[0].last_event_hash : null;

    // 1. Upsert `shipments` row
    const shipmentRowId = await upsertShipmentRecord(
      {
        orderId: lockedOrder.id,
        orderNumber: lockedOrder.order_number,
        shiprocketOrderId: srOrderId,
        shiprocketShipmentId: srShipmentId,
        awbCode: cleanAwb,
        courierName,
        trackingUrl,
        currentStatus: srStatus || existingShipments[0]?.current_status || 'IN_PROGRESS',
        currentStatusId: srStatusId,
        mappedOrderStatus: effectiveNextOrderStatus,
        etd,
        lastEventHash: primaryHash || prevHash,
        source,
      },
      connection
    );

    // 2. Insert tracking events idempotently into `shipment_tracking_history`
    let insertedEvents = 0;

    // Insert scan checkpoints
    for (const scan of scans) {
      const scanHash = computeEventHash({
        orderId: lockedOrder.id,
        awb: cleanAwb,
        srStatus: scan.srStatus || srStatus,
        srStatusId: scan.srStatusId,
        activity: scan.activity,
        location: scan.location,
        eventTimestamp: scan.eventTimestamp,
      });
      const scanMapped = shiprocket.mapShiprocketStatus(scan.srStatus, scan.srStatusId);
      const [ins] = await connection.execute(
        `INSERT IGNORE INTO shipment_tracking_history (
          id, shipment_id, order_id, awb_code, event_hash, source,
          sr_status, sr_status_id, mapped_status, activity, location, event_timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `ev_${scanHash.slice(0, 24)}`,
          shipmentRowId,
          lockedOrder.id,
          cleanAwb,
          scanHash,
          source,
          (scan.srStatus || srStatus || 'UPDATE').slice(0, 128),
          scan.srStatusId,
          scanMapped,
          scan.activity || null,
          scan.location ? scan.location.slice(0, 255) : null,
          scan.eventTimestamp ? scan.eventTimestamp.slice(0, 64) : null,
        ]
      );
      if (ins.affectedRows > 0) insertedEvents += 1;
    }

    // Always record top-level status event if not covered by scans (or if scans empty)
    if (srStatus && primaryHash) {
      const [insPrimary] = await connection.execute(
        `INSERT IGNORE INTO shipment_tracking_history (
          id, shipment_id, order_id, awb_code, event_hash, source,
          sr_status, sr_status_id, mapped_status, activity, location, event_timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `ev_${primaryHash.slice(0, 24)}`,
          shipmentRowId,
          lockedOrder.id,
          cleanAwb,
          primaryHash,
          source,
          srStatus.slice(0, 128),
          srStatusId,
          candidateMappedStatus,
          scans[0]?.activity || srStatus,
          scans[0]?.location ? scans[0].location.slice(0, 255) : null,
          (eventTimestamp || scans[0]?.eventTimestamp || new Date().toISOString()).slice(0, 64),
        ]
      );
      if (insPrimary.affectedRows > 0) insertedEvents += 1;
    }

    const isDuplicate =
      insertedEvents === 0 &&
      primaryHash !== null &&
      prevHash === primaryHash &&
      lockedOrder.status === effectiveNextOrderStatus;

    // 3. Automatically update `orders` record & deduplicated `status_history`
    const existingHistory =
      typeof lockedOrder.status_history === 'string'
        ? JSON.parse(lockedOrder.status_history || '[]')
        : Array.isArray(lockedOrder.status_history)
          ? [...lockedOrder.status_history]
          : [];

    const noteText = srStatus
      ? `Shiprocket (${source === 'poll' ? 'sync' : 'update'}): ${srStatus}${scans[0]?.location ? ` — ${scans[0].location}` : ''}`
      : null;

    const statusChanged = lockedOrder.status !== effectiveNextOrderStatus;
    const noteAlreadyLogged =
      noteText && existingHistory.some((entry) => entry && entry.note === noteText);

    if ((statusChanged || insertedEvents > 0) && noteText && !noteAlreadyLogged) {
      existingHistory.push({
        status: effectiveNextOrderStatus,
        timestamp: new Date().toISOString(),
        note: noteText,
      });
    }

    // Restore inventory atomically if Shiprocket transitions order into Cancelled
    let stockRestoreRes = { restored: false, totalUnitsRestored: 0 };
    if (effectiveNextOrderStatus === 'Cancelled' && lockedOrder.status !== 'Cancelled') {
      stockRestoreRes = await inventory.restoreOrderStockInTransaction(connection, lockedOrder, {
        restoredBy: 'shiprocket',
        reason: `Shiprocket cancellation (${srStatus || 'Cancelled'})`,
      });
    }

    const metadataChanged =
      statusChanged ||
      insertedEvents > 0 ||
      stockRestoreRes.restored ||
      (cleanAwb && lockedOrder.tracking_number !== cleanAwb) ||
      (courierName && lockedOrder.courier_name !== courierName) ||
      (trackingUrl && lockedOrder.tracking_url !== trackingUrl);

    if (metadataChanged) {
      await connection.execute(
        `UPDATE orders
         SET status = ?,
             tracking_number = COALESCE(?, tracking_number),
             courier_name = COALESCE(?, courier_name),
             tracking_url = COALESCE(?, tracking_url),
             shiprocket_order_id = COALESCE(?, shiprocket_order_id),
             shiprocket_shipment_id = COALESCE(?, shiprocket_shipment_id),
             status_history = ?,
             stock_deducted = IF(? = TRUE, FALSE, stock_deducted),
             stock_restored = IF(? = TRUE, TRUE, stock_restored),
             stock_restored_at = IF(? = TRUE AND stock_restored_at IS NULL, NOW(), stock_restored_at)
         WHERE id = ?`,
        [
          effectiveNextOrderStatus,
          cleanAwb,
          courierName,
          trackingUrl,
          srOrderId ? String(srOrderId) : null,
          srShipmentId ? String(srShipmentId) : null,
          JSON.stringify(existingHistory),
          stockRestoreRes.restored,
          stockRestoreRes.restored,
          stockRestoreRes.restored,
          lockedOrder.id,
        ]
      );
    }

    await connection.commit();
    return {
      matched: true,
      duplicate: isDuplicate,
      insertedEvents,
      orderId: lockedOrder.id,
      orderNumber: lockedOrder.order_number,
      orderStatus: effectiveNextOrderStatus,
      shipmentStatus: srStatus || null,
      awbCode: cleanAwb,
      courierName,
      trackingUrl,
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Retrieve persisted shipment record & tracking history from MySQL for an AWB or order.
 */
async function getStoredTrackingByAwb(awbCode) {
  const cleanAwb = String(awbCode || '').trim();
  if (!cleanAwb) return null;

  const [shipments] = await pool.execute(
    'SELECT * FROM shipments WHERE awb_code = ? ORDER BY updated_at DESC LIMIT 1',
    [cleanAwb]
  );

  const [events] = await pool.execute(
    `SELECT sr_status, sr_status_id, mapped_status, activity, location, event_timestamp, source, created_at
     FROM shipment_tracking_history
     WHERE awb_code = ?
     ORDER BY created_at DESC
     LIMIT 50`,
    [cleanAwb]
  );

  if (shipments.length === 0 && events.length === 0) return null;
  const shp = shipments[0] || {};

  return {
    shipment: shp,
    tracking: {
      currentStatus: shp.current_status || events[0]?.sr_status || null,
      mappedOrderStatus: shp.mapped_order_status || null,
      awbCode: shp.awb_code || cleanAwb,
      courierName: shp.courier_name || null,
      etd: shp.etd || null,
      trackingUrl: shp.tracking_url || `https://shiprocket.co/tracking/${encodeURIComponent(cleanAwb)}`,
      lastWebhookAt: shp.last_webhook_at || null,
      lastPolledAt: shp.last_polled_at || null,
      activities: events.map((ev) => ({
        date: ev.event_timestamp || (ev.created_at instanceof Date ? ev.created_at.toISOString() : String(ev.created_at || '')),
        status: ev.sr_status || '',
        activity: ev.activity || ev.sr_status || '',
        location: ev.location || '',
        source: ev.source || 'webhook',
      })),
    },
  };
}

/**
 * Fallback poll for a single order/AWB via Shiprocket Tracking API, persisting updates into MySQL.
 */
async function pollSingleShipmentByOrder(orderRow) {
  if (!shiprocket.isConfigured()) return null;
  const awb = String(orderRow.tracking_number || orderRow.awb_code || '').trim();
  if (!awb || awb.startsWith('COD-') || awb.startsWith('pay_')) return null;

  const live = await shiprocket.trackByAWB(awb);
  const syncResult = await processTrackingUpdate({
    orderRow,
    payload: {
      awb: live.awbCode || awb,
      current_status: live.currentStatus,
      shipment_status_id: live.shipmentStatus,
      courier_name: live.courierName,
      etd: live.etd,
      trackingUrl: live.trackingUrl,
      activities: live.activities,
    },
    source: 'poll',
  });

  return { live, syncResult };
}

/**
 * Fallback polling job: syncs active shipments whose webhook updates are missing or delayed.
 */
async function pollPendingShipments({ maxAgeMinutes = 15, limit = 20 } = {}) {
  if (!shiprocket.isConfigured()) {
    return { ran: false, reason: 'Shiprocket credentials not configured', polled: 0, updated: 0, errors: 0 };
  }
  if (isPolling) {
    return { ran: false, reason: 'Polling cycle already in progress', polled: 0, updated: 0, errors: 0 };
  }

  isPolling = true;
  let polled = 0;
  let updated = 0;
  let errors = 0;

  try {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const safeAge = Math.max(0, Math.floor(Number(maxAgeMinutes) || 0));

    // Find active orders that have a Shiprocket shipment / AWB and haven't been updated recently
    const [rows] = await pool.execute(
      `SELECT o.*, s.last_webhook_at, s.last_polled_at
       FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id
       WHERE o.status NOT IN ('Delivered', 'Cancelled')
         AND o.tracking_number IS NOT NULL
         AND o.tracking_number != ''
         AND o.tracking_number NOT LIKE 'COD-%'
         AND o.tracking_number NOT LIKE 'pay_%'
         AND (o.shiprocket_shipment_id IS NOT NULL OR s.id IS NOT NULL)
         AND (
           ? = 0
           OR (
             (s.last_webhook_at IS NULL OR s.last_webhook_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
             AND (s.last_polled_at IS NULL OR s.last_polled_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
           )
         )
       ORDER BY o.updated_at ASC
       LIMIT ${safeLimit}`,
      [safeAge, safeAge, safeAge]
    );

    for (const orderRow of rows) {
      try {
        const result = await pollSingleShipmentByOrder(orderRow);
        if (result) {
          polled += 1;
          if (result.syncResult && !result.syncResult.duplicate && result.syncResult.insertedEvents > 0) {
            updated += 1;
          }
        }
      } catch (err) {
        errors += 1;
        // Log safely without exposing customer PII or API credentials
        console.error(
          `[Shiprocket Poller] Sync failed for order ${orderRow.order_number}: ${sanitizeLogMessage(err)}`
        );
      }

      // Brief spacing between Shiprocket API calls to avoid rate limiting
      if (rows.length > 1) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    return { ran: true, candidates: rows.length, polled, updated, errors };
  } catch (err) {
    console.error(`[Shiprocket Poller] Cycle error: ${sanitizeLogMessage(err)}`);
    return { ran: false, reason: sanitizeLogMessage(err), polled, updated, errors: errors + 1 };
  } finally {
    isPolling = false;
  }
}

/**
 * Start background fallback polling scheduler (standalone server mode only).
 */
function startFallbackPoller() {
  if (pollerTimer || process.env.VERCEL) return;
  const cfg = shiprocket.getConfig();
  if (!cfg.pollEnabled || !shiprocket.isConfigured()) return;

  const intervalMs = cfg.pollIntervalMinutes * 60 * 1000;
  console.log(
    `[Shiprocket Poller] Fallback tracking sync enabled (every ${cfg.pollIntervalMinutes} min).`
  );

  // Initial check 60s after server boot
  initialPollTimeout = setTimeout(() => {
    pollPendingShipments({ maxAgeMinutes: 15, limit: 20 }).catch(() => {});
  }, 60 * 1000);
  if (typeof initialPollTimeout.unref === 'function') initialPollTimeout.unref();

  pollerTimer = setInterval(() => {
    pollPendingShipments({ maxAgeMinutes: Math.max(10, cfg.pollIntervalMinutes - 5), limit: 25 }).catch(
      () => {}
    );
  }, intervalMs);
  if (typeof pollerTimer.unref === 'function') pollerTimer.unref();
}

function stopFallbackPoller() {
  if (initialPollTimeout) {
    clearTimeout(initialPollTimeout);
    initialPollTimeout = null;
  }
  if (pollerTimer) {
    clearInterval(pollerTimer);
    pollerTimer = null;
  }
}

module.exports = {
  sanitizeLogMessage,
  verifyWebhookRequest,
  computeEventHash,
  resolveNextOrderStatus,
  findMatchingOrder,
  upsertShipmentRecord,
  processTrackingUpdate,
  getStoredTrackingByAwb,
  pollSingleShipmentByOrder,
  pollPendingShipments,
  startFallbackPoller,
  stopFallbackPoller,
};
