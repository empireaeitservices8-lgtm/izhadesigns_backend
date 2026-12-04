const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { adminAuthOrLocal } = require('../middleware/auth');
const shiprocket = require('../services/shiprocket');
const shiprocketSync = require('../services/shiprocket-sync');
const inventory = require('../services/inventory');
const productsRoute = require('./products');

function parseOrderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderNumber: row.order_number,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    shippingAddress:
      typeof row.shipping_address === 'string'
        ? JSON.parse(row.shipping_address)
        : row.shipping_address || {},
    items: typeof row.items === 'string' ? JSON.parse(row.items) : row.items || [],
    subtotal: Number(row.subtotal || 0),
    discount: Number(row.discount || 0),
    shippingFee: Number(row.shipping_fee || 0),
    total: Number(row.total || 0),
    status: row.status || 'Processing',
    statusHistory:
      typeof row.status_history === 'string'
        ? JSON.parse(row.status_history)
        : row.status_history || [],
    paymentMethod: row.payment_method || 'COD',
    paymentStatus: row.payment_status || 'Pending',
    trackingNumber: row.tracking_number || null,
    shiprocketOrderId: row.shiprocket_order_id || null,
    shiprocketShipmentId: row.shiprocket_shipment_id || null,
    courierName: row.courier_name || null,
    trackingUrl: row.tracking_url || null,
    createdAt: row.created_at,
  };
}

async function findOrderByParam(orderParam) {
  const [rows] = await pool.execute(
    'SELECT * FROM orders WHERE id = ? OR order_number = ? LIMIT 1',
    [orderParam, orderParam]
  );
  return rows.length > 0 ? rows[0] : null;
}

function isValidAwb(val) {
  if (!val) return false;
  const s = String(val).trim();
  if (!s || s.toUpperCase() === 'N/A') return false;
  if (s.startsWith('COD-') || s.startsWith('pay_')) return false;
  return true;
}

// GET /api/shiprocket/status - Check whether Shiprocket is configured (Admin)
router.get('/status', adminAuthOrLocal, async (req, res) => {
  const cfg = shiprocket.getConfig();
  let resolvedPickupLocation = cfg.pickupLocation;
  let resolvedPickupPincode = cfg.pickupPincode;

  if (shiprocket.isConfigured()) {
    try {
      const resolved = await shiprocket.resolvePickupLocation(cfg.pickupLocation);
      if (resolved?.pickupLocation) resolvedPickupLocation = resolved.pickupLocation;
      if (resolved?.pincode) resolvedPickupPincode = resolved.pincode;
    } catch (_) {}
  }

  res.json({
    success: true,
    configured: shiprocket.isConfigured(),
    pickupLocation: resolvedPickupLocation,
    pickupPincode: resolvedPickupPincode,
    autoCreate: cfg.autoCreate,
    webhookConfigured: Boolean(cfg.webhookToken),
    pollEnabled: cfg.pollEnabled,
    pollIntervalMinutes: cfg.pollIntervalMinutes,
  });
});

