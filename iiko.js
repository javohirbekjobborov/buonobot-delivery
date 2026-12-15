// iiko Cloud API client
// Hujjat: https://api-ru.iiko.services/docs
const BASE = (process.env.IIKO_BASE_URL || 'https://api-ru.iiko.services').replace(/\/+$/, '');

// API kalit (iikoWeb → «Интеграции → API ключи»). Yangi tartibda token olish uchun yana
// iiko Developer Portal (public-api.iikoweb.ru/portal) ilovasining appId va clientSecret'i kerak.
const API_LOGIN = process.env.IIKO_API_LOGIN || '';
const APP_ID = (process.env.IIKO_APP_ID || '').trim();
const CLIENT_SECRET = (process.env.IIKO_CLIENT_SECRET || '').trim();
const AUTH_V2 = !!(APP_ID && CLIENT_SECRET);
const ORG_ID = process.env.IIKO_ORGANIZATION_ID || '';
const TERMINAL_GROUP_ID = process.env.IIKO_TERMINAL_GROUP_ID || '';
const CRM_ENABLED = (process.env.IIKO_CRM_ENABLED || 'false').toLowerCase() === 'true';

let tokenCache = { token: null, exp: 0 };

// Node fetch standart holatda "Accept-Language: *" yuboradi — iiko /api/2/menu/by_id
// bu qiymatda HTTP 500 (HTML xato sahifasi) qaytaradi va web menyu sinxroni butunlay
// to'xtaydi. Shuning uchun tilni aniq ko'rsatamiz.
const ACCEPT_LANGUAGE = process.env.IIKO_LANGUAGE || 'ru';

function isConfigured() { return !!(API_LOGIN && ORG_ID); }

// iiko xato matni ko'pincha API login'ni o'z ichiga oladi ("Login XXX is ...") — log va guruhga chiqmasin
function redact(s) {
  let t = String(s == null ? '' : s);
  for (const secret of [API_LOGIN, CLIENT_SECRET]) if (secret) t = t.split(secret).join('***');
  return t;
}
// Javob tanasidan qisqa sabab: JSON errorDescription/message, bo'lmasa matnning boshi (masalan, HTML xato sahifasi)
function errorDetail(text) {
  let d = '';
  try { const j = JSON.parse(text); d = j.errorDescription || j.message || j.errorCode || ''; } catch (e) {}
  if (!d) d = String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return redact(d).slice(0, 200);
}

// Telefonni iiko uchun xalqaro formatga keltiramiz (+998XXXXXXXXX).
// iiko "+" bilan boshlanmagan raqamni rad etadi: "Phone number must begin with symbol +".
function normalizePhone(raw) {
  if (raw === undefined || raw === null) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 9) {
    // Lokal UZ raqami: 901234567 -> 998901234567
    digits = '998' + digits;
  } else if (digits.length === 12 && digits.startsWith('998')) {
    // 998901234567 -> shundayligicha
  }
  // Boshqa uzunliklar bor holicha qoladi, faqat "+" kafolatlanadi
  return '+' + digits;
}

// JWT'dagi exp (soniya) — bo'lmasa null
function jwtExpMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return payload && payload.exp ? payload.exp * 1000 : null;
  } catch (e) { return null; }
}

