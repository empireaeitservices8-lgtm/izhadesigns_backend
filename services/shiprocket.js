const SHIPROCKET_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';

// In-memory auth token cache (Shiprocket tokens are valid for 10 days; refresh after 9 days)
let cachedToken = null;
let tokenExpiresAt = 0;

function getConfig() {
  return {
    email: (process.env.SHIPROCKET_EMAIL || '').trim(),
    password: (process.env.SHIPROCKET_PASSWORD || '').trim(),
    pickupLocation: (process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary').trim(),
    pickupPincode: (process.env.SHIPROCKET_PICKUP_PINCODE || '682001').trim(),
    webhookToken: (process.env.SHIPROCKET_WEBHOOK_TOKEN || '').trim(),
    pollEnabled: String(process.env.SHIPROCKET_POLL_ENABLED || 'true').toLowerCase() !== 'false',
    pollIntervalMinutes: Math.max(5, Number(process.env.SHIPROCKET_POLL_INTERVAL_MINUTES) || 30),
    autoCreate: String(process.env.SHIPROCKET_AUTO_CREATE || 'false').toLowerCase() === 'true',
  };
}

function isConfigured() {
  const { email, password } = getConfig();
  return Boolean(email && password);
}

async function getAuthToken(forceRefresh = false) {
  const { email, password } = getConfig();
  if (!email || !password) {
    const err = new Error(
      'Shiprocket credentials are not configured. Set SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD in izza-backend/.env.'
    );
    err.statusCode = 400;
    throw err;
  }

  const now = Date.now();
  if (!forceRefresh && cachedToken && now < tokenExpiresAt) {
    return cachedToken;
  }

  const res = await fetch(`${SHIPROCKET_BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    cachedToken = null;
    tokenExpiresAt = 0;
    const err = new Error(data.message || 'Shiprocket authentication failed. Check API email & password.');
    err.statusCode = res.status === 401 || res.status === 403 ? 401 : 502;
    err.details = data;
    throw err;
  }

  cachedToken = data.token;
  // Cache for 9 days (Shiprocket tokens expire in 10 days / 240h)
  tokenExpiresAt = now + 9 * 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function shiprocketRequest(endpoint, options = {}, retried = false) {
  const token = await getAuthToken(retried);
  const url = endpoint.startsWith('http') ? endpoint : `${SHIPROCKET_BASE_URL}${endpoint}`;

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  // If token expired prematurely, refresh once and retry
  if (res.status === 401 && !retried) {
    cachedToken = null;
    tokenExpiresAt = 0;
    return shiprocketRequest(endpoint, options, true);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      data.message ||
      (data.errors && typeof data.errors === 'object'
        ? Object.values(data.errors).flat().join('; ')
        : null) ||
      `Shiprocket API error (${res.status})`;
    const err = new Error(errMsg);
    err.statusCode = res.status >= 400 && res.status < 500 ? res.status : 502;
    err.details = data;
    throw err;
  }

  return data;
}

function formatShiprocketDate(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const valid = isNaN(d.getTime()) ? new Date() : d;
  const pad = (n) => String(n).padStart(2, '0');
  return `${valid.getFullYear()}-${pad(valid.getMonth() + 1)}-${pad(valid.getDate())} ${pad(valid.getHours())}:${pad(valid.getMinutes())}`;
}

function splitName(fullName) {
  const parts = String(fullName || 'Customer').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: 'Customer', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

function cleanIndianPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/**
 * Check courier serviceability & estimated delivery days for a destination PIN code
 */
async function checkServiceability({ deliveryPincode, pickupPincode, weight = 0.5, cod = 0 }) {
  const cfg = getConfig();
  const pickup = String(pickupPincode || cfg.pickupPincode || '682001').replace(/\D/g, '');
  const delivery = String(deliveryPincode || '').replace(/\D/g, '');

  if (delivery.length !== 6) {
    const err = new Error('Please provide a valid 6-digit delivery PIN code.');
    err.statusCode = 400;
    throw err;
  }

  const params = new URLSearchParams({
    pickup_postcode: pickup,
    delivery_postcode: delivery,
    weight: String(Math.max(0.1, Number(weight) || 0.5)),
    cod: cod ? '1' : '0',
  });

  const data = await shiprocketRequest(`/courier/serviceability/?${params.toString()}`);
  const couriers = data?.data?.available_courier_companies || [];

  const recommendedId = data?.data?.recommended_courier_company_id;
  const recommended =
    couriers.find((c) => c.courier_company_id === recommendedId) ||
    [...couriers].sort((a, b) => Number(a.rate || 9999) - Number(b.rate || 9999))[0] ||
    null;

  return {
    serviceable: couriers.length > 0,
    pickupPincode: pickup,
    deliveryPincode: delivery,
    couriersCount: couriers.length,
    recommendedCourier: recommended
      ? {
          courierId: recommended.courier_company_id,
          courierName: recommended.courier_name,
          rate: Number(recommended.rate || 0),
          etd: recommended.etd || null,
          estimatedDeliveryDays: recommended.estimated_delivery_days || null,
          codAvailable: Boolean(recommended.cod),
        }
      : null,
    couriers: couriers.slice(0, 8).map((c) => ({
      courierId: c.courier_company_id,
      courierName: c.courier_name,
      rate: Number(c.rate || 0),
      etd: c.etd || null,
      estimatedDeliveryDays: c.estimated_delivery_days || null,
      rating: c.rating || null,
    })),
  };
}

/**
 * Create an adhoc order in Shiprocket from an Izha Blooms order record
 */
async function createAdhocOrder(order, dimensions = {}) {
  const cfg = getConfig();
  const addr = order.shippingAddress || {};
  const { first, last } = splitName(addr.name || order.customerName);
  const phone = cleanIndianPhone(addr.phone || order.customerPhone);
  const email =
    order.customerEmail && order.customerEmail.includes('@')
      ? order.customerEmail.trim()
      : 'customer@izhablooms.in';

  const rawItems = Array.isArray(order.items) ? order.items : [];
  const orderItems = rawItems.map((it, idx) => {
    const skuBase = `${it.id || `ITEM${idx + 1}`}-${it.size || 'STD'}`
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 48);
    return {
      name: String(it.name || 'Izha Blooms Apparel').slice(0, 120),
      sku: skuBase || `IZH-${idx + 1}`,
      units: Math.max(1, Number(it.qty) || 1),
      selling_price: Math.max(1, Number(it.price) || 1),
      discount: 0,
      tax: 0,
      hsn: 6204,
    };
  });

  if (orderItems.length === 0) {
    const err = new Error('Cannot create Shiprocket order without order items.');
    err.statusCode = 400;
    throw err;
  }

  const itemsSubTotal = orderItems.reduce(
    (sum, item) => sum + item.selling_price * item.units,
    0
  );

  const isCOD =
    String(order.paymentMethod || '').toLowerCase().includes('cod') ||
    String(order.paymentMethod || '').toLowerCase().includes('cash');

  const payload = {
    order_id: String(order.orderNumber || order.id),
    order_date: formatShiprocketDate(order.createdAt),
    pickup_location: dimensions.pickupLocation || cfg.pickupLocation || 'Primary',
    billing_customer_name: first,
    billing_last_name: last,
    billing_address: String(addr.line || addr.address || 'Address on file').slice(0, 190),
    billing_city: String(addr.city || 'Kochi').slice(0, 60),
    billing_pincode: String(addr.pincode || '').replace(/\D/g, '').slice(0, 6),
    billing_state: String(addr.state || 'Kerala').slice(0, 60),
    billing_country: 'India',
    billing_email: email,
    billing_phone: phone,
    shipping_is_billing: true,
    order_items: orderItems,
    payment_method: isCOD ? 'COD' : 'Prepaid',
    shipping_charges: Math.max(0, Number(order.shippingFee) || 0),
    giftwrap_charges: 0,
    transaction_charges: 0,
    total_discount: Math.max(0, Number(order.discount) || 0),
    sub_total: itemsSubTotal,
    length: Math.max(1, Number(dimensions.length) || 30),
    breadth: Math.max(1, Number(dimensions.breadth) || 25),
    height: Math.max(1, Number(dimensions.height) || 5),
    weight: Math.max(0.1, Number(dimensions.weight) || 0.5),
  };

  const data = await shiprocketRequest('/orders/create/adhoc', {
    method: 'POST',
    body: payload,
  });

  return {
    shiprocketOrderId: data.order_id ? String(data.order_id) : null,
    shiprocketShipmentId: data.shipment_id ? String(data.shipment_id) : null,
    status: data.status || 'NEW',
    awbCode: data.awb_code ? String(data.awb_code) : null,
    courierName: data.courier_name || null,
    raw: data,
  };
}

/**
 * Assign a courier and generate AWB code for a Shiprocket shipment
 */
async function assignAWB(shipmentId, courierId) {
  const body = { shipment_id: Number(shipmentId) };
  if (courierId) body.courier_id = Number(courierId);

  const data = await shiprocketRequest('/courier/assign/awb', {
    method: 'POST',
    body,
  });

  const info = data?.response?.data || data?.data || data;
  const awbCode = info?.awb_code ? String(info.awb_code) : null;
  const courierName = info?.courier_name || null;

  if (data?.awb_assign_status === 0 || !awbCode) {
    const msg =
      data?.response?.data?.awb_assign_error ||
      data?.message ||
      'Unable to assign courier AWB automatically. You can assign a courier in Shiprocket dashboard.';
    const err = new Error(msg);
    err.statusCode = 400;
    err.details = data;
    throw err;
  }

  return {
    awbCode,
    courierName,
    trackingUrl: `https://shiprocket.co/tracking/${encodeURIComponent(awbCode)}`,
    raw: data,
  };
}

/**
 * Schedule courier pickup for a shipment
 */
async function requestPickup(shipmentId) {
  return shiprocketRequest('/courier/generate/pickup', {
    method: 'POST',
    body: { shipment_id: [Number(shipmentId)] },
  });
}

/**
 * Generate printable shipping label PDF URL
 */
async function generateLabel(shipmentId) {
  const data = await shiprocketRequest('/courier/generate/label', {
    method: 'POST',
    body: { shipment_id: [Number(shipmentId)] },
  });
  return {
    labelUrl: data.label_url || null,
    raw: data,
  };
}

/**
 * Generate printable invoice PDF URL
 */
async function generateInvoice(shiprocketOrderId) {
  const data = await shiprocketRequest('/orders/print/invoice', {
    method: 'POST',
    body: { ids: [Number(shiprocketOrderId)] },
  });
  return {
    invoiceUrl: data.invoice_url || null,
    raw: data,
  };
}

/**
 * Cancel an order in Shiprocket
 */
async function cancelShiprocketOrder(shiprocketOrderId) {
  return shiprocketRequest('/orders/cancel', {
    method: 'POST',
    body: { ids: [Number(shiprocketOrderId)] },
  });
}

/**
 * Fetch live tracking details from Shiprocket by AWB code
 */
async function trackByAWB(awbCode) {
  const data = await shiprocketRequest(`/courier/track/awb/${encodeURIComponent(awbCode)}`);
  const trackingData = data?.tracking_data || {};
  const shipmentTrack = Array.isArray(trackingData.shipment_track)
    ? trackingData.shipment_track[0] || {}
    : {};
  const activities = Array.isArray(trackingData.shipment_track_activities)
    ? trackingData.shipment_track_activities
    : [];

  return {
    trackStatus: trackingData.track_status,
    shipmentStatus: trackingData.shipment_status,
    currentStatus: shipmentTrack.current_status || null,
    awbCode: shipmentTrack.awb_code || awbCode,
    courierName: shipmentTrack.courier_name || null,
    etd: trackingData.etd || shipmentTrack.edd || null,
    trackingUrl: trackingData.track_url || `https://shiprocket.co/tracking/${encodeURIComponent(awbCode)}`,
    activities: activities.map((a) => ({
      date: a.date || '',
      status: a.status || a['sr-status-label'] || '',
      activity: a.activity || '',
      location: a.location || '',
    })),
  };
}

/**
 * Map Shiprocket numeric status IDs and status labels to Izha Blooms order statuses
 */
function mapShiprocketStatus(srStatus, srStatusId) {
  const numId = srStatusId !== undefined && srStatusId !== null && srStatusId !== ''
    ? Number(srStatusId)
    : null;

  if (numId !== null && !Number.isNaN(numId)) {
    if (numId === 7 || numId === 23) return 'Delivered';
    if (numId === 17) return 'Out for Delivery';
    if ([6, 18, 22, 38, 42].includes(numId)) return 'Shipped';
    if ([1, 2, 3, 4, 5, 15, 19].includes(numId)) return 'Packed';
    if ([8, 10, 16].includes(numId)) return 'Cancelled';
  }

  const norm = String(srStatus || '').toUpperCase().trim();
  if (!norm) return null;

  if (norm.includes('DELIVERED') && !norm.includes('UNDELIVERED') && !norm.includes('RTO')) {
    return 'Delivered';
  }
  if (norm.includes('OUT FOR DELIVERY')) {
    return 'Out for Delivery';
  }
  if (
    norm.includes('IN TRANSIT') ||
    norm.includes('SHIPPED') ||
    norm.includes('PICKED UP') ||
    norm.includes('REACHED AT DESTINATION') ||
    norm.includes('DISPATCHED')
  ) {
    return 'Shipped';
  }
  if (
    norm.includes('PICKUP SCHEDULED') ||
    norm.includes('PICKUP GENERATED') ||
    norm.includes('READY TO SHIP') ||
    norm.includes('MANIFEST') ||
    norm.includes('AWB ASSIGNED')
  ) {
    return 'Packed';
  }
  if (norm.includes('CANCEL') || norm.includes('RTO DELIVERED')) {
    return 'Cancelled';
  }
  return null;
}

module.exports = {
  getConfig,
  isConfigured,
  getAuthToken,
  checkServiceability,
  createAdhocOrder,
  assignAWB,
  requestPickup,
  generateLabel,
  generateInvoice,
  cancelShiprocketOrder,
  trackByAWB,
  mapShiprocketStatus,
};