// GET /api/shiprocket/orders/:orderId/couriers - Retrieve live available courier options for an order (Admin)
router.get('/orders/:orderId/couriers', adminAuthOrLocal, async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    if (!shiprocket.isConfigured()) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket credentials are not configured on the server.',
      });
    }

    const row = await findOrderByParam(req.params.orderId);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = parseOrderRow(row);
    const deliveryPincode = String(order.shippingAddress?.pincode || '').replace(/\D/g, '');
    if (deliveryPincode.length !== 6) {
      return res.status(400).json({
        success: false,
        message: 'Order does not have a valid 6-digit delivery PIN code.',
      });
    }

    const isCOD =
      String(order.paymentMethod || '').toLowerCase().includes('cod') ||
      String(order.paymentMethod || '').toLowerCase().includes('cash');
    const weight = Math.max(0.1, Number(req.query.weight) || 0.5);
    const length = req.query.length ? Number(req.query.length) : 30;
    const breadth = req.query.breadth ? Number(req.query.breadth) : 25;
    const height = req.query.height ? Number(req.query.height) : 5;

    // Prefer order-specific Shiprocket serviceability (?order_id=...) whenever a Shiprocket order exists,
    // so Shiprocket evaluates the exact pickup pincode, volumetric weight, declared value, and COD/Prepaid mode.
    const svc = await shiprocket.checkServiceability({
      shiprocketOrderId: order.shiprocketOrderId || undefined,
      deliveryPincode,
      weight,
      length,
      breadth,
      height,
      declaredValue: order.total || order.subtotal || undefined,
      cod: isCOD ? 1 : 0,
    });

    return res.json({
      success: true,
      orderNumber: order.orderNumber,
      paymentMode: isCOD ? 'COD' : 'Prepaid',
      ...svc,
      message: svc.serviceable
        ? undefined
        : `No serviceable courier was returned by Shiprocket between ${svc.pickupPincode || 'pickup'} and ${deliveryPincode} for this ${isCOD ? 'COD' : 'Prepaid'} shipment.`,
    });
  } catch (err) {
    console.error(`[Shiprocket] Fetch couriers error: ${shiprocketSync.sanitizeLogMessage(err)}`);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to retrieve available couriers from Shiprocket.',
    });
  }
});

// GET /api/shiprocket/serviceability?pincode=682016&cod=0&weight=0.5
router.get('/serviceability', async (req, res) => {
  try {
    const { pincode, delivery_postcode, weight, cod } = req.query;
    const deliveryPincode = String(pincode || delivery_postcode || '').trim();

    if (!shiprocket.isConfigured()) {
      return res.json({
        success: true,
        configured: false,
        serviceable: true,
        message: 'Shiprocket live serviceability check is inactive (credentials not set).',
      });
    }

    const result = await shiprocket.checkServiceability({
      deliveryPincode,
      weight: weight ? Number(weight) : 0.5,
      cod: cod === '1' || cod === 'true' ? 1 : 0,
    });

    res.json({
      success: true,
      configured: true,
      ...result,
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to check Shiprocket serviceability.',
    });
  }
});