// Token: yangi tartib — /api/v2/access_token {appId, clientSecret, apiKey}, 1 soatlik JWT;
// eski tartib — /api/1/access_token {apiLogin}. iiko eski tartibni yangi API kalitlar uchun yopgan.
async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const res = await fetch(BASE + (AUTH_V2 ? '/api/v2/access_token' : '/api/1/access_token'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Language': ACCEPT_LANGUAGE,
      'User-Agent': 'BuonoBotDelivery/1.0 (Node.js)'
    },
    body: JSON.stringify(AUTH_V2 ? { appId: APP_ID, clientSecret: CLIENT_SECRET, apiKey: API_LOGIN } : { apiLogin: API_LOGIN })
  });
  if (!res.ok) {
    // Sababi javob tanasida: 401 — kalit/secret noto'g'ri, 403 — ruxsat yo'q yoki eski tartib yopilgan
    let detail = errorDetail(await res.text().catch(() => ''));
    if (!AUTH_V2 && /v2\/access_token/.test(detail)) {
      detail += " — Railway Variables'ga IIKO_APP_ID va IIKO_CLIENT_SECRET qo'shing (iiko Developer Portal ilovasi)";
    }
    const err = new Error('iiko token http ' + res.status + (detail ? ': ' + detail : ''));
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  if (!data.token) throw new Error('iiko token missing');
  // Token ~1 soat amal qiladi: 50 daqiqada yoki JWT exp'dan 5 daqiqa oldin yangilaymiz (qaysi biri oldin bo'lsa)
  let exp = Date.now() + 50 * 60 * 1000;
  const jwtExp = jwtExpMs(data.token);
  if (jwtExp && jwtExp - 5 * 60 * 1000 < exp) exp = Math.max(Date.now() + 60 * 1000, jwtExp - 5 * 60 * 1000);
  tokenCache = { token: data.token, exp };
  return data.token;
}