// POST /api/shiprocket/orders/:orderId/ship - Push order to Shiprocket, assign AWB & schedule pickup (Admin)
router.post('/orders/:orderId/ship', adminAuthOrLocal, async (req, res) => {
  try {
    if (!shiprocket.isConfigured()) {
      return res.status(400).json({
        success: false,
        message:
          'Shiprocket API credentials are not configured. Add SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD in izza-backend/.env and restart the backend.',
      });
    }

    const row = await findOrderByParam(req.params.orderId);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = parseOrderRow(row);
    const {
      length = 30,
      breadth = 25,
      height = 5,
      weight = 0.5,
      pickupLocation,
      assignCourier = false,
      courierId,
    } = req.body || {};

    let srOrderId = order.shiprocketOrderId;
    let srShipmentId = order.shiprocketShipmentId;
    let awbCode = isValidAwb(order.trackingNumber) ? order.trackingNumber : null;
    let courierName = order.courierName;
    let trackingUrl = order.trackingUrl;
    let pickupScheduled = false;
    const warnings = [];

    // 1. Create order in Shiprocket if not already created (prevents duplicate shipment creation)
    if (!srOrderId || !srShipmentId) {
      const created = await shiprocket.createAdhocOrder(order, {
        length,
        breadth,
        height,
        weight,
        pickupLocation,
      });
      srOrderId = created.shiprocketOrderId;
      srShipmentId = created.shiprocketShipmentId;
      if (isValidAwb(created.awbCode)) awbCode = created.awbCode;
      if (created.courierName) courierName = created.courierName;
    }

    if (!srOrderId && !srShipmentId) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket did not return an order or shipment ID. Please verify pickup address and order details.',
      });
    }

    // 2. Fetch live order-specific couriers from Shiprocket using the created order_id
    // (guarantees exact pickup pincode, volumetric weight, declared value, and COD/Prepaid matching)
    let couriers = [];
    let recommendedCourier = null;
    let serviceabilityMessage = null;
    if (!awbCode) {
      try {
        const deliveryPincode = String(order.shippingAddress?.pincode || '').replace(/\D/g, '');
        if (deliveryPincode.length === 6) {
          const isCOD =
            String(order.paymentMethod || '').toLowerCase().includes('cod') ||
            String(order.paymentMethod || '').toLowerCase().includes('cash');
          const svc = await shiprocket.checkServiceability({
            shiprocketOrderId: srOrderId || undefined,
            deliveryPincode,
            weight: Number(weight) || 0.5,
            length: Number(length) || 30,
            breadth: Number(breadth) || 25,
            height: Number(height) || 5,
            declaredValue: order.total || order.subtotal || undefined,
            cod: isCOD ? 1 : 0,
          });
          couriers = svc.couriers || [];
          recommendedCourier = svc.recommendedCourier || null;
          if (couriers.length === 0) {
            serviceabilityMessage = `No serviceable courier was returned by Shiprocket between ${svc.pickupPincode || 'pickup'} and ${deliveryPincode} for this ${isCOD ? 'COD' : 'Prepaid'} shipment.`;
          }
        }
      } catch (svcErr) {
        warnings.push('Shipment created, but courier options could not be preloaded.');
      }
    }

    // 3. Assign courier AWB immediately if explicitly requested or courierId supplied
    if ((assignCourier || courierId) && srShipmentId && !awbCode) {
      try {
        const awbResult = await shiprocket.assignAWB(srShipmentId, courierId);
        awbCode = awbResult.awbCode;
        courierName = awbResult.courierName || courierName;
        trackingUrl = awbResult.trackingUrl;
      } catch (awbErr) {
        warnings.push(awbErr.message || 'Order created in Shiprocket, but courier AWB assignment failed.');
      }
    }

    // 4. Schedule pickup automatically only when AWB was assigned during this request
    if ((assignCourier || courierId) && srShipmentId && awbCode) {
      if (!trackingUrl) {
        trackingUrl = `https://shiprocket.co/tracking/${encodeURIComponent(awbCode)}`;
      }
      try {
        const pickupRes = await shiprocket.requestPickup(srShipmentId);
        pickupScheduled = Boolean(pickupRes?.scheduled);
      } catch (pickupErr) {
        warnings.push(pickupErr.message || 'AWB assigned, but pickup scheduling could not be completed automatically.');
      }
    }

    // 5. Update order in TiDB with Shiprocket metadata & status history
    const nextStatus = awbCode ? 'Shipped' : order.status === 'Order Placed' ? 'Packed' : order.status;
    const history = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
    const shipNote = awbCode
      ? `Shipped via Shiprocket (${courierName || 'Courier'}, AWB: ${awbCode}).`
      : `Order pushed to Shiprocket (Shipment ID: ${srShipmentId}).`;
    if (!history.some((h) => h && h.note === shipNote)) {
      history.push({
        status: nextStatus,
        timestamp: new Date().toISOString(),
        note: shipNote,
      });
    }

    await pool.execute(
      `UPDATE orders
       SET shiprocket_order_id = ?,
           shiprocket_shipment_id = ?,
           tracking_number = COALESCE(?, tracking_number),
           courier_name = COALESCE(?, courier_name),
           tracking_url = COALESCE(?, tracking_url),
           status = ?,
           status_history = ?
       WHERE id = ?`,
      [
        srOrderId,
        srShipmentId,
        awbCode || null,
        courierName || null,
        trackingUrl || null,
        nextStatus,
        JSON.stringify(history),
        row.id,
      ]
    );

    // Sync dedicated `shipments` record in MySQL
    await shiprocketSync.upsertShipmentRecord({
      orderId: row.id,
      orderNumber: row.order_number,
      shiprocketOrderId: srOrderId,
      shiprocketShipmentId: srShipmentId,
      awbCode: awbCode || null,
      courierName: courierName || null,
      trackingUrl: trackingUrl || null,
      currentStatus: awbCode ? 'AWB ASSIGNED' : 'NEW',
      mappedOrderStatus: nextStatus,
      source: 'manual',
    });

    const [updatedRows] = await pool.execute('SELECT * FROM orders WHERE id = ?', [row.id]);
    const updated = parseOrderRow(updatedRows[0]);

    res.json({
      success: true,
      message: awbCode
        ? `Shipment created with ${courierName || 'Shiprocket'} (AWB: ${awbCode}).`
        : serviceabilityMessage
          ? `Shiprocket shipment created. ${serviceabilityMessage}`
          : 'Shiprocket shipment created. Select a courier below to generate AWB.',
      pickupScheduled,
      warnings,
      couriers,
      recommendedCourier,
      serviceable: couriers.length > 0 || Boolean(awbCode),
      shiprocket: {
        orderId: srOrderId,
        shipmentId: srShipmentId,
        awbCode,
        courierName,
        trackingUrl,
      },
      order: updated,
    });
  } catch (err) {
    console.error('[Shiprocket] Ship order error:', err);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to create Shiprocket shipment.',
      details: err.details || undefined,
    });
  }
});

// POST /api/shiprocket/orders/:orderId/assign-awb - Assign courier AWB & request pickup for an existing Shiprocket shipment
router.post('/orders/:orderId/assign-awb', adminAuthOrLocal, async (req, res) => {
  try {
    if (!shiprocket.isConfigured()) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket credentials are not configured in izza-backend/.env.',
      });
    }

    const row = await findOrderByParam(req.params.orderId);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    if (!row.shiprocket_shipment_id) {
      return res.status(400).json({
        success: false,
        message: 'This order has not been pushed to Shiprocket yet.',
      });
    }

    const { courierId, courier_company_id, requestPickup: shouldSchedulePickup = false } = req.body || {};
    const requestedCourierId = courierId || courier_company_id ? Number(courierId || courier_company_id) : null;
    const order = parseOrderRow(row);
    const deliveryPincode = String(order.shippingAddress?.pincode || '').replace(/\D/g, '');
    const isCOD =
      String(order.paymentMethod || '').toLowerCase().includes('cod') ||
      String(order.paymentMethod || '').toLowerCase().includes('cash');

    // Always refresh live order-specific courier availability from Shiprocket before AWB assignment
    let latestSvc = null;
    try {
      latestSvc = await shiprocket.checkServiceability({
        shiprocketOrderId: row.shiprocket_order_id || undefined,
        deliveryPincode,
        declaredValue: order.total || order.subtotal || undefined,
        cod: isCOD ? 1 : 0,
      });
    } catch (_) {}

    if (latestSvc) {
      const liveCouriers = latestSvc.couriers || [];
      if (liveCouriers.length === 0) {
        return res.status(400).json({
          success: false,
          noServiceableCourier: true,
          couriers: [],
          recommendedCourier: null,
          message: `No serviceable courier was returned by Shiprocket between ${latestSvc.pickupPincode || 'pickup'} and ${deliveryPincode || 'delivery'} for this ${isCOD ? 'COD' : 'Prepaid'} shipment.`,
        });
      }

      if (
        requestedCourierId &&
        !liveCouriers.some((c) => Number(c.courierId) === Number(requestedCourierId))
      ) {
        return res.status(400).json({
          success: false,
          courierUnavailable: true,
          couriers: liveCouriers,
          recommendedCourier: latestSvc.recommendedCourier,
          message: `Selected courier is not available between ${latestSvc.pickupPincode || 'pickup'} and ${deliveryPincode || 'delivery'} for this shipment. Please select from the ${liveCouriers.length} available courier${liveCouriers.length === 1 ? '' : 's'} below.`,
        });
      }
    }

    const finalCourierId =
      requestedCourierId || latestSvc?.recommendedCourier?.courierId || undefined;

    let awbResult;
    try {
      awbResult = await shiprocket.assignAWB(row.shiprocket_shipment_id, finalCourierId);
    } catch (assignErr) {
      // Return latest live couriers alongside the Shiprocket error so admin can immediately pick another courier
      return res.status(assignErr.statusCode || 400).json({
        success: false,
        courierUnavailable: true,
        couriers: latestSvc?.couriers || [],
        recommendedCourier: latestSvc?.recommendedCourier || null,
        message: assignErr.message || 'Selected courier could not be assigned. Please select another available courier.',
      });
    }

    let pickupScheduled = false;
    let pickupMessage = null;
    if (shouldSchedulePickup) {
      try {
        const pickupRes = await shiprocket.requestPickup(row.shiprocket_shipment_id);
        pickupScheduled = Boolean(pickupRes?.scheduled);
        pickupMessage = pickupRes?.message || null;
      } catch (pickupErr) {
        pickupMessage = pickupErr.message || null;
      }
    }

    const history = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
    history.push({
      status: 'Shipped',
      timestamp: new Date().toISOString(),
      note: `AWB assigned via Shiprocket (${awbResult.courierName || 'Courier'}, AWB: ${awbResult.awbCode}).`,
    });

    await pool.execute(
      `UPDATE orders
       SET tracking_number = ?,
           courier_name = ?,
           tracking_url = ?,
           status = 'Shipped',
           status_history = ?
       WHERE id = ?`,
      [
        awbResult.awbCode,
        awbResult.courierName,
        awbResult.trackingUrl,
        JSON.stringify(history),
        row.id,
      ]
    );

    await shiprocketSync.upsertShipmentRecord({
      orderId: row.id,
      orderNumber: row.order_number,
      shiprocketOrderId: row.shiprocket_order_id,
      shiprocketShipmentId: row.shiprocket_shipment_id,
      awbCode: awbResult.awbCode,
      courierName: awbResult.courierName,
      trackingUrl: awbResult.trackingUrl,
      currentStatus: 'AWB ASSIGNED',
      mappedOrderStatus: 'Shipped',
      source: 'manual',
    });

    const [updatedRows] = await pool.execute('SELECT * FROM orders WHERE id = ?', [row.id]);
    res.json({
      success: true,
      message: `AWB ${awbResult.awbCode} generated (${awbResult.courierName || 'Shiprocket'}).`,
      pickupScheduled,
      pickupMessage,
      order: parseOrderRow(updatedRows[0]),
    });
  } catch (err) {
    console.error(`[Shiprocket] Assign AWB error: ${shiprocketSync.sanitizeLogMessage(err)}`);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to assign AWB.',
    });
  }
});