async function call(path, body, retry = true) {
  const token = await getToken();
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/json',
      'Accept-Language': ACCEPT_LANGUAGE,
      'User-Agent': 'BuonoBotDelivery/1.0 (Node.js; +https://buonobot-delivery-production.up.railway.app)'
    },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch(e) { data = { _raw: text }; }
  if (!res.ok) {
    // 401 → token eskirgan, qayta urinamiz
    if (res.status === 401 && retry) {
      tokenCache.token = null;
      return call(path, body, false);
    }
    const err = new Error('iiko ' + path + ' http ' + res.status + ': ' + redact(data.errorDescription || data.message || data.errorCode || text.slice(0, 200)));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function getNomenclature() {
  return call('/api/1/nomenclature', { organizationId: ORG_ID });
}

// External Menu (Внешнее меню) — yetkazib berish uchun
async function listExternalMenus() {
  return call('/api/2/menu', { organizationIds: [ORG_ID] });
}

async function getExternalMenu(externalMenuId) {
  return call('/api/2/menu/by_id', { externalMenuId: String(externalMenuId), organizationIds: [ORG_ID] });
}

async function getTerminalGroups() {
  return call('/api/1/terminal_groups', { organizationIds: [ORG_ID] });
}

async function getPaymentTypes() {
  return call('/api/1/payment_types', { organizationIds: [ORG_ID] });
}

// Buyurtmani iiko-ga yuborish
// Hujjat: /api/1/deliveries/create
// payload: {phone, name, items:[{iikoProductId, amount}], address, comment, deliveryDate}
async function createDelivery(payload) {
  if (!isConfigured()) throw new Error('iiko not configured');
  if (!TERMINAL_GROUP_ID) throw new Error('IIKO_TERMINAL_GROUP_ID missing');

  const items = (payload.items || []).filter(i => i.iikoProductId && i.amount > 0).map(i => {
    const it = { productId: i.iikoProductId, amount: i.amount, type: 'Product', comment: i.comment || '' };
    // Aksiya: narx menyudagidan farqli yuboriladi (sovg'a — 0)
    if (typeof i.price === 'number') it.price = i.price;
    return it;
  });
  if (!items.length) throw new Error('No iiko items to send');

  const body = {
    organizationId: ORG_ID,
    terminalGroupId: TERMINAL_GROUP_ID,
    createOrderSettings: { mode: 'Async' },
    order: {
      phone: normalizePhone(payload.phone),
      customer: payload.customerName ? { name: payload.customerName, type: 'regular' } : undefined,
      items,
      comment: payload.comment || '',
      orderTypeId: payload.orderTypeId,
      orderServiceType: payload.deliveryType === 'pickup' ? 'DeliveryPickUp' : 'DeliveryByCourier'
    }
  };
  // Yetkazib berish uchun manzil nuqtasi: matn + (agar bor bo'lsa) GPS koordinatalari.
  // Manzil matni bo'sh bo'lsa ham koordinata bilan yuboramiz (GPS-only buyurtmalar).
  if (payload.deliveryType !== 'pickup') {
    const streetName = (payload.address && String(payload.address).trim()) || 'GPS lokatsiya';
    const dp = {
      address: { street: { name: streetName }, house: payload.house || '-', city: 'Tashkent' }
    };
    if (typeof payload.lat === 'number' && typeof payload.lng === 'number') {
      dp.coordinates = { latitude: payload.lat, longitude: payload.lng };
    }
    body.order.deliveryPoint = dp;
  }
  return call('/api/1/deliveries/create', body);
}

// Buyurtmalar holati (status: Unconfirmed … OnWay, Delivered, Closed, Cancelled)
// Hujjat: /api/1/deliveries/by_id
async function getDeliveriesByIds(orderIds) {
  if (!isConfigured()) throw new Error('iiko not configured');
  return call('/api/1/deliveries/by_id', { organizationId: ORG_ID, orderIds });
}

// CRM — mijoz yaratish / yangilash. customer/create_or_update karta qabul qilmaydi,
// kartani alohida customer/card/add orqali qo'shamiz.
async function customerCreateOrUpdate(customer) {
  if (!isConfigured() || !CRM_ENABLED) return null;
  const body = {
    organizationId: ORG_ID,
    phone: normalizePhone(customer.phone),
    name: customer.first_name || customer.name || '',
    middleName: '',
    surName: customer.last_name || ''
  };
  // Jins → sex (1 = Male, 2 = Female; iiko enum)
  if (customer.gender === 'male') body.sex = 1;
  else if (customer.gender === 'female') body.sex = 2;
  // Yosh oralig'idan taxminiy tug'ilgan yil (median yoshda, 1-yanvar)
  if (customer.age_range) {
    const medians = { '18-25': 21, '25-35': 30, '35-45': 40, '50+': 55 };
    const median = medians[customer.age_range];
    if (median) {
      const year = new Date().getFullYear() - median;
      body.birthday = year + '-01-01T00:00:00';
    }
  }
  return call('/api/1/loyalty/iiko/customer/create_or_update', body);
}

async function customerCardAdd(customerId, cardNumber) {
  if (!isConfigured() || !CRM_ENABLED) return null;
  return call('/api/1/loyalty/iiko/customer/card/add', {
    organizationId: ORG_ID,
    customerId,
    cardTrack: String(cardNumber),
    cardNumber: String(cardNumber)
  });
}

async function customerInfo(phone) {
  if (!isConfigured() || !CRM_ENABLED) return null;
  return call('/api/1/loyalty/iiko/customer/info', {
    organizationId: ORG_ID,
    type: 'phone',
    phone: normalizePhone(phone)
  });
}

// Wallet refill (topup) — bonus qo'shish
async function customerWalletTopup(customerId, walletId, sum, comment) {
  if (!isConfigured() || !CRM_ENABLED) return null;
  return call('/api/1/loyalty/iiko/customer/wallet/topup', {
    organizationId: ORG_ID,
    customerId,
    walletId,
    sum,
    comment: comment || 'Auto cashback'
  });
}

// Wallet chargeoff (withdraw) — bonus olib qo'yish
async function customerWalletChargeoff(customerId, walletId, sum, comment) {
  if (!isConfigured() || !CRM_ENABLED) return null;
  return call('/api/1/loyalty/iiko/customer/wallet/chargeoff', {
    organizationId: ORG_ID,
    customerId,
    walletId,
    sum,
    comment: comment || 'Bonus spent'
  });
}

// Loyalty dasturlari (wallet ID-larini topish uchun)
async function getLoyaltyPrograms() {
  if (!isConfigured() || !CRM_ENABLED) return null;
  return call('/api/1/loyalty/iiko/program', { organizationId: ORG_ID });
}

module.exports = {
  isConfigured,
  normalizePhone,
  crmEnabled: () => CRM_ENABLED,
  config: { ORG_ID, TERMINAL_GROUP_ID, AUTH_V2 },
  getToken,
  getNomenclature,
  listExternalMenus,
  getExternalMenu,
  getTerminalGroups,
  getPaymentTypes,
  createDelivery,
  getDeliveriesByIds,
  customerCreateOrUpdate,
  customerCardAdd,
  customerInfo,
  customerWalletTopup,
  customerWalletChargeoff,
  getLoyaltyPrograms
};