// POST /api/shiprocket/orders/:orderId/pickup - Schedule courier pickup for an AWB-assigned shipment (Admin)
router.post('/orders/:orderId/pickup', adminAuthOrLocal, async (req, res) => {
  try {
    if (!shiprocket.isConfigured()) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket credentials are not configured on the server.',
      });
    }

    const row = await findOrderByParam(req.params.orderId);
    if (!row || !row.shiprocket_shipment_id) {
      return res.status(400).json({
        success: false,
        message: 'No Shiprocket shipment found for this order.',
      });
    }

    if (!isValidAwb(row.tracking_number)) {
      return res.status(400).json({
        success: false,
        message: 'Generate an AWB before scheduling pickup.',
      });
    }

    const pickupRes = await shiprocket.requestPickup(row.shiprocket_shipment_id);
    const order = parseOrderRow(row);
    const history = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
    const pickupNote = `Shiprocket pickup scheduled${pickupRes.pickupScheduledDate ? ` for ${pickupRes.pickupScheduledDate}` : ''}${pickupRes.pickupTokenNumber ? ` (Token: ${pickupRes.pickupTokenNumber})` : ''}.`;

    if (!history.some((h) => h && h.note === pickupNote)) {
      history.push({
        status: order.status || 'Shipped',
        timestamp: new Date().toISOString(),
        note: pickupNote,
      });
      await pool.execute(
        'UPDATE orders SET status_history = ? WHERE id = ?',
        [JSON.stringify(history), row.id]
      );
    }

    await shiprocketSync.upsertShipmentRecord({
      orderId: row.id,
      orderNumber: row.order_number,
      shiprocketOrderId: row.shiprocket_order_id,
      shiprocketShipmentId: row.shiprocket_shipment_id,
      awbCode: row.tracking_number,
      courierName: row.courier_name,
      trackingUrl: row.tracking_url,
      currentStatus: 'PICKUP SCHEDULED',
      currentStatusId: 3,
      mappedOrderStatus: order.status || 'Shipped',
      source: 'manual',
    });

    const [updatedRows] = await pool.execute('SELECT * FROM orders WHERE id = ?', [row.id]);
    res.json({
      success: true,
      pickupScheduled: true,
      pickupTokenNumber: pickupRes.pickupTokenNumber,
      pickupScheduledDate: pickupRes.pickupScheduledDate,
      message: pickupRes.message || 'Courier pickup scheduled successfully.',
      order: parseOrderRow(updatedRows[0]),
    });
  } catch (err) {
    console.error(`[Shiprocket] Schedule pickup error: ${shiprocketSync.sanitizeLogMessage(err)}`);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to schedule courier pickup.',
    });
  }
});

// POST /api/shiprocket/orders/:orderId/label - Generate shipping label PDF URL (Admin)
router.post('/orders/:orderId/label', adminAuthOrLocal, async (req, res) => {
  try {
    const row = await findOrderByParam(req.params.orderId);
    if (!row || !row.shiprocket_shipment_id) {
      return res.status(400).json({
        success: false,
        message: 'No Shiprocket shipment found for this order.',
      });
    }

    const label = await shiprocket.generateLabel(row.shiprocket_shipment_id);
    if (!label.labelUrl) {
      return res.status(400).json({
        success: false,
        message: 'Label URL not available yet. Ensure an AWB has been assigned first.',
      });
    }

    res.json({
      success: true,
      labelUrl: label.labelUrl,
    });
  } catch (err) {
    console.error('[Shiprocket] Generate label error:', err);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to generate shipping label.',
    });
  }
});

// POST /api/shiprocket/orders/:orderId/cancel - Cancel Shiprocket order with atomic stock restoration (Admin)
router.post('/orders/:orderId/cancel', adminAuthOrLocal, async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const row = await findOrderByParam(req.params.orderId);
    if (!row || !row.shiprocket_order_id) {
      connection.release();
      return res.status(400).json({
        success: false,
        message: 'No Shiprocket order found for this order.',
      });
    }

    await shiprocket.cancelShiprocketOrder(row.shiprocket_order_id);

    await connection.beginTransaction();
    const [lockedRows] = await connection.execute(
      'SELECT * FROM orders WHERE id = ? LIMIT 1 FOR UPDATE',
      [row.id]
    );
    const lockedOrder = lockedRows[0] || row;

    const restoreResult = await inventory.restoreOrderStockInTransaction(connection, lockedOrder, {
      restoredBy: 'admin',
      reason: 'Shipment cancelled in Shiprocket',
    });

    const order = parseOrderRow(lockedOrder);
    const history = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
    const restoreSuffix = restoreResult.restored
      ? ` (${restoreResult.totalUnitsRestored} unit${restoreResult.totalUnitsRestored === 1 ? '' : 's'} restored to stock)`
      : '';
    history.push({
      status: 'Cancelled',
      timestamp: new Date().toISOString(),
      note: `Shipment cancelled in Shiprocket.${restoreSuffix}`,
    });

    await connection.execute(
      `UPDATE orders
       SET status = 'Cancelled',
           status_history = ?,
           stock_deducted = IF(? = TRUE, FALSE, stock_deducted),
           stock_restored = IF(? = TRUE, TRUE, stock_restored),
           stock_restored_at = IF(? = TRUE AND stock_restored_at IS NULL, NOW(), stock_restored_at)
       WHERE id = ?`,
      [
        JSON.stringify(history),
        restoreResult.restored,
        restoreResult.restored,
        restoreResult.restored,
        row.id,
      ]
    );

    await shiprocketSync.upsertShipmentRecord(
      {
        orderId: row.id,
        orderNumber: row.order_number,
        shiprocketOrderId: row.shiprocket_order_id,
        shiprocketShipmentId: row.shiprocket_shipment_id,
        awbCode: row.tracking_number,
        courierName: row.courier_name,
        trackingUrl: row.tracking_url,
        currentStatus: 'CANCELED',
        currentStatusId: 8,
        mappedOrderStatus: 'Cancelled',
        source: 'manual',
      },
      connection
    );

    await connection.commit();
    connection.release();

    const [updatedRows] = await pool.execute('SELECT * FROM orders WHERE id = ?', [row.id]);
    const [allProducts] = await pool.execute('SELECT * FROM products');
    const updatedProducts = productsRoute.formatProductsWithVariants
      ? await productsRoute.formatProductsWithVariants(allProducts)
      : allProducts.map(productsRoute.formatProduct || ((p) => p));

    res.json({
      success: true,
      message: restoreResult.restored
        ? `Shiprocket shipment cancelled and ${restoreResult.totalUnitsRestored} unit${restoreResult.totalUnitsRestored === 1 ? '' : 's'} restored to stock.`
        : 'Shiprocket shipment cancelled.',
      stockRestored: restoreResult.restored,
      totalUnitsRestored: restoreResult.totalUnitsRestored,
      restoredItems: restoreResult.restoredItems,
      order: parseOrderRow(updatedRows[0]),
      updatedProducts,
    });
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {}
    connection.release();
    console.error(`[Shiprocket] Cancel error: ${shiprocketSync.sanitizeLogMessage(err)}`);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to cancel Shiprocket shipment.',
    });
  }
});

// GET /api/shiprocket/track/:awb - Live + MySQL-persisted Shiprocket courier tracking with automatic fallback polling
router.get('/track/:awb', async (req, res) => {
  try {
    const awb = String(req.params.awb || '').trim();
    if (!awb) {
      return res.status(400).json({ success: false, message: 'AWB number is required.' });
    }

    const stored = await shiprocketSync.getStoredTrackingByAwb(awb);
    const matchingOrder = await shiprocketSync.findMatchingOrder({ awb });

    const isTerminal =
      matchingOrder &&
      (matchingOrder.status === 'Delivered' || matchingOrder.status === 'Cancelled');

    // Determine whether stored data is stale (> 15 min since last webhook or poll) and needs fallback polling
    const staleThresholdMs = 15 * 60 * 1000;
    const lastWebhookMs = stored?.shipment?.last_webhook_at
      ? new Date(stored.shipment.last_webhook_at).getTime()
      : 0;
    const lastPolledMs = stored?.shipment?.last_polled_at
      ? new Date(stored.shipment.last_polled_at).getTime()
      : 0;
    const latestSyncMs = Math.max(lastWebhookMs || 0, lastPolledMs || 0);
    const needsFallbackPoll =
      !isTerminal &&
      shiprocket.isConfigured() &&
      (!stored || stored.tracking.activities.length === 0 || Date.now() - latestSyncMs > staleThresholdMs);

    if (needsFallbackPoll) {
      try {
        if (matchingOrder) {
          await shiprocketSync.pollSingleShipmentByOrder(matchingOrder);
          const refreshed = await shiprocketSync.getStoredTrackingByAwb(awb);
          if (refreshed) {
            return res.json({
              success: true,
              configured: true,
              source: 'poll',
              tracking: refreshed.tracking,
            });
          }
        } else {
          const live = await shiprocket.trackByAWB(awb);
          return res.json({
            success: true,
            configured: true,
            source: 'live',
            tracking: live,
          });
        }
      } catch (pollErr) {
        // Log safely without exposing credentials or customer PII; serve stored history if available
        console.error(
          `[Shiprocket Track] Fallback poll error for AWB ${awb}: ${shiprocketSync.sanitizeLogMessage(pollErr)}`
        );
      }
    }

    if (stored) {
      return res.json({
        success: true,
        configured: shiprocket.isConfigured(),
        source: 'database',
        tracking: stored.tracking,
      });
    }

    return res.json({
      success: true,
      configured: shiprocket.isConfigured(),
      tracking: null,
    });
  } catch (err) {
    console.error(
      `[Shiprocket Track] Error: ${shiprocketSync.sanitizeLogMessage(err)}`
    );
    res.status(err.statusCode || 500).json({
      success: false,
      message: 'Unable to fetch Shiprocket tracking right now.',
    });
  }
});

// POST /api/shiprocket/sync-tracking - Manual / cron trigger for fallback polling of active shipments (Admin)
router.post('/sync-tracking', adminAuthOrLocal, async (req, res) => {
  try {
    if (!shiprocket.isConfigured()) {
      return res.status(400).json({
        success: false,
        message: 'Shiprocket credentials are not configured.',
      });
    }

    const { orderId, maxAgeMinutes = 0, limit = 25 } = req.body || {};

    if (orderId) {
      const row = await findOrderByParam(String(orderId));
      if (!row) {
        return res.status(404).json({ success: false, message: 'Order not found.' });
      }
      if (!row.tracking_number) {
        return res.status(400).json({
          success: false,
          message: 'Order does not have an assigned Shiprocket AWB yet.',
        });
      }
      const polled = await shiprocketSync.pollSingleShipmentByOrder(row);
      return res.json({
        success: true,
        message: 'Shipment tracking synced from Shiprocket.',
        result: polled?.syncResult || null,
      });
    }

    const summary = await shiprocketSync.pollPendingShipments({
      maxAgeMinutes: Number(maxAgeMinutes) || 0,
      limit: Number(limit) || 25,
    });

    return res.json({
      success: true,
      message: 'Fallback tracking sync completed.',
      ...summary,
    });
  } catch (err) {
    console.error(`[Shiprocket Sync] Error: ${shiprocketSync.sanitizeLogMessage(err)}`);
    res.status(err.statusCode || 500).json({
      success: false,
      message: 'Failed to sync shipment tracking.',
    });
  }
});

// POST /api/shiprocket/webhook - Secure Shiprocket webhook endpoint for real-time shipment status updates
router.post('/webhook', async (req, res) => {
  try {
    // 1. Authenticate incoming webhook request via constant-time x-api-key verification
    const authCheck = shiprocketSync.verifyWebhookRequest(req);
    if (!authCheck.valid) {
      console.warn(
        `[Shiprocket Webhook] Rejected unauthorized request (${authCheck.statusCode}).`
      );
      return res.status(authCheck.statusCode).json({
        success: false,
        message: authCheck.message,
      });
    }

    // 2. Validate webhook payload shape
    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid webhook payload.',
      });
    }

    const awb = payload.awb ? String(payload.awb).trim() : null;
    const orderNumber = payload.order_id ? String(payload.order_id).trim() : null;
    const shiprocketOrderId = payload.sr_order_id ? String(payload.sr_order_id).trim() : null;
    const shiprocketShipmentId = payload.shipment_id ? String(payload.shipment_id).trim() : null;

    if (!awb && !orderNumber && !shiprocketOrderId && !shiprocketShipmentId) {
      return res.status(400).json({
        success: false,
        message: 'Webhook payload missing shipment identifiers (awb or order_id).',
      });
    }

    // 3. Locate matching order in MySQL
    const orderRow = await shiprocketSync.findMatchingOrder({
      orderNumber,
      shiprocketOrderId,
      shiprocketShipmentId,
      awb,
    });

    if (!orderRow) {
      // Return 200 so Shiprocket does not keep retrying webhooks for unknown/test orders
      return res.status(200).json({
        success: true,
        matched: false,
        message: 'No matching order found; webhook acknowledged.',
      });
    }

    // 4. Idempotently update `shipments`, `shipment_tracking_history`, and `orders`
    const result = await shiprocketSync.processTrackingUpdate({
      orderRow,
      payload,
      source: 'webhook',
    });

    return res.status(200).json({
      success: true,
      matched: result.matched,
      duplicate: result.duplicate,
      insertedEvents: result.insertedEvents,
      orderNumber: result.orderNumber,
      orderStatus: result.orderStatus,
    });
  } catch (err) {
    // Log strictly sanitized error info — never log raw body, customer info, or API secrets
    console.error(
      `[Shiprocket Webhook] Processing failed: ${shiprocketSync.sanitizeLogMessage(err)}`
    );
    return res.status(500).json({
      success: false,
      message: 'Failed to process Shiprocket webhook.',
    });
  }
});

module.exports = router;
