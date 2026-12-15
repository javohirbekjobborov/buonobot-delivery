require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const db = require('./db');
const iiko = require('./iiko');
const payme = require('./payme');
const telegramAuth = require('./telegramAuth');
const routing = require('./routing');
const promo = require('./promo');

// Hozircha yoqilgan funksiyalar. Click/Payme va bonus karta mijozga "Tez orada" bo'lib ko'rinadi;
// yoqish uchun Railway Variables: PAYMENT_METHODS=cash,click,payme va LOYALTY_ENABLED=true
const PAYMENT_METHODS = (process.env.PAYMENT_METHODS || 'cash').split(',').map(s => s.trim())
  .filter(m => ['cash', 'click', 'payme'].includes(m));
if (!PAYMENT_METHODS.length) PAYMENT_METHODS.push('cash');
const LOYALTY_ENABLED = (process.env.LOYALTY_ENABLED || 'false').toLowerCase() === 'true';

// Bonus tizimi konfiguratsiyasi
const BONUS_PERCENT = parseFloat(process.env.BONUS_PERCENT || '5');
const WELCOME_BONUS = parseInt(process.env.WELCOME_BONUS || '5000');
const BONUS_TTL_DAYS = parseInt(process.env.BONUS_TTL_DAYS || '30');
const MAX_BONUS_USE_PERCENT = parseInt(process.env.MAX_BONUS_USE_PERCENT || '50');

// Restoran joylashuvi + yetkazib berish radiusi
const RESTAURANT_LAT = parseFloat(process.env.RESTAURANT_LAT || '41.3588914');
const RESTAURANT_LNG = parseFloat(process.env.RESTAURANT_LNG || '69.3366373');
const RESTAURANT_ADDRESS = process.env.RESTAURANT_ADDRESS || "Yunusobod tumani, Gullola ko'chasi 13";
const RESTAURANT_NAME = process.env.RESTAURANT_NAME || 'Buono Burger';
const WORK_HOURS = process.env.WORK_HOURS || '10:00–23:00';
// Yetkazib berish narxi — restorandan mijozgacha YO'L (marshrut) masofasi bo'yicha (routing.js).
// DELIVERY_FEES: "gacha_metr:narx" juftlari; oxirgi chegaradan uzoqqa yetkazilmaydi
const DEFAULT_DELIVERY_FEES = '200:0,1000:7000,3000:12000,5000:15000';
function parseDeliveryFees(s) {
  return String(s || '').split(',').map(p => p.split(':').map(Number))
    .filter(([m, f]) => m > 0 && f >= 0).map(([m, f]) => ({ upTo: m, fee: f }))
    .sort((a, b) => a.upTo - b.upTo);
}
let DELIVERY_FEES = parseDeliveryFees(process.env.DELIVERY_FEES || DEFAULT_DELIVERY_FEES);
if (!DELIVERY_FEES.length) DELIVERY_FEES = parseDeliveryFees(DEFAULT_DELIVERY_FEES);
const MAX_DELIVERY_METERS = DELIVERY_FEES[DELIVERY_FEES.length - 1].upTo;
const DELIVERY_RADIUS_KM = MAX_DELIVERY_METERS / 1000;
const ETA_MIN_MINUTES = parseInt(process.env.ETA_MIN_MINUTES || '30');
const ETA_MAX_MINUTES = parseInt(process.env.ETA_MAX_MINUTES || '60');
// O'zi olib ketish uchun taxminiy tayyor bo'lish vaqti (yetkazishdan qisqaroq)
const PICKUP_ETA_MIN_MINUTES = parseInt(process.env.PICKUP_ETA_MIN_MINUTES || '10');
const PICKUP_ETA_MAX_MINUTES = parseInt(process.env.PICKUP_ETA_MAX_MINUTES || '20');

// Yo'l masofasi (metr) bo'yicha narx; oxirgi chegaradan uzoq — null
function deliveryFeeFor(meters) {
  const m = Math.round(meters);
  const t = DELIVERY_FEES.find(t => m <= t.upTo);
  return t ? t.fee : null;
}

// Restorandan nuqtagacha: {fee, meters, approx, outOfRange}. Havo masofasi chegaradan katta bo'lsa,
// yo'l undan ham uzun — marshrut so'ralmaydi
async function deliveryQuote(lat, lng) {
  const air = routing.haversineMeters(RESTAURANT_LAT, RESTAURANT_LNG, lat, lng);
  if (air > MAX_DELIVERY_METERS) return { fee: null, meters: Math.round(air), approx: false, outOfRange: true, byAir: true };
  const r = await routing.routeMeters(RESTAURANT_LAT, RESTAURANT_LNG, lat, lng);
  const fee = deliveryFeeFor(r.meters);
  return { fee, meters: Math.round(r.meters), approx: r.approx, outOfRange: fee === null };
}

function fmtDist(m) {
  return m < 1000 ? Math.round(m)+' m' : (Math.round(m / 100) / 10)+' km';
}

// Buyurtmadagi aksiya — guruh xabari va iiko izohi uchun
function promoLabel(order) {
  return '🎁 AKSIYA: '+promo.getConfig().title+" (birinchi buyurtma, sovg'a bilan)";
}

// Telegram HTML (parse_mode: 'HTML') uchun matnni xavfsiz qilish
function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Mijoz to'laydigan summa: mahsulotlar − bonus + yetkazib berish
function orderPayable(order) {
  return Math.max(0, (order.total || 0) - (order.bonus_used || 0)) + (order.delivery_fee || 0);
}

// "🚚 Yetkazib berish: 12,000 so'm (2.8 km)"; xodimlar uchun taxminiy masofa belgilanadi
function deliveryFeeText(order, forStaff) {
  if (order.delivery_type === 'pickup') return '';
  if (order.delivery_fee != null) {
    const dist = order.delivery_meters != null
      ? ' ('+fmtDist(order.delivery_meters)+(forStaff && order.delivery_approx ? ', taxminiy' : '')+')' : '';
    return '🚚 Yetkazib berish: '+(order.delivery_fee ? order.delivery_fee.toLocaleString()+" so'm" : 'bepul')+dist;
  }
  if (order.delivery_fee_pending) return '🚚 Yetkazib berish: lokatsiya kelgach hisoblanadi';
  return '';
}

// Joriy vaqtga min-max daqiqa qo'shib, mahalliy (UTC+5) vaqt oralig'i sifatida formatlaymiz
function etaWindow(minM, maxM) {
  const now = Date.now();
  const min = new Date(now + minM*60*1000 + 5*3600*1000);
  const max = new Date(now + maxM*60*1000 + 5*3600*1000);
  const fmt = d => String(d.getUTCHours()).padStart(2,'0')+':'+String(d.getUTCMinutes()).padStart(2,'0');
  return fmt(min) + '–' + fmt(max);
}
function etaText(minM, maxM) {
  return minM + '–' + maxM + ' daqiqa (taxminan ' + etaWindow(minM, maxM) + ')';
}
// Buyurtma turiga qarab (pickup — 10-20, delivery — 30-60) daqiqa oralig'ini tanlaymiz
function orderEtaMinMax(order) {
  return (order && order.delivery_type === 'pickup')
    ? [PICKUP_ETA_MIN_MINUTES, PICKUP_ETA_MAX_MINUTES]
    : [ETA_MIN_MINUTES, ETA_MAX_MINUTES];
}
function orderEtaText(order) { const m = orderEtaMinMax(order); return etaText(m[0], m[1]); }
function orderEtaWindow(order) { const m = orderEtaMinMax(order); return etaWindow(m[0], m[1]); }
// Delivery uchun standart (backward-compat)
function estimatedDeliveryWindow() { return etaWindow(ETA_MIN_MINUTES, ETA_MAX_MINUTES); }
function estimatedDeliveryText() { return etaText(ETA_MIN_MINUTES, ETA_MAX_MINUTES); }

const bot = new Telegraf(process.env.BOT_TOKEN);
const app = express();
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || 'http://localhost:' + PORT;
const ADMIN_IDS = (process.env.ADMIN_CHAT_ID || '').split(',').map(s=>s.trim()).filter(Boolean);
const COURIER_IDS = (process.env.COURIER_IDS || '').split(',').map(s=>s.trim()).filter(Boolean);
const ORDERS_GROUP_ID = process.env.ORDERS_GROUP_ID || '';
const FEEDBACK_GROUP_ID = process.env.FEEDBACK_GROUP_ID || '';

// Buyurtmalar va buyurtma bilan bog'liq baholar shu yerga ketadi.
// Bo'sh bo'lsa — ADMIN_IDS ga.
function orderRecipients() {
  return ORDERS_GROUP_ID ? [ORDERS_GROUP_ID] : ADMIN_IDS;
}
// Buyurtma_id ga bog'lanmagan baho/taklif/shikoyat shu yerga ketadi.
// Bo'sh bo'lsa — ADMIN_IDS ga.
function generalFeedbackRecipients() {
  return FEEDBACK_GROUP_ID ? [FEEDBACK_GROUP_ID] : ADMIN_IDS;
}

app.use(express.json({limit:'5mb'}));
app.use(express.static(path.join(__dirname, 'public')));

// Mini-app foydalanuvchisi faqat Telegram imzolagan initData orqali aniqlanadi
// ("X-Telegram-Init-Data" sarlavhasi). x-telegram-id / ?uid= ga ishonilmaydi — ularni soxtalashtirish oson.
function getTgUser(req) {
  if (req.tgUser === undefined) {
    const raw = req.headers['x-telegram-init-data'];
    const r = telegramAuth.verifyInitData(raw, process.env.BOT_TOKEN);
    // Eskirgan initData — oddiy holat (mini-app uzoq ochiq qolgan); qolganlari shubhali yoki xato
    if (r.error && raw && r.error !== 'expired') console.warn('[auth] initData rad etildi:', r.error, req.method, req.path);
    req.tgUser = r.user || null;
  }
  return req.tgUser;
}
function getTid(req) {
  const u = getTgUser(req);
  return u ? String(u.id) : '';
}
function isAdmin(req) {
  const tid = String(getTid(req) || '');
  if (!tid) return false;
  // ENV-da ko'rsatilgan ADMIN_IDS har doim admin (DB resetdan keyin ham ishlaydi)
  if (ADMIN_IDS.includes(tid)) return true;
  const u = db.prepare('SELECT * FROM users WHERE telegram_id=?').get(tid);
  return u && u.role === 'admin';
}

// ── CUSTOMER & BONUS HELPERS ─────────────────────────────────────────────────

function generateCardNumber() {
  // 5 raqamli noyob karta raqami (10000..99999) — kassada qo'lda kiritish oson bo'lsin
  for (let i = 0; i < 60; i++) {
    const n = String(Math.floor(10000 + Math.random() * 90000));
    const existing = db.prepare('SELECT 1 FROM customers WHERE card_number=?').get(n);
    if (!existing) return n;
  }
  // Fallback: ts-based 5 xonali
  return String(10000 + (Date.now() % 90000));
}

function getCustomer(telegramId) {
  return db.prepare('SELECT * FROM customers WHERE telegram_id=?').get(String(telegramId));
}

function getCustomerByCard(cardNumber) {
  return db.prepare('SELECT * FROM customers WHERE card_number=?').get(String(cardNumber));
}

function registerCustomer(telegramId, firstName, lastName, username, phone, ageRange, gender) {
  const existing = getCustomer(telegramId);
  if (existing) {
    const sets = [], vals = [];
    if (phone && phone !== existing.phone) { sets.push('phone=?'); vals.push(phone); }
    if (ageRange && ageRange !== existing.age_range) { sets.push('age_range=?'); vals.push(ageRange); }
    if (gender && gender !== existing.gender) { sets.push('gender=?'); vals.push(gender); }
    if (sets.length) {
      vals.push(String(telegramId));
      db.prepare('UPDATE customers SET '+sets.join(',')+' WHERE telegram_id=?').run(...vals);
    }
    return { customer: getCustomer(telegramId), isNew: false };
  }
  const cardNumber = generateCardNumber();
  db.prepare('INSERT INTO customers (telegram_id, card_number, phone, first_name, last_name, username, age_range, gender) VALUES (?,?,?,?,?,?,?,?)')
    .run(String(telegramId), cardNumber, phone||'', firstName||'', lastName||'', username||'', ageRange||null, gender||null);

  // Welcome bonus (bonus karta yoqilgan bo'lsa)
  if (LOYALTY_ENABLED && WELCOME_BONUS > 0) {
    creditBonus(telegramId, WELCOME_BONUS, 'welcome', null);
  }

  // iiko CRM ga sinxronlash (agar yoqilgan bo'lsa)
  const customer = getCustomer(telegramId);
  if (iiko.isConfigured() && iiko.crmEnabled()) {
    setImmediate(async () => {
      try {
        const r = await iiko.customerCreateOrUpdate(customer);
        if (r && r.id) {
          db.prepare('UPDATE customers SET iiko_customer_id=? WHERE telegram_id=?').run(r.id, customer.telegram_id);
          // Karta raqamini alohida endpoint orqali qo'shamiz
          if (customer.card_number) {
            try { await iiko.customerCardAdd(r.id, customer.card_number); }
            catch(e) { console.warn('[iiko] card add failed:', e.message); }
          }
          console.log('[iiko] customer synced:', customer.telegram_id, '→', r.id);
        }
      } catch(e) { console.warn('[iiko] customer sync failed:', e.message); }
    });
  }

  return { customer, isNew: true };
}

// Mavjud customer-ni iiko-ga sinxronlash (admin endpoint orqali chaqiriladi)
async function syncCustomerToIiko(telegramId) {
  if (!iiko.isConfigured() || !iiko.crmEnabled()) return { ok: false, reason: 'crm_disabled' };
  const customer = getCustomer(telegramId);
  if (!customer) return { ok: false, reason: 'not_found' };
  if (!customer.phone) return { ok: false, reason: 'no_phone' };
  try {
    const r = await iiko.customerCreateOrUpdate(customer);
    if (!r || !r.id) return { ok: false, reason: 'no_iiko_id', raw: r };
    db.prepare('UPDATE customers SET iiko_customer_id=? WHERE telegram_id=?').run(r.id, customer.telegram_id);
    if (customer.card_number) {
      try { await iiko.customerCardAdd(r.id, customer.card_number); } catch(e) {}
    }
    return { ok: true, iiko_id: r.id };
  } catch(e) {
    return { ok: false, reason: 'error', error: e.message };
  }
}

function creditBonus(telegramId, amount, reason, orderId) {
  if (amount <= 0) return;
  const tid = String(telegramId);
  const customer = getCustomer(tid);
  if (!customer) return;
  const expiresAt = new Date(Date.now() + BONUS_TTL_DAYS*24*3600*1000).toISOString().replace('T',' ').slice(0,19);
  db.prepare("INSERT INTO bonus_transactions (customer_telegram_id, amount, remaining, kind, reason, order_id, expires_at) VALUES (?, ?, ?, 'credit', ?, ?, ?)")
    .run(tid, amount, amount, reason, orderId, expiresAt);
  db.prepare('UPDATE customers SET bonus_balance=bonus_balance+?, total_earned=total_earned+? WHERE telegram_id=?')
    .run(amount, amount, tid);
}

function debitBonus(telegramId, amount, reason, orderId) {
  if (amount <= 0) return 0;
  const tid = String(telegramId);
  const customer = getCustomer(tid);
  if (!customer || customer.bonus_balance < amount) return 0;
  // FIFO: eskirmagan kreditlardan eski tartibda olamiz
  const credits = db.prepare("SELECT id, remaining FROM bonus_transactions WHERE customer_telegram_id=? AND kind='credit' AND remaining>0 AND (expires_at IS NULL OR expires_at>datetime('now')) ORDER BY created_at ASC").all(tid);
  let toSpend = amount;
  const updateRem = db.prepare('UPDATE bonus_transactions SET remaining=remaining-? WHERE id=?');
  for (const c of credits) {
    if (toSpend <= 0) break;
    const take = Math.min(toSpend, c.remaining);
    updateRem.run(take, c.id);
    toSpend -= take;
  }
  if (toSpend > 0) return 0; // theoretically unreachable
  db.prepare("INSERT INTO bonus_transactions (customer_telegram_id, amount, remaining, kind, reason, order_id) VALUES (?, ?, 0, 'debit', ?, ?)")
    .run(tid, amount, reason, orderId);
  db.prepare('UPDATE customers SET bonus_balance=bonus_balance-?, total_spent=total_spent+? WHERE telegram_id=?')
    .run(amount, amount, tid);
  return amount;
}

function expireBonuses() {
  // Eskirgan kreditlardan qolgan miqdorni balansdan ayirib, expire transaksiyasi yozamiz
  const rows = db.prepare("SELECT id, customer_telegram_id, remaining FROM bonus_transactions WHERE kind='credit' AND remaining>0 AND expires_at IS NOT NULL AND expires_at<=datetime('now')").all();
  for (const r of rows) {
    db.prepare('UPDATE bonus_transactions SET remaining=0 WHERE id=?').run(r.id);
    db.prepare("INSERT INTO bonus_transactions (customer_telegram_id, amount, remaining, kind, reason) VALUES (?, ?, 0, 'expire', 'ttl_expired')")
      .run(r.customer_telegram_id, r.remaining);
    db.prepare('UPDATE customers SET bonus_balance=bonus_balance-? WHERE telegram_id=?')
      .run(r.remaining, r.customer_telegram_id);
  }
  return rows.length;
}

// Har 30 daqiqada eskirgan bonuslarni tozalaymiz
setInterval(() => { try { expireBonuses(); } catch(e) {} }, 30*60*1000);

function maxBonusForOrder(orderTotal, customerBalance) {
  const cap = Math.floor(orderTotal * MAX_BONUS_USE_PERCENT / 100);
  return Math.max(0, Math.min(customerBalance, cap));
}

function bonusEarnedFor(order) {
  // Bonusdan to'langan qism uchun cashback berilmaydi
  const payable = (order.total || 0) - (order.bonus_used || 0);
  return Math.max(0, Math.floor(payable * BONUS_PERCENT / 100));
}

// ── IIKO SYNC ────────────────────────────────────────────────────────────────

async function syncIikoMenu() {
  if (!iiko.isConfigured()) return { ok: false, reason: 'not_configured' };

  let menuId = process.env.IIKO_EXTERNAL_MENU_ID;
  // Agar IIKO_EXTERNAL_MENU_ID env-da yo'q bo'lsa, birinchi mavjudini olamiz
  if (!menuId) {
    try {
      const list = await iiko.listExternalMenus();
      if (list.externalMenus && list.externalMenus.length > 0) {
        menuId = list.externalMenus[0].id;
      }
    } catch(e) {}
  }
  if (!menuId) return { ok: false, reason: 'no_external_menu' };

  const data = await iiko.getExternalMenu(menuId);
  const orgId = iiko.config.ORG_ID;
  const itemCategories = data.itemCategories || [];

  // Kategoriyalarni upsert
  const catIdByIiko = new Map();
  let order = 1;
  for (const g of itemCategories) {
    const name = (g.name || '').trim() || 'Menyu';
    const existing = db.prepare('SELECT id FROM categories WHERE iiko_group_id=?').get(g.id);
    if (existing) {
      db.prepare('UPDATE categories SET name_uz=?, name_ru=?, sort_order=?, active=1 WHERE id=?').run(name, name, order, existing.id);
      catIdByIiko.set(g.id, existing.id);
    } else {
      const r = db.prepare('INSERT INTO categories (name_uz, name_ru, emoji, sort_order, active, iiko_group_id) VALUES (?, ?, ?, ?, 1, ?)').run(name, name, '🍽', order, g.id);
      catIdByIiko.set(g.id, r.lastInsertRowid);
    }
    order++;
  }

  // Mahsulotlarni upsert
  let synced = 0;
  const allIikoIds = new Set();
  for (const g of itemCategories) {
    const categoryId = catIdByIiko.get(g.id);
    if (!categoryId) continue;
    const items = g.items || [];
    for (const it of items) {
      if (it.type !== 'DISH' && it.type !== 'GOOD' && it.type !== 'Dish' && it.type !== 'Good') continue;
      if (it.isHidden) continue; // iiko'da yashirilgan taom botda ko'rinmasin
      const size = (it.itemSizes && it.itemSizes[0]) || null;
      if (!size) continue;
      if (size.isHidden) continue;
      const priceObj = (size.prices || []).find(p => p.organizationId === orgId) || size.prices[0];
      if (!priceObj || !priceObj.price || priceObj.price <= 0) continue;

      const iikoId = it.itemId;
      allIikoIds.add(iikoId);
      const name = (it.name || '').trim();
      const desc = (it.description || '').trim();
      const image = size.buttonImageUrl || '';
      const price = Math.round(priceObj.price);

      const existing = db.prepare('SELECT id FROM products WHERE iiko_id=?').get(iikoId);
      if (existing) {
        // SQL satr literali faqat '' bilan: "" SQLite'da ustun nomi deb o'qiladi (no such column)
        db.prepare("UPDATE products SET name_uz=?, name_ru=?, desc_uz=?, desc_ru=?, price=?, category_id=?, image=COALESCE(NULLIF(?, ''), image), active=1, iiko_group_id=? WHERE id=?")
          .run(name, name, desc, desc, price, categoryId, image, g.id, existing.id);
      } else {
        db.prepare('INSERT INTO products (name_uz, name_ru, desc_uz, desc_ru, price, category_id, image, active, iiko_id, iiko_group_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
          .run(name, name, desc, desc, price, categoryId, image, iikoId, g.id);
      }
      synced++;
    }
  }

  // iiko-da yo'q bo'lgan eski iiko mahsulotlarini nofaol qilamiz
  let deactivated = 0;
  if (allIikoIds.size > 0) {
    const placeholders = Array.from(allIikoIds).map(() => '?').join(',');
    const r = db.prepare(`UPDATE products SET active=0 WHERE iiko_id IS NOT NULL AND iiko_id NOT IN (${placeholders})`).run(...Array.from(allIikoIds));
    deactivated = r.changes;
  }

  // Iiko-dagi guruhlardan yo'qolganlarni ham o'chiramiz
  const allGroupIds = itemCategories.map(g => g.id);
  if (allGroupIds.length > 0) {
    const ph = allGroupIds.map(() => '?').join(',');
    db.prepare(`UPDATE categories SET active=0 WHERE iiko_group_id IS NOT NULL AND iiko_group_id NOT IN (${ph})`).run(...allGroupIds);
  }

  // Seed (iiko_id NULL) kategoriyalarini o'chirish — replaceLocal flag bilan
  const replaceLocal = (process.env.IIKO_REPLACE_LOCAL_MENU || 'true').toLowerCase() === 'true';
  if (replaceLocal && synced >= 5) {
    db.prepare("UPDATE categories SET active=0 WHERE iiko_group_id IS NULL").run();
    db.prepare("UPDATE products SET active=0 WHERE iiko_id IS NULL").run();
  }

  return { ok: true, menu_id: menuId, groups: itemCategories.length, synced, deactivated, replaced_local: replaceLocal && synced>=5 };
}

// Buyurtmani iiko-ga yuborish
async function pushOrderToIiko(order, items) {
  if (!iiko.isConfigured()) return { skipped: 'not_configured' };
  // Mahsulotlar ichida iiko_id bor mahsulotlarni tanlaymiz
  const mapped = items.map(it => {
    const prod = db.prepare('SELECT iiko_id FROM products WHERE id=?').get(it.id);
    // Aksiya qatorlari narxi aniq yuboriladi (asosiy — aksiya narxi, sovg'a — 0), qolganlari iiko menyu narxida
    return { iikoProductId: prod && prod.iiko_id || null, amount: it.qty, comment: it.name_uz, price: it.promo ? it.price : undefined };
  }).filter(x => x.iikoProductId);
  if (mapped.length === 0) return { skipped: 'no_iiko_items' };

  try {
    const r = await iiko.createDelivery({
      phone: order.user_phone || '',
      customerName: order.user_name || '',
      items: mapped,
      comment: (order.promo_text ? order.promo_text+'\n' : '')+'🎫 Karta: '+(order.card_number||'-')+'\n'+(order.delivery_fee_text ? order.delivery_fee_text+'\n' : '')+(order.comment || ''),
      address: order.address || '',
      lat: order.lat,
      lng: order.lng,
      deliveryType: order.delivery_type === 'pickup' ? 'pickup' : 'delivery'
    });
    return { ok: true, orderId: r && r.orderInfo && r.orderInfo.id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── BOT ──────────────────────────────────────────────────────────────────────

bot.start(async ctx => {
  const id = String(ctx.from.id);
  db.prepare('INSERT OR IGNORE INTO users (telegram_id,first_name,last_name,username) VALUES (?,?,?,?)').run(id, ctx.from.first_name, ctx.from.last_name||'', ctx.from.username||'');

  // Admin va kuryerlar — alohida flow
  if (ADMIN_IDS.includes(id)) {
    db.prepare("UPDATE users SET role='admin' WHERE telegram_id=?").run(id);
    await ctx.reply('Salom, '+ctx.from.first_name+'! 👋', Markup.removeKeyboard()).catch(()=>{});
    return ctx.reply('Admin panelga xush kelibsiz!', Markup.inlineKeyboard([
      [Markup.button.webApp('📊 Admin Panel', APP_URL+'/admin.html')]
    ]));
  }
  if (COURIER_IDS.includes(id)) {
    db.prepare("UPDATE users SET role='courier' WHERE telegram_id=?").run(id);
    await ctx.reply('Salom, '+ctx.from.first_name+'! 👋', Markup.removeKeyboard()).catch(()=>{});
    return ctx.reply('Kuryer paneliga xush kelibsiz!', Markup.inlineKeyboard([
      [Markup.button.webApp('🛵 Buyurtmalarim', APP_URL+'/courier.html')]
    ]));
  }

  // Oddiy mijoz: ro'yxatdan o'tganmi tekshiramiz
  const customer = getCustomer(id);
  if (!customer) {
    return ctx.reply(
      '🍔 Buono Burger ga xush kelibsiz!\n\n'+
      (LOYALTY_ENABLED
        ? 'Ro\'yxatdan o\'tib, sizga maxsus karta va '+WELCOME_BONUS.toLocaleString()+" so'm sovg'a bonus beramiz!"
        : "Buyurtma berish uchun ro'yxatdan o'ting.")+
      promoInviteText()+
      "\n\n📍 Manzilimiz va xarita: /manzil\n\nIltimos telefon raqamingizni yuboring:",
      {
        reply_markup: {
          keyboard: [[{text: "📞 Telefon raqamni yuborish", request_contact: true}]],
          resize_keyboard: true,
          one_time_keyboard: true
        }
      }
    );
  }

  // Mavjud mijoz: karta ma'lumotlari + tugmalar
  await ctx.reply('Salom, '+ctx.from.first_name+'! 👋', Markup.removeKeyboard()).catch(()=>{});
  return showCustomerHome(ctx, customer);
});

// Aksiya matnlari (bot): ro'yxatdan o'tmagan — taklif; o'tgan va hali foydalanmagan — eslatma
function promoGiftNames(offer) {
  return offer.gifts.map(g => g.name).join(', ');
}
function promoInviteText() {
  const o = promo.getOffer();
  if (!o) return '';
  return '\n\n🎁 '+o.title+': ro\'yxatdan o\'ting va birinchi buyurtmangizda '+o.base.name+' '+o.price.toLocaleString()+
    " so'mga + sovg'a ("+promoGiftNames(o)+')!';
}
function promoHomeText(customer) {
  const st = promo.statusFor(customer.telegram_id);
  if (!st.enabled || !st.eligible) return '';
  const o = st.offer;
  return '\n\n🎁 <b>'+escHtml(o.title)+'</b>: birinchi buyurtmangizda <b>'+escHtml(o.base.name)+' — '+o.price.toLocaleString()+
    " so'm</b>, ikkinchi mahsulot sovg'a! Tanlang: "+escHtml(promoGiftNames(o))+".\n«🛒 Menyuni ochish» tugmasini bosing.";
}

async function showCustomerHome(ctx, customer) {
  const greeting = '🍔 Buono Burger\n\n'+
    (LOYALTY_ENABLED
      ? '🎫 Karta raqami: <code>'+customer.card_number+'</code>\n'+
        '💰 Bonus balans: <b>'+customer.bonus_balance.toLocaleString()+" so'm</b>\n\n"
      : '🎫 Bonus karta — <b>tez orada!</b>\n\n')+
    '⏰ Ish vaqti: '+WORK_HOURS+
    promoHomeText(customer);
  return ctx.reply(greeting, {
    parse_mode: 'HTML',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.webApp('🛒 Menyuni ochish', APP_URL+'/index.html'), Markup.button.callback('📍 Manzil', 'info_location')],
      [Markup.button.webApp(LOYALTY_ENABLED ? '🎫 Mening kartam' : '🎫 Bonus karta (tez orada)', APP_URL+'/index.html#card'), Markup.button.callback('⭐ Baho berish', 'fb_main')]
    ]).reply_markup
  });
}

// Restoran joylashuvi: yo'l ko'rsatish havolalari (bo'sh boshlanish nuqtasi = mijozning joriy joyi)
function restaurantMapLinks() {
  const ll = RESTAURANT_LAT + ',' + RESTAURANT_LNG;
  return {
    yandex: 'https://yandex.uz/maps/?rtext=~' + ll + '&rtt=auto',
    google: 'https://www.google.com/maps/dir/?api=1&destination=' + ll
  };
}

// Mijozga to'g'ridan-to'g'ri Telegram lokatsiyasini (venue: xaritadagi nuqta + manzil + ish vaqti)
// va navigatsiya tugmalarini bitta xabarda yuboradi
function sendRestaurantLocation(chatId) {
  const links = restaurantMapLinks();
  return bot.telegram.sendVenue(chatId, RESTAURANT_LAT, RESTAURANT_LNG,
    '🍔 '+RESTAURANT_NAME, RESTAURANT_ADDRESS+' · ⏰ '+WORK_HOURS, {
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.url("🧭 Yandex — yo'l", links.yandex), Markup.button.url("🧭 Google — yo'l", links.google)]
    ]).reply_markup
  });
}

bot.command(['manzil', 'location'], ctx =>
  sendRestaurantLocation(ctx.chat.id).catch(e => console.warn('[location]', e.message)));

bot.action('info_location', async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  await sendRestaurantLocation(ctx.chat.id).catch(e => console.warn('[location]', e.message));
});

// Mijoz yuborgan lokatsiya: GPS'siz berilgan oxirgi faol yetkazish buyurtmasiga biriktiriladi,
// yetkazib berish narxi yo'l masofasi bo'yicha hisoblanadi va guruhga (kuryer biriktirilgan bo'lsa —
// unga ham) "Buyurtma #N" sarlavhasi bilan yuboriladi
bot.on('location', async ctx => {
  if (ctx.chat.type !== 'private') return;
  const { latitude, longitude } = ctx.message.location;
  const order = db.prepare("SELECT * FROM orders WHERE user_id=? AND delivery_type='delivery' AND (lat IS NULL OR lng IS NULL) AND status IN ('new','accepted','cooking','on_way') AND created_at >= datetime('now','-6 hours') ORDER BY id DESC LIMIT 1").get(String(ctx.from.id));
  if (!order) return;
  db.prepare('UPDATE orders SET lat=?, lng=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(latitude, longitude, order.id);
  const q = await deliveryQuote(latitude, longitude);
  if (order.delivery_fee_pending) {
    if (q.outOfRange) db.prepare('UPDATE orders SET delivery_fee_pending=0, delivery_meters=? WHERE id=?').run(q.meters, order.id);
    else db.prepare('UPDATE orders SET delivery_fee=?, delivery_meters=?, delivery_approx=?, delivery_fee_pending=0 WHERE id=?').run(q.fee, q.meters, q.approx ? 1 : 0, order.id);
  }
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);

  const addr = (o.address || '-')+' · '+fmtDist(q.meters)+(q.byAir ? ' (havo)' : " yo'l")+
    (q.outOfRange ? ' ⚠️ yetkazib berish hududidan tashqarida' : o.delivery_fee != null ? ' · 🚚 '+(o.delivery_fee ? o.delivery_fee.toLocaleString()+" so'm" : 'bepul') : '');
  let staffText = '', custText = '✅ Rahmat! Lokatsiya buyurtma #'+o.id+' ga biriktirildi.';
  if (order.delivery_fee_pending && q.outOfRange) {
    staffText = '⚠️ Buyurtma #'+o.id+': manzil yetkazib berish hududidan tashqarida ('+fmtDist(q.meters)+'). Narxni mijoz bilan kelishing.';
    custText += '\n\n📍 Manzilingizgacha '+fmtDist(q.meters)+' — yetkazib berish '+fmtDist(MAX_DELIVERY_METERS)+" gacha. Operatorimiz siz bilan bog'lanadi.";
  } else if (order.delivery_fee_pending) {
    staffText = '🚚 Buyurtma #'+o.id+' — '+deliveryFeeText(o, true).replace('🚚 ', '')+"\n💰 Jami to'lov: "+orderPayable(o).toLocaleString()+" so'm";
    custText += '\n\n'+deliveryFeeText(o, false)+"\n💰 Jami to'lov: "+orderPayable(o).toLocaleString()+" so'm";
  }
  const targets = orderRecipients().slice();
  if (o.courier_id && !targets.includes(o.courier_id)) targets.push(o.courier_id);
  targets.forEach(id => bot.telegram.sendVenue(id, latitude, longitude, '📍 Buyurtma #'+o.id+' lokatsiyasi', addr)
    .then(() => staffText && bot.telegram.sendMessage(id, staffText)).catch(()=>{}));
  await ctx.reply(custText, { reply_markup: { remove_keyboard: true } }).catch(()=>{});
});

// Ro'yxatdan o'tish bosqichlari (telefon → ism → familiya → yosh → jins)
const pendingRegistration = new Map();
const REG = { ASK_FIRST_NAME: 'first_name', ASK_LAST_NAME: 'last_name', ASK_AGE: 'age', ASK_GENDER: 'gender' };
const AGE_RANGES = ['18-25', '25-35', '35-45', '50+'];

function ageKb() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('18–25', 'reg_age_18-25'), Markup.button.callback('25–35', 'reg_age_25-35')],
    [Markup.button.callback('35–45', 'reg_age_35-45'), Markup.button.callback('50+',   'reg_age_50+')]
  ]);
}
function genderKb() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('👨 Erkak', 'reg_gender_male'), Markup.button.callback('👩 Ayol', 'reg_gender_female')]
  ]);
}

function setReg(uid, patch) {
  const cur = pendingRegistration.get(uid) || {};
  pendingRegistration.set(uid, Object.assign(cur, patch));
}
function clearReg(uid) { pendingRegistration.delete(uid); }
function getReg(uid) { return pendingRegistration.get(uid); }

// 1-bosqich: Telefon raqami olinganda — ismni so'raymiz
bot.on('contact', async ctx => {
  try {
    const id = String(ctx.from.id);
    const contact = ctx.message.contact;
    if (String(contact.user_id) !== id) {
      return ctx.reply("❌ Iltimos o'z telefon raqamingizni yuboring.");
    }
    const phone = contact.phone_number;

    // Mavjud bo'lsa — to'g'ridan-to'g'ri uy sahifasi
    const existing = getCustomer(id);
    if (existing) {
      if (phone && phone !== existing.phone) {
        db.prepare('UPDATE customers SET phone=? WHERE telegram_id=?').run(phone, id);
      }
      await ctx.reply('✅ Siz allaqachon ro\'yxatdan o\'tgansiz.', { reply_markup: { remove_keyboard: true } });
      return showCustomerHome(ctx, getCustomer(id));
    }

    // Pending registration boshlanmoqda — telefonni saqlab, ismni so'raymiz
    setReg(id, { step: REG.ASK_FIRST_NAME, phone, username: ctx.from.username || '' });
    await ctx.reply("✅ Telefon raqam qabul qilindi.\n\n👤 Endi <b>ism</b>ingizni yozing:", {
      parse_mode: 'HTML',
      reply_markup: { remove_keyboard: true }
    });
  } catch(e) { console.error('contact error:', e.message); }
});

// Ro'yxatdan o'tish: yosh oralig'ini tanlash
bot.action(/^reg_age_(18-25|25-35|35-45|50\+)$/, async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const reg = getReg(uid);
  if (!reg || reg.step !== REG.ASK_AGE) {
    return ctx.reply("ℹ️ Iltimos /start bilan ro'yxatdan o'tishni boshlang.");
  }
  const ageRange = ctx.match[1];
  if (!AGE_RANGES.includes(ageRange)) return;
  setReg(uid, { step: REG.ASK_GENDER, age_range: ageRange });
  await safeEdit(ctx, "✅ Yosh oralig'i qabul qilindi: <b>"+ageRange+"</b>\n\n👤 <b>Jinsingizni</b> tanlang:", {
    parse_mode: 'HTML',
    reply_markup: genderKb().reply_markup
  });
});

// Ro'yxatdan o'tish: jinsni tanlash — yakuniy bosqich
bot.action(/^reg_gender_(male|female)$/, async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const reg = getReg(uid);
  if (!reg || reg.step !== REG.ASK_GENDER) {
    return ctx.reply("ℹ️ Iltimos /start bilan ro'yxatdan o'tishni boshlang.");
  }
  const gender = ctx.match[1];
  const state = reg;
  clearReg(uid);
  const { customer } = registerCustomer(
    uid,
    state.first_name,
    state.last_name,
    state.username || ctx.from.username || '',
    state.phone,
    state.age_range,
    gender
  );
  const genderLabel = gender === 'male' ? '👨 Erkak' : '👩 Ayol';
  await safeEdit(ctx,
    "✅ <b>Ro'yxatdan muvaffaqiyatli o'tdingiz!</b>\n\n"+
    '👤 Ism: '+state.first_name+' '+state.last_name+'\n'+
    '📞 Telefon: '+state.phone+'\n'+
    "🎂 Yosh oralig'i: "+state.age_range+'\n'+
    '⚧ Jinsi: '+genderLabel+'\n'+
    (LOYALTY_ENABLED
      ? '🎫 Karta raqami: <code>'+customer.card_number+'</code>\n'+
        "🎁 Sovg'a bonus: <b>"+WELCOME_BONUS.toLocaleString()+" so'm</b>\n"+
        '📅 Bonus muddati: '+BONUS_TTL_DAYS+' kun\n\n'
      : '\n')+
    "Ma'lumotlaringiz iiko mijozlar bazasiga saqlandi.",
    { parse_mode: 'HTML' }
  );
  return showCustomerHome(ctx, getCustomer(uid));
});

bot.command('karta', async ctx => {
  const id = String(ctx.from.id);
  const customer = getCustomer(id);
  if (!customer) return ctx.reply("Iltimos /start bosing va ro'yxatdan o'ting.");
  return showCustomerHome(ctx, customer);
});

// ── FEEDBACK (buonoFB_bot dan ko'chirildi) ───────────────────────────────────

const feedbackState = new Map();

function getShift() {
  // UTC+5 (Toshkent)
  const now = new Date(Date.now() + 5*3600*1000);
  const h = now.getUTCHours();
  const m = now.getUTCMinutes();
  const mins = h*60 + m;
  if (mins >= 9*60 && mins < 18*60+30) return 'smena1';
  return 'smena2';
}
function shiftLabel(s) {
  return s === 'smena1' ? "1-smena (09:00-18:30)" : "2-smena (18:30-04:00)";
}
function setFb(uid, patch) {
  const cur = feedbackState.get(uid) || {};
  feedbackState.set(uid, Object.assign(cur, patch));
}
function clearFb(uid) { feedbackState.delete(uid); }
function getFb(uid) { return feedbackState.get(uid); }

function feedbackMainKb() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('⭐ Baho berish', 'fb_rating')],
    [Markup.button.callback('💡 Taklif yuborish', 'fb_sugg')],
    [Markup.button.callback('😡 Shikoyat yuborish', 'fb_comp')],
  ]);
}
function ratingKb(prefix, backCb) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⭐', prefix+'_1'),
      Markup.button.callback('⭐⭐', prefix+'_2'),
      Markup.button.callback('⭐⭐⭐', prefix+'_3'),
    ],
    [
      Markup.button.callback('⭐⭐⭐⭐', prefix+'_4'),
      Markup.button.callback('⭐⭐⭐⭐⭐', prefix+'_5'),
    ],
    [Markup.button.callback('⬅️ Ortga', backCb)],
  ]);
}
function backKb(cb) {
  return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Ortga', cb)]]);
}
function commentChoiceKb() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('💬 Izoh qoldirish', 'fb_iz_yes')],
    [Markup.button.callback('⏭ Izohsiz yakunlash', 'fb_iz_no')],
    [Markup.button.callback('⬅️ Ortga', 'fb_back_tz')],
  ]);
}
function restartKb() {
  return Markup.inlineKeyboard([[Markup.button.callback('🔄 Yangi fikr bildirish', 'fb_main')]]);
}

async function safeEdit(ctx, text, kb) {
  try { await ctx.editMessageText(text, kb); }
  catch(e) { try { await ctx.reply(text, kb); } catch(_){} }
}

bot.action('fb_main', async ctx => {
  await ctx.answerCbQuery();
  clearFb(String(ctx.from.id));
  await safeEdit(ctx, "👋 Fikr-mulohaza bo'limi.\nBo'limni tanlang:", feedbackMainKb());
});

bot.action('fb_rating', async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const prev = getFb(uid) || {};
  setFb(uid, {category:'rating', orderId: prev.orderId||null, kassir:null, taom:null, tozalik:null, awaitingText:false});
  await safeEdit(ctx, '⭐ 1/3 — Kassir muomalasini baholang:', ratingKb('fb_k', 'fb_main'));
});

for (let i=1;i<=5;i++) {
  bot.action('fb_k_'+i, async ctx => {
    await ctx.answerCbQuery();
    setFb(String(ctx.from.id), {kassir: i});
    await safeEdit(ctx, '🍔 2/3 — Taom mazasini baholang:', ratingKb('fb_t', 'fb_back_k'));
  });
  bot.action('fb_t_'+i, async ctx => {
    await ctx.answerCbQuery();
    setFb(String(ctx.from.id), {taom: i});
    await safeEdit(ctx, '🧹 3/3 — Tozalikni baholang:', ratingKb('fb_tz', 'fb_back_t'));
  });
  bot.action('fb_tz_'+i, async ctx => {
    await ctx.answerCbQuery();
    setFb(String(ctx.from.id), {tozalik: i});
    await safeEdit(ctx, "✅ Baholaringiz qabul qilindi!\n\nIzoh qoldirishni xohlaysizmi?", commentChoiceKb());
  });
}
bot.action('fb_back_k', async ctx => {
  await ctx.answerCbQuery();
  await safeEdit(ctx, '⭐ 1/3 — Kassir muomalasini baholang:', ratingKb('fb_k', 'fb_main'));
});
bot.action('fb_back_t', async ctx => {
  await ctx.answerCbQuery();
  await safeEdit(ctx, '🍔 2/3 — Taom mazasini baholang:', ratingKb('fb_t', 'fb_back_k'));
});
bot.action('fb_back_tz', async ctx => {
  await ctx.answerCbQuery();
  await safeEdit(ctx, '🧹 3/3 — Tozalikni baholang:', ratingKb('fb_tz', 'fb_back_t'));
});

bot.action('fb_iz_no', async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const state = getFb(uid);
  if (!state) return;
  await finalizeFeedback(ctx, state, '', '');
  clearFb(uid);
  await safeEdit(ctx, "✅ Izohingiz biz uchun qadrli va rivojlanishimiz uchun katta qadam! Rahmat! 😊", restartKb());
});
bot.action('fb_iz_yes', async ctx => {
  await ctx.answerCbQuery();
  setFb(String(ctx.from.id), {awaitingText:true});
  await safeEdit(ctx, "💬 Izohingizni yozing yoki rasm yuboring:", backKb('fb_back_iz'));
});
bot.action('fb_back_iz', async ctx => {
  await ctx.answerCbQuery();
  setFb(String(ctx.from.id), {awaitingText:false});
  await safeEdit(ctx, "✅ Baholaringiz qabul qilindi!\n\nIzoh qoldirishni xohlaysizmi?", commentChoiceKb());
});

bot.action('fb_sugg', async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const prev = getFb(uid) || {};
  setFb(uid, {category:'suggestion', orderId: prev.orderId||null, awaitingText:true});
  await safeEdit(ctx, '💡 Taklifingizni yozing:\n\n(Matn yoki rasm yuborishingiz mumkin)', backKb('fb_main'));
});
bot.action('fb_comp', async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  const prev = getFb(uid) || {};
  setFb(uid, {category:'complaint', orderId: prev.orderId||null, awaitingText:true});
  await safeEdit(ctx, '😡 Shikoyatingizni yozing:\n\n(Matn yoki rasm yuborishingiz mumkin)', backKb('fb_main'));
});

// Post-delivery: buyurtma ID bilan to'g'ridan-to'g'ri rating/sugg/comp ga o'tish
bot.action(/^fb_or_(\d+)_(rating|sugg|comp)$/, async ctx => {
  await ctx.answerCbQuery();
  const uid = String(ctx.from.id);
  // Fikr faqat o'z buyurtmasiga bog'lanadi (callback_data'ni qo'lda o'zgartirib boshqasiga yozib bo'lmasin)
  const own = db.prepare('SELECT user_id FROM orders WHERE id=?').get(parseInt(ctx.match[1]));
  const orderId = own && String(own.user_id) === uid ? parseInt(ctx.match[1]) : null;
  const type = ctx.match[2];
  if (type === 'rating') {
    setFb(uid, {category:'rating', orderId, kassir:null, taom:null, tozalik:null, awaitingText:false});
    await safeEdit(ctx, '⭐ 1/3 — Kassir muomalasini baholang:', ratingKb('fb_k', 'fb_main'));
  } else if (type === 'sugg') {
    setFb(uid, {category:'suggestion', orderId, awaitingText:true});
    await safeEdit(ctx, '💡 Taklifingizni yozing:\n\n(Matn yoki rasm yuborishingiz mumkin)', backKb('fb_main'));
  } else {
    setFb(uid, {category:'complaint', orderId, awaitingText:true});
    await safeEdit(ctx, '😡 Shikoyatingizni yozing:\n\n(Matn yoki rasm yuborishingiz mumkin)', backKb('fb_main'));
  }
});

bot.on('text', async (ctx, next) => {
  const uid = String(ctx.from.id);
  const txt = (ctx.message.text || '').trim();

  // Ro'yxatdan o'tish bosqichlari — telefondan keyin ism va familiya
  const reg = getReg(uid);
  if (reg && reg.step) {
    // /komandalarni qabul qilmaymiz registratsiya paytida
    if (txt.startsWith('/')) {
      return ctx.reply("Iltimos ro'yxatdan o'tishni yakunlang yoki /start bilan qaytadan boshlang.");
    }
    if (reg.step === REG.ASK_FIRST_NAME) {
      if (txt.length < 2 || txt.length > 40) {
        return ctx.reply("❌ Iltimos to'g'ri ism kiriting (2–40 ta harf).");
      }
      setReg(uid, { step: REG.ASK_LAST_NAME, first_name: txt });
      return ctx.reply("✅ Ism qabul qilindi.\n\n👤 Endi <b>familiya</b>ngizni yozing:", { parse_mode: 'HTML' });
    }
    if (reg.step === REG.ASK_LAST_NAME) {
      if (txt.length < 2 || txt.length > 40) {
        return ctx.reply("❌ Iltimos to'g'ri familiya kiriting (2–40 ta harf). Familiyangiz bo'lmasa nuqta (.) qo'ying.");
      }
      setReg(uid, { step: REG.ASK_AGE, last_name: txt });
      return ctx.reply("✅ Familiya qabul qilindi.\n\n🎂 <b>Yosh oralig'ingizni</b> tanlang:", {
        parse_mode: 'HTML',
        reply_markup: ageKb().reply_markup
      });
    }
    if (reg.step === REG.ASK_AGE || reg.step === REG.ASK_GENDER) {
      return ctx.reply("ℹ️ Iltimos pastdagi tugmalardan birini tanlang.");
    }
  }

  // Buyruqlar (/statistika, /chatid ...) — pastroqda ro'yxatdan o'tgan handlerlarga o'tkazamiz,
  // aks holda bu handler ularni yutib yuboradi
  if (txt.startsWith('/')) return next();

  // Feedback flow (mavjud)
  const state = getFb(uid);
  if (!state || !state.awaitingText) return;
  await finalizeFeedback(ctx, state, txt, '');
  clearFb(uid);
  await ctx.reply("✅ Izohingiz biz uchun qadrli va rivojlanishimiz uchun katta qadam! Rahmat! 😊", restartKb());
});

bot.on('photo', async ctx => {
  const uid = String(ctx.from.id);
  const state = getFb(uid);
  if (!state || !state.awaitingText) return;
  const fileId = ctx.message.photo[ctx.message.photo.length-1].file_id;
  const caption = ctx.message.caption || '';
  await finalizeFeedback(ctx, state, caption, fileId);
  clearFb(uid);
  await ctx.reply("✅ Izohingiz biz uchun qadrli va rivojlanishimiz uchun katta qadam! Rahmat! 😊", restartKb());
});

async function finalizeFeedback(ctx, state, comment, photoFileId) {
  const u = ctx.from;
  const username = u.username ? '@'+u.username : "yo'q";
  const fullName = ((u.first_name||'')+' '+(u.last_name||'')).trim();
  const shift = getShift();
  const cat = state.category;

  db.prepare(
    'INSERT INTO feedback (user_id,user_name,username,category,kassir,taom,tozalik,comment,photo_file_id,shift,order_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    String(u.id), fullName, u.username||'',
    cat,
    state.kassir||null, state.taom||null, state.tozalik||null,
    comment||'', photoFileId||'', shift, state.orderId||null
  );

  // HTML: Markdown'da ism/username/izohdagi "_" yoki "*" xabarni buzib, guruhga yetkazmasdi
  const icons = {rating:'⭐', suggestion:'💡', complaint:'😡'};
  const names = {rating:'BAHO', suggestion:'TAKLIF', complaint:'SHIKOYAT'};
  const build = maxComment => {
    let msg = icons[cat]+' <b>YANGI '+names[cat]+'</b>\n';
    msg += '🕐 '+shiftLabel(shift)+'\n\n';
    msg += '👤 '+escHtml(fullName)+' ('+escHtml(username)+')\n🆔 <code>'+u.id+'</code>\n';
    if (cat==='rating') {
      msg += '\n⭐ Kassir muomalasi: '+'⭐'.repeat(state.kassir)+' ('+state.kassir+'/5)\n';
      msg += '🍔 Taom mazasi: '+'⭐'.repeat(state.taom)+' ('+state.taom+'/5)\n';
      msg += '🧹 Tozalik: '+'⭐'.repeat(state.tozalik)+' ('+state.tozalik+'/5)\n';
    }
    if (state.orderId) msg += '\n📦 Buyurtma #'+state.orderId;
    // Array.from — emoji (surrogate juftligi) o'rtasidan kesilmasin
    const chars = Array.from(comment || '');
    if (chars.length) msg += '\n💬 '+escHtml(chars.length > maxComment ? chars.slice(0, maxComment).join('')+'…' : comment);
    return msg;
  };

  // Buyurtmaga bog'liq baho/taklif/shikoyat → buyurtmalar guruhi
  // Oddiy (buyurtmasiz) — feedback guruhi
  const recipients = state.orderId ? orderRecipients() : generalFeedbackRecipients();
  for (const id of recipients) {
    try {
      if (photoFileId) {
        // Rasm izohi (caption) 1024 belgigacha — uzun izoh qisqartiriladi, to'liq matni admin panelda
        await bot.telegram.sendPhoto(id, photoFileId, {caption: build(600), parse_mode: 'HTML'});
      } else {
        await bot.telegram.sendMessage(id, build(3500), {parse_mode: 'HTML'});
      }
    } catch(e) { console.warn('[feedback] guruhga yuborilmadi:', e.message); }
  }
}

// Toshkent (UTC+5) bo'yicha oy chegaralari — SQLite CURRENT_TIMESTAMP formatida (UTC, "YYYY-MM-DD HH:MM:SS").
// offset: 0 — joriy oy, -1 — o'tgan oy
function tashkentMonthRange(offset, nowMs) {
  const t = new Date((nowMs || Date.now()) + 5*3600*1000);
  const y = t.getUTCFullYear(), m = t.getUTCMonth() + (offset || 0);
  const fmt = ms => new Date(ms - 5*3600*1000).toISOString().slice(0, 19).replace('T', ' ');
  const first = new Date(Date.UTC(y, m, 1));
  return { start: fmt(Date.UTC(y, m, 1)), end: fmt(Date.UTC(y, m + 1, 1)), month: first.getUTCMonth(), year: first.getUTCFullYear() };
}

function buildStatsReport(title, monthOffset) {
  const months = ['Yanvar','Fevral','Mart','Aprel','May','Iyun','Iyul','Avgust','Sentabr','Oktabr','Noyabr','Dekabr'];
  const range = tashkentMonthRange(monthOffset || 0);
  const rows = db.prepare("SELECT * FROM feedback WHERE created_at >= ? AND created_at < ?").all(range.start, range.end);
  const labels = {smena1: '1-smena (09:00–18:30)', smena2: '2-smena (18:30–04:00)'};

  let report = '📊 *'+title+' — '+months[range.month]+' '+range.year+'*\n\n';

  for (const s of ['smena1','smena2']) {
    const sr = rows.filter(r => r.shift === s);
    const ratings = sr.filter(r => r.category === 'rating');
    const suggCount = sr.filter(r => r.category === 'suggestion').length;
    const compCount = sr.filter(r => r.category === 'complaint').length;

    const sumAvg = field => {
      const vals = ratings.map(r => r[field]).filter(v => v);
      if (!vals.length) return [0, 0];
      const sum = vals.reduce((a,b)=>a+b,0);
      return [Math.round(sum/vals.length*10)/10, vals.length];
    };
    const counts = field => {
      const c = [0,0,0,0,0,0];
      for (const r of ratings) if (r[field]) c[r[field]]++;
      return c;
    };
    const [kAvg, kTot] = sumAvg('kassir');
    const [tAvg] = sumAvg('taom');
    const [zAvg] = sumAvg('tozalik');
    const kC = counts('kassir'), tC = counts('taom'), zC = counts('tozalik');

    report += '🔷 *'+labels[s]+'*\n';
    report += '⭐ *Baholar: '+kTot+' ta*\n';
    report += '  Kassir: '+kAvg+'/5\n';
    for (let i=1;i<=5;i++) report += '    '+'⭐'.repeat(i)+' — '+kC[i]+' ta\n';
    report += '  Taom: '+tAvg+'/5\n';
    for (let i=1;i<=5;i++) report += '    '+'⭐'.repeat(i)+' — '+tC[i]+' ta\n';
    report += '  Tozalik: '+zAvg+'/5\n';
    for (let i=1;i<=5;i++) report += '    '+'⭐'.repeat(i)+' — '+zC[i]+' ta\n';
    report += '💡 Takliflar: '+suggCount+' ta\n';
    report += '😡 Shikoyatlar: '+compCount+' ta\n\n';
  }
  return report;
}

bot.command('statistika', async ctx => {
  const id = String(ctx.from.id);
  if (!ADMIN_IDS.includes(id)) return;
  await ctx.reply(buildStatsReport('STATISTIKA'), {parse_mode: 'Markdown'});
});

// Guruh ID-sini topish uchun yordamchi komanda
bot.command('chatid', async ctx => {
  try {
    const c = ctx.chat;
    rememberChat(c);
    const text = '🆔 *Chat ma\'lumotlari*\n\n'+
      'ID: `'+c.id+'`\n'+
      'Turi: '+c.type+'\n'+
      (c.title?'Nomi: '+c.title+'\n':'')+
      (c.username?'Username: @'+c.username+'\n':'')+
      '\nShu ID-ni Railway Variables ga qo\'ying:\n'+
      '`ORDERS_GROUP_ID` (buyurtmalar uchun)\n'+
      '`FEEDBACK_GROUP_ID` (taklif/shikoyatlar uchun)';
    await ctx.reply(text, {parse_mode: 'Markdown'});
  } catch(e) {}
});

function rememberChat(chat) {
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup' && chat.type !== 'channel')) return;
  try {
    db.prepare('INSERT OR REPLACE INTO chats (id,title,type,username,added_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP)')
      .run(String(chat.id), chat.title||'', chat.type, chat.username||'');
  } catch(e) {}
}

// Bot guruhga qo'shilganda / olib tashlanganda avtomatik saqlash
bot.on('my_chat_member', async ctx => {
  try {
    const chat = ctx.chat;
    const newStatus = ctx.update.my_chat_member?.new_chat_member?.status;
    if (chat.type !== 'group' && chat.type !== 'supergroup' && chat.type !== 'channel') return;
    if (['member','administrator','creator'].includes(newStatus)) {
      rememberChat(chat);
    } else if (newStatus === 'left' || newStatus === 'kicked') {
      try { db.prepare('DELETE FROM chats WHERE id=?').run(String(chat.id)); } catch(e) {}
    }
  } catch(e) {}
});

// Oylik avto-hisobot: har oyning 1-kuni 09:00 dan keyin (Toshkent) O'TGAN oy bo'yicha, bir marta.
// Yuborilgani DB'da belgilanadi — 09:00 atrofidagi deploy/restartda takror yuborilmaydi.
setInterval(async () => {
  try {
    const now = new Date(Date.now() + 5*3600*1000);
    if (now.getUTCDate() !== 1 || now.getUTCHours() < 9) return;
    const prev = tashkentMonthRange(-1);
    const key = 'monthly_report:'+prev.year+'-'+String(prev.month + 1).padStart(2, '0');
    if (db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, CURRENT_TIMESTAMP)').run(key).changes !== 1) return;
    const text = buildStatsReport('OYLIK HISOBOT', -1);
    for (const id of generalFeedbackRecipients()) {
      try { await bot.telegram.sendMessage(id, text, {parse_mode: 'Markdown'}); } catch(e) {}
    }
  } catch(e) { console.error('Monthly report error:', e.message); }
}, 60*1000);

// ── HELPERS ───────────────────────────────────────────────────────────────────

function paymentLabel(order) {
  const method = order.payment==='cash' ? "Naqd" : order.payment==='click' ? "Click" : "Payme";
  if (order.payment==='cash') return "💵 Naqd (yetkazganda to'lanadi)";
  if (order.payment_status==='paid') return "✅ "+method+" — To'langan";
  if (order.payment_status==='rejected') return "❌ "+method+" — To'lov amalga oshmadi";
  return "⏳ "+method+" — To'lov kutilmoqda";
}

function notifyAdmin(order) {
  const items = JSON.parse(order.items);
  let t = '🆕 YANGI BUYURTMA #'+order.id+'\n\n';
  t += (order.user_name||'-')+' | '+(order.user_phone||'-')+'\n';
  items.forEach(i => { t += '▪ '+i.name_uz+' × '+i.qty+' = '+(i.gift ? "🎁 bepul" : (i.price*i.qty).toLocaleString()+" so'm")+'\n'; });
  if (order.promo) t += promoLabel(order)+'\n';
  const feeText = deliveryFeeText(order, true);
  if (feeText || order.bonus_used) {
    t += "\nMahsulotlar: "+order.total.toLocaleString()+" so'm";
    if (order.bonus_used) t += "\n💸 Bonus: −"+order.bonus_used.toLocaleString()+" so'm";
    if (feeText) t += '\n'+feeText;
    t += "\n💰 Jami to'lov: "+orderPayable(order).toLocaleString()+" so'm"+(order.delivery_fee_pending ? ' + yetkazib berish' : '');
  } else {
    t += '\nJami: '+order.total.toLocaleString()+" so'm";
  }
  t += '\n'+paymentLabel(order);
  t += '\n'+(order.delivery_type === 'pickup' ? "🏃 O'zi olib ketish" : "🛵 Yetkazib berish");
  if (order.comment) t += '\n💬 '+order.comment;
  if (order.address) t += '\n📍 '+order.address;
  if (needsLocation(order)) t += "\n⚠️ GPS lokatsiya yo'q — mijozdan so'raldi";

  orderRecipients().forEach(id => {
    bot.telegram.sendMessage(id, t).catch(()=>{});
    if (order.lat && order.lng) {
      bot.telegram.sendLocation(id, order.lat, order.lng).catch(()=>{});
    }
  });
}

// Buyurtma berilgandan so'ng mijozga tafsilotlar + taxminiy vaqt yuboramiz
function notifyCustomerNewOrder(order) {
  if (!order.user_id || order.user_id === 'anon') return;
  const esc = s => String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  let items = [];
  try { items = JSON.parse(order.items); } catch(e) {}
  const bonus = order.bonus_used || 0;
  const isPickup = order.delivery_type === 'pickup';
  const feeText = deliveryFeeText(order, false);

  let t = '🎉 <b>Buyurtmangiz qabul qilindi!</b>\n';
  t += '🧾 Buyurtma raqami: <b>#'+order.id+'</b>\n\n';
  items.forEach(i => { t += '▪️ '+esc(i.name_uz)+' × '+i.qty+' — '+(i.gift ? '🎁 bepul' : (i.price*i.qty).toLocaleString()+" so'm")+'\n'; });
  t += '➖➖➖➖➖➖➖➖\n';
  if (bonus > 0 || feeText) {
    t += 'Mahsulotlar: '+order.total.toLocaleString()+" so'm\n";
    if (bonus > 0) t += '💸 Bonus: −'+bonus.toLocaleString()+" so'm\n";
    if (feeText) t += feeText+'\n';
    t += "To'lanadi: <b>"+orderPayable(order).toLocaleString()+" so'm</b>"+(order.delivery_fee_pending ? ' + yetkazib berish' : '')+'\n';
  } else {
    t += 'Jami: <b>'+order.total.toLocaleString()+" so'm</b>\n";
  }
  t += '💳 '+paymentLabel(order)+'\n';
  if (isPickup) t += "🏃 O'zingiz olib ketasiz\n";
  else if (order.address) t += '📍 '+esc(order.address)+'\n';
  if (order.comment) t += '💬 '+esc(order.comment)+'\n';
  t += '\n⏰ <b>Taxminiy '+(isPickup ? 'tayyor bo\'lish' : 'yetkazib berish')+' vaqti: '+orderEtaText(order)+'</b>\n\n';
  t += "Holati o'zgarganda sizga xabar beramiz. Rahmat! 🍔";

  bot.telegram.sendMessage(order.user_id, t, { parse_mode: 'HTML' })
    .then(() => { if (needsLocation(order)) return requestOrderLocation(order); })
    .catch(()=>{});
}

// Yetkazish buyurtmasi GPS koordinatasiz — guruh/kuryer xaritada ko'ra olmaydi
function needsLocation(order) {
  return order.delivery_type !== 'pickup' && !(order.lat && order.lng);
}

// Mijozdan Telegram'ning native tugmasi orqali lokatsiya so'raymiz — bot.on('location') qabul qiladi
function requestOrderLocation(order) {
  return bot.telegram.sendMessage(order.user_id,
    "📍 Buyurtma #"+order.id+" lokatsiyasini yuboring — yetkazib berish narxi yo'l masofasiga qarab hisoblanadi va kuryer sizni tezroq topadi. Pastdagi tugmani bosing.\n\n"+
    "Boshqa manzilga buyurtma bergan bo'lsangiz: 📎 → Lokatsiya orqali xaritadan nuqtani tanlab yuboring.",
    { reply_markup: { keyboard: [[{ text: '📍 Lokatsiyani yuborish', request_location: true }]], resize_keyboard: true, one_time_keyboard: true } });
}

function notifyCourier(courierId, order) {
  const items = JSON.parse(order.items);
  let t = '🛵 Buyurtma #'+order.id+' tayinlandi!\n\n';
  t += (order.user_name||'-')+'\n'+(order.user_phone||'-')+'\n';
  if (order.address) t += '📍 '+order.address+'\n';
  t += items.map(i => i.name_uz+' × '+i.qty).join(', ');
  const feeText = deliveryFeeText(order, true);
  if (feeText) t += '\n'+feeText;
  t += (order.payment !== 'cash' && order.payment_status === 'paid' ? "\n✅ Onlayn to'langan: " : '\n💰 Mijozdan olinadi: ')+
    orderPayable(order).toLocaleString()+" so'm"+(order.delivery_fee_pending ? ' + yetkazib berish' : '');
  bot.telegram.sendMessage(courierId, t).catch(()=>{});
  if (order.lat && order.lng) bot.telegram.sendLocation(courierId, order.lat, order.lng).catch(()=>{});
}

function notifyCustomer(order) {
  const m = {
    accepted: '✅ Buyurtmangiz qabul qilindi!',
    cooking: '👨‍🍳 Buyurtmangiz tayyorlanmoqda...',
    on_way: "🛵 Kuryer yo'lda! Tez orada yetkaziladi.",
    delivered: order.delivery_type === 'pickup' ? '🎉 Buyurtmangiz berildi. Yoqimli ishtaha!' : '🎉 Buyurtma yetkazildi! Rahmat!'
  };
  if (!m[order.status]) return;
  let msg = m[order.status];
  // Taxminiy vaqt — qabul qilingan va tayyorlanmoqda statuslarida
  if (order.status === 'accepted' || order.status === 'cooking') {
    msg += "\n\n⏰ Taxminiy " + (order.delivery_type === 'pickup' ? "tayyor bo'lish" : "yetkazib berish") + ": " + orderEtaText(order);
  }
  if (order.status==='on_way' || order.status==='delivered') {
    msg += "\n\n💳 To'lov: "+paymentLabel(order);
  }

  // Yetkazilganda — cashback hisoblash (bonus karta yoqilgan bo'lsa)
  if (LOYALTY_ENABLED && order.status === 'delivered' && order.user_id && order.user_id !== 'anon' && !order.cashback_credited) {
    const eligible = order.payment === 'cash' || order.payment_status === 'paid';
    if (eligible) {
      const cashback = bonusEarnedFor(order);
      if (cashback > 0 && getCustomer(order.user_id)) {
        creditBonus(order.user_id, cashback, 'order_cashback', order.id);
        db.prepare('UPDATE orders SET cashback_credited=1 WHERE id=?').run(order.id);
        const cust = getCustomer(order.user_id);
        msg += '\n\n💰 Buyurtmangiz uchun <b>+'+cashback.toLocaleString()+" so'm</b> bonus hisoblandi.\nJoriy balans: <b>"+cust.bonus_balance.toLocaleString()+" so'm</b>";
      }
    }
  }

  bot.telegram.sendMessage(order.user_id, msg, {parse_mode: 'HTML'}).catch(()=>{});
  // Baho so'rovi shu yerda emas — sendDueFeedbackRequests() delivered_at'dan FEEDBACK_DELAY_MIN o'tib yuboradi
}

// Buyurtma "yetkazildi" bo'lgan vaqtni bir marta belgilaymiz (baho so'rovi shu vaqtdan hisoblanadi)
function stampDelivered(orderId, status) {
  if (status === 'delivered') db.prepare('UPDATE orders SET delivered_at=COALESCE(delivered_at, CURRENT_TIMESTAMP) WHERE id=?').run(orderId);
}

// ── Yetkazilgandan keyin baho so'rash ────────────────────────────────────────
// Holat bot paneli (admin/kuryer) yoki iiko orqali "delivered" bo'ladi; so'rov FEEDBACK_DELAY_MIN daqiqadan
// keyin (ovqatni tatib ko'rishga ulgursin) bir marta yuboriladi. Jadval DB'da — deploy/restartda yo'qolmaydi.
const FEEDBACK_DELAY_MIN = Math.max(0, parseFloat(process.env.FEEDBACK_DELAY_MIN || '20') || 0);
// Eski buyurtmaga (masalan, smena oxirida ommaviy yopilgan yoki deploy'dan keyin birinchi sinxronda) so'rov yubormaymiz
const FEEDBACK_MAX_AGE_H = 8;  // buyurtma berilganidan beri, soat
const NOTIFY_MAX_AGE_H = 6;    // iiko holati o'zgarganda mijozga xabar — faqat shu yoshdagi buyurtmalarga

async function sendDueFeedbackRequests() {
  const due = db.prepare(
    "SELECT * FROM orders WHERE status='delivered' AND feedback_sent=0 AND delivered_at IS NOT NULL" +
    " AND delivered_at <= datetime('now', ?) AND created_at >= datetime('now', ?)" +
    " AND user_id IS NOT NULL AND user_id != 'anon' ORDER BY id LIMIT 20"
  ).all('-'+FEEDBACK_DELAY_MIN+' minutes', '-'+FEEDBACK_MAX_AGE_H+' hours');
  for (const order of due) {
    // Bir martalik: parallel tsikl yoki qayta ishga tushishda ikki marta yuborilmasin
    if (db.prepare('UPDATE orders SET feedback_sent=1 WHERE id=? AND feedback_sent=0').run(order.id).changes !== 1) continue;
    // Mijoz bu buyurtma bo'yicha fikrini allaqachon qoldirgan bo'lsa — so'ramaymiz
    if (db.prepare('SELECT 1 FROM feedback WHERE order_id=? LIMIT 1').get(order.id)) continue;
    try {
      await bot.telegram.sendMessage(order.user_id,
        "🍔 Buyurtma #"+order.id+" sizga yoqdimi?\n\nFikringiz biz uchun juda muhim — iltimos, baho bering yoki izoh qoldiring 🙏",
        Markup.inlineKeyboard([
          [Markup.button.callback('⭐ Baho berish', 'fb_or_'+order.id+'_rating')],
          [Markup.button.callback('💡 Taklif yuborish', 'fb_or_'+order.id+'_sugg')],
          [Markup.button.callback('😡 Shikoyat yuborish', 'fb_or_'+order.id+'_comp')],
        ]));
    } catch (e) { console.warn('[feedback] #'+order.id+' baho so\'rovi yuborilmadi:', e.message); }
  }
}

// ── iiko'dan buyurtma holatini olish ─────────────────────────────────────────
// Xodimlar buyurtmani iiko'da yuritadi (bot panelida emas) — holatni shu yerdan olamiz.
// Holat faqat oldinga siljiydi; mijozga faqat "yo'lda" va "yetkazildi" haqida xabar boriladi
// ("qabul qilindi" xabari buyurtma berilganda allaqachon yuborilgan).
const IIKO_STATUS_MAP = {
  Unconfirmed: 'new', WaitCooking: 'accepted', ReadyForCooking: 'accepted',
  CookingStarted: 'cooking', CookingCompleted: 'cooking', Waiting: 'cooking',
  OnWay: 'on_way', Delivered: 'delivered', Closed: 'delivered', Cancelled: 'cancelled'
};
const STATUS_RANK = { new: 0, accepted: 1, cooking: 2, on_way: 3, delivered: 4 };
let iikoStatusErrAt = 0;

// Buyurtma iiko'ga tushmasa oshxona uni ko'rmaydi — buyurtmalar guruhini ogohlantiramiz (oddiy matn)
function alertIikoFailure(orderId, reason) {
  const t = "⚠️ Buyurtma #"+orderId+" iiko'ga tushmadi"+(reason ? ":\n"+String(reason).slice(0, 200) : '')+
    "\n\nOshxona bu buyurtmani ko'rmaydi — iltimos, kassada qo'lda kiriting.";
  for (const id of orderRecipients()) bot.telegram.sendMessage(id, t).catch(()=>{});
}

async function syncIikoStatuses() {
  if (!iiko.isConfigured()) return;
  const active = db.prepare(
    "SELECT id, iiko_order_id, status, iiko_status, (created_at >= datetime('now', ?)) AS fresh FROM orders WHERE iiko_order_id IS NOT NULL" +
    " AND status NOT IN ('delivered','cancelled') AND created_at >= datetime('now','-2 days') ORDER BY id DESC LIMIT 100"
  ).all('-'+NOTIFY_MAX_AGE_H+' hours');
  if (!active.length) return;
  let r;
  try {
    r = await iiko.getDeliveriesByIds(active.map(o => o.iiko_order_id));
  } catch (e) {
    // Har daqiqada logni to'ldirmaslik uchun — 10 daqiqada bir marta
    if (Date.now() - iikoStatusErrAt > 10 * 60 * 1000) { iikoStatusErrAt = Date.now(); console.warn('[iiko] status olinmadi:', e.message); }
    return;
  }
  const byId = new Map(((r && r.orders) || []).map(x => [x.id, x]));
  for (const o of active) {
    const info = byId.get(o.iiko_order_id);
    if (!info) continue;
    if (info.creationStatus === 'Error') {
      if (o.iiko_status !== 'CreationError') {
        const reason = String((info.errorInfo && (info.errorInfo.message || info.errorInfo.code)) || 'creation error').slice(0, 250);
        db.prepare("UPDATE orders SET iiko_status='CreationError', iiko_sync_error=? WHERE id=?").run(reason, o.id);
        console.warn('[iiko] order#'+o.id+' iiko\'da yaratilmadi: '+reason);
        if (o.fresh) alertIikoFailure(o.id, reason);
      }
      continue;
    }
    const st = info.order && info.order.status;
    if (!st) continue;
    if (st !== o.iiko_status) db.prepare('UPDATE orders SET iiko_status=? WHERE id=?').run(st, o.id);
    const next = IIKO_STATUS_MAP[st];
    if (!next) continue;
    if (next === 'cancelled') {
      db.prepare("UPDATE orders SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(o.id);
      if (promo.releaseForOrder(o.id)) console.log('[promo] order#'+o.id+' bekor — aksiya mijozga qaytarildi');
      console.log('[iiko] order#'+o.id+' bekor qilindi (iiko)');
      continue;
    }
    if (STATUS_RANK[next] <= (STATUS_RANK[o.status] != null ? STATUS_RANK[o.status] : -1)) continue;
    db.prepare('UPDATE orders SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(next, o.id);
    stampDelivered(o.id, next);
    console.log('[iiko] order#'+o.id+' '+o.status+' → '+next+' ('+st+')'+(o.fresh ? '' : ' — eski, mijozga xabarsiz'));
    if (!o.fresh) { db.prepare('UPDATE orders SET feedback_sent=1 WHERE id=?').run(o.id); continue; }
    if (next === 'on_way' || next === 'delivered') notifyCustomer(db.prepare('SELECT * FROM orders WHERE id=?').get(o.id));
  }
}

const ORDER_TICK_SEC = Math.max(1, parseInt(process.env.ORDER_STATUS_POLL_SEC || '60') || 60);
let orderTickBusy = false;
async function orderTick() {
  if (orderTickBusy) return;
  orderTickBusy = true;
  try {
    await syncIikoStatuses();
    await sendDueFeedbackRequests();
  } catch (e) { console.warn('[orders] tick:', e.message); }
  finally { orderTickBusy = false; }
}
setInterval(orderTick, ORDER_TICK_SEC * 1000);
setTimeout(orderTick, Math.min(15, ORDER_TICK_SEC) * 1000);

// ── API ───────────────────────────────────────────────────────────────────────

// Birinchi buyurtma aksiyasi: mijoz uchun holat (taklif, foydalana oladimi, sababi)
app.get('/api/promo', (req, res) => {
  const st = promo.statusFor(getTid(req));
  delete st.customer_phone;
  res.json(st);
});

app.get('/api/menu', (req, res) => {
  const cats = db.prepare('SELECT * FROM categories WHERE active=1 ORDER BY sort_order').all();
  const prods = db.prepare('SELECT * FROM products WHERE active=1').all();
  cats.forEach(c => { c.products = prods.filter(p => p.category_id===c.id); });
  res.json(cats);
});

app.post('/api/user', (req, res) => {
  const tgUser = getTgUser(req);
  if (!tgUser) return res.status(401).json({ error: 'Unauthorized' });
  const telegram_id = String(tgUser.id);
  db.prepare('INSERT OR IGNORE INTO users (telegram_id,first_name,last_name,username) VALUES (?,?,?,?)').run(telegram_id, tgUser.first_name||'', tgUser.last_name||'', tgUser.username||'');
  if (ADMIN_IDS.includes(String(telegram_id))) db.prepare("UPDATE users SET role='admin' WHERE telegram_id=?").run(telegram_id);
  else if (COURIER_IDS.includes(String(telegram_id))) db.prepare("UPDATE users SET role='courier' WHERE telegram_id=?").run(telegram_id);
  res.json(db.prepare('SELECT * FROM users WHERE telegram_id=?').get(telegram_id));
});

// Savatchani DB bo'yicha tekshiradi: mahsulot ham, kategoriyasi ham faol bo'lishi shart.
// Nom va narx mijozdan emas, DB'dan olinadi (aks holda narx/jami soxtalashtirilishi mumkin).
// Muvaffaqiyat: {items, total}. Xato: {error} yoki {error, unavailable_ids}.
function priceOrderItems(rawItems, allowEmpty) {
  if (allowEmpty && Array.isArray(rawItems) && rawItems.length === 0) return { items: [], total: 0 };
  if (!Array.isArray(rawItems) || rawItems.length === 0) return { error: "Savatcha bo'sh" };
  if (rawItems.length > 100) return { error: "Savatchada mahsulot juda ko'p" };
  const qtyById = new Map();
  for (const it of rawItems) {
    const id = Number(it && it.id), qty = Number(it && it.qty);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      return { error: "Savatchada noto'g'ri mahsulot yoki miqdor" };
    }
    qtyById.set(id, (qtyById.get(id) || 0) + qty);
  }
  const ids = Array.from(qtyById.keys());
  const rows = db.prepare('SELECT p.id, p.name_uz, p.price, p.active, c.active AS cat_active FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.id IN ('+ids.map(() => '?').join(',')+')').all(...ids);
  const byId = new Map(rows.map(p => [p.id, p]));
  const unavailable = ids.filter(id => {
    const p = byId.get(id);
    return !p || !p.active || !p.cat_active || p.price == null || p.price < 0;
  });
  if (unavailable.length) {
    const names = unavailable.map(id => {
      const p = byId.get(id), sent = rawItems.find(i => Number(i.id) === id);
      return (p && p.name_uz) || (sent && sent.name_uz) || ('#'+id);
    });
    return { error: 'Kechirasiz, hozir mavjud emas: '+names.join(', ')+'.', unavailable_ids: unavailable };
  }
  const items = ids.map(id => {
    const p = byId.get(id);
    return { id, name_uz: p.name_uz, qty: qtyById.get(id), price: p.price };
  });
  return { items, total: items.reduce((s, i) => s + i.price * i.qty, 0) };
}

app.post('/api/orders', async (req, res) => {
  const { payment } = req.body;
  // Mijoz yuborgan matn va raqamlar admin/kuryer panellarida ko'rsatiladi — turini va uzunligini cheklaymiz
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const user_name = str(req.body.user_name, 60), user_phone = str(req.body.user_phone, 20);
  const address = str(req.body.address, 200), comment = str(req.body.comment, 500);
  const hasGeo = Number.isFinite(req.body.lat) && Number.isFinite(req.body.lng);
  const lat = hasGeo ? req.body.lat : null, lng = hasGeo ? req.body.lng : null;
  let bonusUsed = Math.max(0, parseInt(req.body.bonus_used || 0) || 0);
  const deliveryType = req.body.delivery_type === 'pickup' ? 'pickup' : 'delivery';

  // Buyurtma faqat Telegram mini-app orqali (imzolangan initData bilan) qabul qilinadi
  const tgUser = getTgUser(req);
  if (!tgUser) return res.status(401).json({ error: "Buyurtma faqat Telegram orqali beriladi. Mini-appni botdagi «🛒 Menyuni ochish» tugmasi orqali qayta oching." });
  const user_id = String(tgUser.id);
  if (!/^\+?\d{9,15}$/.test(user_phone)) return res.status(400).json({ error: "Telefon raqami noto'g'ri" });

  if (!PAYMENT_METHODS.includes(payment)) {
    return res.status(400).json({ error: ['click', 'payme'].includes(payment)
      ? "Click va Payme orqali to'lov tez orada qo'shiladi. Hozircha naqd to'lang."
      : 'Invalid payment method' });
  }
  if (bonusUsed > 0 && !LOYALTY_ENABLED) return res.status(400).json({ error: 'Bonus karta tez orada ishga tushadi.' });

  // Birinchi buyurtma aksiyasi (1+1): {promo: {gift_id}} — savatchada faqat bitta aksiya qatori bo'ladi
  let promoOrder = null;
  if (req.body.promo) {
    promoOrder = promo.buildOrderLines(user_id, req.body.promo.gift_id);
    if (promoOrder.error) return res.status(409).json({ error: promoOrder.error, promo_invalid: true });
  }
  const priced = priceOrderItems(req.body.items || [], !!promoOrder);
  if (priced.error) return res.status(priced.unavailable_ids ? 409 : 400).json(priced);
  const items = promoOrder ? priced.items.concat(promoOrder.lines) : priced.items;
  const total = priced.total + (promoOrder ? promoOrder.offer.price : 0);
  // Savatcha ochilganidan beri narx o'zgargan bo'lsa — mijoz yangi jamini ko'rib, qayta tasdiqlasin
  if (req.body.total != null && Number(req.body.total) !== total) {
    return res.status(409).json({ error: "Narxlar yangilandi. Yangi jami: "+total.toLocaleString()+" so'm. Savatchani tekshirib, qayta tasdiqlang.", price_changed: true, total });
  }

  // Yetkazib berish narxi — yo'l (marshrut) masofasi bo'yicha. GPS bo'lmasa — lokatsiya kelgach hisoblanadi
  let deliveryFee = null, deliveryMeters = null, deliveryApprox = 0, feePending = 0;
  if (deliveryType === 'delivery') {
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      const q = await deliveryQuote(lat, lng);
      if (q.outOfRange) {
        return res.status(400).json({ error: "Manzilingizgacha "+(q.byAir ? '' : "yo'l bo'yicha ")+fmtDist(q.meters)+". Yetkazib berish "+fmtDist(MAX_DELIVERY_METERS)+" gacha. O'zi olib ketishni tanlashingiz mumkin." });
      }
      deliveryFee = q.fee; deliveryMeters = q.meters; deliveryApprox = q.approx ? 1 : 0;
    } else {
      feePending = 1;
    }
  }
  // Onlayn to'lovda summa oldindan aniq bo'lishi kerak
  if (payment !== 'cash' && feePending) {
    return res.status(400).json({ error: "Onlayn to'lov uchun avval lokatsiyani yuboring — yetkazib berish narxi masofaga qarab hisoblanadi." });
  }

  // Bonus ishlatish — validatsiya
  if (bonusUsed > 0) {
    const customer = getCustomer(user_id);
    if (!customer) return res.status(400).json({ error: 'Bonus ishlatish uchun ro\'yxatdan o\'ting' });
    const allowedMax = maxBonusForOrder(total, customer.bonus_balance);
    if (bonusUsed > allowedMax) return res.status(400).json({ error: "Bonus limiti oshib ketdi. Maksimum: "+allowedMax.toLocaleString()+" so'm" });
  }

  // Buyurtma va aksiyadan foydalanish bitta tranzaksiyada: parallel ikkinchi aksiya buyurtmasi UNIQUE'da to'xtaydi
  let r;
  try {
    r = db.transaction(() => {
      const ins = db.prepare('INSERT INTO orders (user_id,user_name,user_phone,items,total,address,lat,lng,comment,payment,bonus_used,delivery_type,delivery_fee,delivery_fee_pending,delivery_meters,delivery_approx,promo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(user_id, user_name, user_phone, JSON.stringify(items), total, address, lat, lng, comment, payment, bonusUsed, deliveryType, deliveryFee, feePending, deliveryMeters, deliveryApprox, promoOrder ? promo.PROMO_KEY : null);
      if (promoOrder) promo.recordRedemption(promoOrder.redemption, ins.lastInsertRowid);
      return ins;
    })();
  } catch (e) {
    if (promoOrder && /UNIQUE/.test(e.message)) {
      return res.status(409).json({ error: 'Siz bu aksiyadan foydalangansiz. Aksiya har bir mijoz uchun faqat bir marta amal qiladi.', promo_invalid: true });
    }
    throw e;
  }
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(r.lastInsertRowid);

  if (bonusUsed > 0) {
    debitBonus(user_id, bonusUsed, 'order_spend', order.id);
  }

  notifyAdmin(order);
  notifyCustomerNewOrder(order);

  // iiko-ga buyurtma yuborish (fonda)
  if (iiko.isConfigured()) {
    const customer = getCustomer(user_id);
    const itemsArr = JSON.parse(order.items);
    setImmediate(async () => {
      try {
        const result = await pushOrderToIiko({
          user_name: order.user_name,
          user_phone: order.user_phone,
          address: order.address,
          lat: order.lat,
          lng: order.lng,
          comment: order.comment,
          delivery_type: order.delivery_type,
          delivery_fee_text: deliveryFeeText(order, true),
          promo_text: order.promo ? promoLabel(order) : '',
          card_number: customer && customer.card_number
        }, itemsArr);
        if (result.ok && result.orderId) {
          db.prepare('UPDATE orders SET iiko_order_id=? WHERE id=?').run(result.orderId, order.id);
        } else if (result.error) {
          db.prepare('UPDATE orders SET iiko_sync_error=? WHERE id=?').run(result.error.slice(0, 250), order.id);
          console.warn('[iiko] order#'+order.id+' sync failed:', result.error);
          alertIikoFailure(order.id, result.error);
        } else if (result.skipped === 'no_iiko_items') {
          alertIikoFailure(order.id, "mahsulotlar iiko menyusiga bog'lanmagan");
        }
      } catch(e) { console.warn('[iiko] push exception:', e.message); }
    });
  }

  const response = {
    ok: true,
    order_id: r.lastInsertRowid,
    delivery_type: deliveryType,
    eta_text: orderEtaText(order),
    eta_window: orderEtaWindow(order),
    delivery_fee: order.delivery_fee,
    delivery_meters: order.delivery_meters,
    delivery_fee_pending: !!order.delivery_fee_pending,
    payable: orderPayable(order)
  };

  // Payme bilan to'lov — checkout havolasini qaytaramiz
  if (payment === 'payme' && payme.isConfigured()) {
    const amountTiyin = orderPayable(order) * 100;
    const callback = APP_URL + '/payme/return?order_id=' + order.id;
    response.payme_url = payme.checkoutUrl(order.id, amountTiyin, callback);
    response.payment = 'payme';
  }

  res.json(response);
});

// ── PAYME MERCHANT API (JSON-RPC 2.0 webhook) ─────────────────────────────────
// Payme serveri BU endpointga so'rov yuboradi. Merchant kabinetda Endpoint URL:
//   <APP_URL>/payme

// Buyurtma uchun Payme kutayotgan summa (tiyinda)
function paymeExpectedAmount(order) {
  return orderPayable(order) * 100;
}

// account.order_id orqali buyurtmani topib, to'lov mumkinligini tekshiradi.
// Muvaffaqiyat: {order}. Xato: {error: rpcError}.
function paymeResolveOrder(params) {
  const account = params && params.account;
  const rawId = account && account[payme.ACCOUNT_FIELD];
  if (!rawId || !/^\d+$/.test(String(rawId))) {
    return { error: payme.rpcError(payme.ERR.INVALID_ACCOUNT,
      payme.msg('Неверный номер заказа', "Buyurtma raqami noto'g'ri", 'Invalid order number'), payme.ACCOUNT_FIELD) };
  }
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(String(rawId));
  if (!order || order.payment !== 'payme') {
    return { error: payme.rpcError(payme.ERR.INVALID_ACCOUNT,
      payme.msg('Заказ не найден', 'Buyurtma topilmadi', 'Order not found'), payme.ACCOUNT_FIELD) };
  }
  return { order };
}

// CheckPerformTransaction mantiqi (bir necha metodda qayta ishlatiladi)
function paymeCheckPerform(params) {
  const r = paymeResolveOrder(params);
  if (r.error) return { error: r.error };
  const order = r.order;
  // Buyurtma allaqachon to'langan yoki to'lov rad etilgan bo'lsa — yangi to'lov mumkin emas
  if (order.payment_status === 'paid') {
    return { error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
      payme.msg('Заказ уже оплачен', "Buyurtma allaqachon to'langan", 'Order already paid')) };
  }
  const expected = paymeExpectedAmount(order);
  if (Number(params.amount) !== expected) {
    return { error: payme.rpcError(payme.ERR.INVALID_AMOUNT,
      payme.msg('Неверная сумма', "Summa noto'g'ri", 'Invalid amount')) };
  }
  return { order };
}

function paymeTxByPaycomId(paycomId) {
  return db.prepare('SELECT * FROM payme_transactions WHERE paycom_id=?').get(String(paycomId));
}

// Buyurtmada boshqa faol (CREATED/COMPLETED) tranzaksiya bor-yo'qligini tekshiradi
function paymeActiveTxForOrder(orderId, exceptPaycomId) {
  return db.prepare(
    "SELECT * FROM payme_transactions WHERE order_id=? AND state IN (?, ?) AND paycom_id != ?"
  ).get(orderId, payme.STATE.CREATED, payme.STATE.COMPLETED, String(exceptPaycomId || ''));
}

const PAYME_METHODS = {
  CheckPerformTransaction(params) {
    const r = paymeCheckPerform(params);
    if (r.error) return { error: r.error };
    return { result: { allow: true } };
  },

  CreateTransaction(params) {
    const existing = paymeTxByPaycomId(params.id);
    if (existing) {
      if (existing.state !== payme.STATE.CREATED) {
        return { error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
          payme.msg('Невозможно выполнить операцию', "Amalni bajarib bo'lmaydi", 'Unable to perform operation')) };
      }
      // Muddati o'tgan bo'lsa — bekor qilamiz
      if (Date.now() - existing.create_time > payme.TIMEOUT_MS) {
        db.prepare('UPDATE payme_transactions SET state=?, cancel_time=?, reason=4 WHERE id=?')
          .run(payme.STATE.CANCELLED, Date.now(), existing.id);
        return { error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
          payme.msg('Время транзакции истекло', 'Tranzaksiya muddati tugadi', 'Transaction timed out')) };
      }
      return { result: { create_time: existing.create_time, transaction: String(existing.id), state: existing.state } };
    }

    const r = paymeCheckPerform(params);
    if (r.error) return { error: r.error };
    const order = r.order;
    // Buyurtmada boshqa faol tranzaksiya bo'lsa — band
    if (paymeActiveTxForOrder(order.id, params.id)) {
      return { error: payme.rpcError(payme.ERR.INVALID_ACCOUNT,
        payme.msg('Заказ обрабатывается другой транзакцией', "Buyurtma boshqa tranzaksiyada", 'Order is being processed'), payme.ACCOUNT_FIELD) };
    }
    const createTime = Number(params.time) || Date.now();
    const ins = db.prepare('INSERT INTO payme_transactions (paycom_id, order_id, amount, state, create_time) VALUES (?,?,?,?,?)')
      .run(String(params.id), order.id, Number(params.amount), payme.STATE.CREATED, createTime);
    db.prepare("UPDATE orders SET payment_status='checking', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(order.id);
    return { result: { create_time: createTime, transaction: String(ins.lastInsertRowid), state: payme.STATE.CREATED } };
  },

  PerformTransaction(params) {
    const tx = paymeTxByPaycomId(params.id);
    if (!tx) {
      return { error: payme.rpcError(payme.ERR.TRANSACTION_NOT_FOUND,
        payme.msg('Транзакция не найдена', 'Tranzaksiya topilmadi', 'Transaction not found')) };
    }
    if (tx.state === payme.STATE.CREATED) {
      // Muddat tekshiruvi
      if (Date.now() - tx.create_time > payme.TIMEOUT_MS) {
        db.prepare('UPDATE payme_transactions SET state=?, cancel_time=?, reason=4 WHERE id=?')
          .run(payme.STATE.CANCELLED, Date.now(), tx.id);
        return { error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
          payme.msg('Время транзакции истекло', 'Tranzaksiya muddati tugadi', 'Transaction timed out')) };
      }
      const performTime = Date.now();
      db.prepare('UPDATE payme_transactions SET state=?, perform_time=? WHERE id=?')
        .run(payme.STATE.COMPLETED, performTime, tx.id);
      // Buyurtmani to'langan deb belgilaymiz + xabar
      db.prepare("UPDATE orders SET payment_status='paid', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(tx.order_id);
      try {
        const order = db.prepare('SELECT * FROM orders WHERE id=?').get(tx.order_id);
        if (order) {
          orderRecipients().forEach(id => {
            bot.telegram.sendMessage(id, "✅ Buyurtma #"+order.id+" uchun Payme to'lovi qabul qilindi ("+orderPayable(order).toLocaleString()+" so'm).").catch(()=>{});
          });
          if (order.user_id && order.user_id !== 'anon') {
            bot.telegram.sendMessage(order.user_id, "✅ To'lovingiz qabul qilindi! Buyurtma #"+order.id+" tasdiqlandi.").catch(()=>{});
          }
        }
      } catch(e) { console.warn('[payme] perform notify:', e.message); }
      return { result: { transaction: String(tx.id), perform_time: performTime, state: payme.STATE.COMPLETED } };
    }
    if (tx.state === payme.STATE.COMPLETED) {
      return { result: { transaction: String(tx.id), perform_time: tx.perform_time, state: payme.STATE.COMPLETED } };
    }
    return { error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
      payme.msg('Невозможно выполнить операцию', "Amalni bajarib bo'lmaydi", 'Unable to perform operation')) };
  },

  CancelTransaction(params) {
    const tx = paymeTxByPaycomId(params.id);
    if (!tx) {
      return { error: payme.rpcError(payme.ERR.TRANSACTION_NOT_FOUND,
        payme.msg('Транзакция не найдена', 'Tranzaksiya topilmadi', 'Transaction not found')) };
    }
    const reason = params.reason !== undefined ? params.reason : null;
    if (tx.state === payme.STATE.CREATED) {
      const cancelTime = Date.now();
      db.prepare('UPDATE payme_transactions SET state=?, cancel_time=?, reason=? WHERE id=?')
        .run(payme.STATE.CANCELLED, cancelTime, reason, tx.id);
      db.prepare("UPDATE orders SET payment_status='rejected', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(tx.order_id);
      return { result: { transaction: String(tx.id), cancel_time: cancelTime, state: payme.STATE.CANCELLED } };
    }
    if (tx.state === payme.STATE.COMPLETED) {
      const cancelTime = Date.now();
      db.prepare('UPDATE payme_transactions SET state=?, cancel_time=?, reason=? WHERE id=?')
        .run(payme.STATE.CANCELLED_AFTER_COMPLETE, cancelTime, reason, tx.id);
      db.prepare("UPDATE orders SET payment_status='rejected', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(tx.order_id);
      try {
        orderRecipients().forEach(id => {
          bot.telegram.sendMessage(id, "↩️ Buyurtma #"+tx.order_id+" uchun Payme to'lovi BEKOR qilindi (refund).").catch(()=>{});
        });
      } catch(e) {}
      return { result: { transaction: String(tx.id), cancel_time: cancelTime, state: payme.STATE.CANCELLED_AFTER_COMPLETE } };
    }
    // Allaqachon bekor qilingan — idempotent
    return { result: { transaction: String(tx.id), cancel_time: tx.cancel_time, state: tx.state } };
  },

  CheckTransaction(params) {
    const tx = paymeTxByPaycomId(params.id);
    if (!tx) {
      return { error: payme.rpcError(payme.ERR.TRANSACTION_NOT_FOUND,
        payme.msg('Транзакция не найдена', 'Tranzaksiya topilmadi', 'Transaction not found')) };
    }
    return { result: {
      create_time: tx.create_time,
      perform_time: tx.perform_time || 0,
      cancel_time: tx.cancel_time || 0,
      transaction: String(tx.id),
      state: tx.state,
      reason: tx.reason !== null && tx.reason !== undefined ? tx.reason : null
    } };
  },

  GetStatement(params) {
    const from = Number(params.from) || 0;
    const to = Number(params.to) || Date.now();
    const rows = db.prepare('SELECT * FROM payme_transactions WHERE create_time>=? AND create_time<=? ORDER BY create_time ASC').all(from, to);
    return { result: { transactions: rows.map(tx => ({
      id: tx.paycom_id,
      time: tx.create_time,
      amount: tx.amount,
      account: { [payme.ACCOUNT_FIELD]: String(tx.order_id) },
      create_time: tx.create_time,
      perform_time: tx.perform_time || 0,
      cancel_time: tx.cancel_time || 0,
      transaction: String(tx.id),
      state: tx.state,
      reason: tx.reason !== null && tx.reason !== undefined ? tx.reason : null
    })) } };
  }
};

app.post('/payme', (req, res) => {
  const body = req.body || {};
  const id = body.id !== undefined ? body.id : null;
  const send = (payload) => res.status(200).json(Object.assign({ jsonrpc: '2.0', id }, payload));

  // Auth tekshiruvi
  if (!payme.checkAuth(req.headers['authorization'])) {
    return send({ error: payme.rpcError(payme.ERR.INSUFFICIENT_PRIVILEGE,
      payme.msg('Недостаточно привилегий', "Ruxsat yetarli emas", 'Insufficient privilege')) });
  }

  const method = body.method;
  const handler = PAYME_METHODS[method];
  if (!handler) {
    return send({ error: payme.rpcError(payme.ERR.METHOD_NOT_FOUND,
      payme.msg('Метод не найден', 'Metod topilmadi', 'Method not found')) });
  }

  try {
    const out = handler(body.params || {});
    return send(out);
  } catch (e) {
    console.error('[payme] handler error:', e.message);
    return send({ error: payme.rpcError(payme.ERR.COULD_NOT_PERFORM,
      payme.msg('Внутренняя ошибка', 'Ichki xatolik', 'Internal error')) });
  }
});

// Payme checkout dan qaytish sahifasi (foydalanuvchi to'lovdan keyin bu yerga qaytadi)
app.get('/payme/return', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payme</title></head>'+
    '<body style="font-family:sans-serif;text-align:center;padding:40px"><h2>✅ Rahmat!</h2>'+
    "<p>To'lov jarayoni yakunlandi. Buyurtmangiz holatini Telegram botdan kuzatishingiz mumkin.</p>"+
    '<script>if(window.Telegram&&Telegram.WebApp){Telegram.WebApp.close();}</script></body></html>');
});

// Admin: Payme konfiguratsiya holati
app.get('/api/admin/payme/status', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({
    configured: payme.isConfigured(),
    endpoint_url: APP_URL + '/payme',
    recent: db.prepare('SELECT paycom_id, order_id, amount, state, create_time, perform_time, cancel_time FROM payme_transactions ORDER BY id DESC LIMIT 20').all(),
    config: payme.config
  });
});

// Mini app uchun konfiguratsiya (radius, restoran manzil, ETA)
app.get('/api/config', (req, res) => {
  res.json({
    restaurant_name: RESTAURANT_NAME,
    work_hours: WORK_HOURS,
    restaurant_lat: RESTAURANT_LAT,
    restaurant_lng: RESTAURANT_LNG,
    restaurant_address: RESTAURANT_ADDRESS,
    delivery_radius_km: DELIVERY_RADIUS_KM,
    eta_min_minutes: ETA_MIN_MINUTES,
    eta_max_minutes: ETA_MAX_MINUTES,
    pickup_eta_min_minutes: PICKUP_ETA_MIN_MINUTES,
    pickup_eta_max_minutes: PICKUP_ETA_MAX_MINUTES,
    bonus_percent: BONUS_PERCENT,
    welcome_bonus: WELCOME_BONUS,
    bonus_ttl_days: BONUS_TTL_DAYS,
    max_bonus_use_percent: MAX_BONUS_USE_PERCENT,
    payment_methods: PAYMENT_METHODS,
    loyalty_enabled: LOYALTY_ENABLED,
    delivery_fees: DELIVERY_FEES
  });
});

// Mini-app: GPS olingach yetkazib berish narxini ko'rsatish uchun (yo'l masofasi bo'yicha).
// Marshrut API'si begonalar tomonidan ishlatilmasligi uchun faqat imzolangan initData bilan
app.get('/api/delivery/quote', async (req, res) => {
  if (!getTgUser(req)) return res.status(401).json({ error: 'Unauthorized' });
  const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }
  const q = await deliveryQuote(lat, lng);
  res.json({ fee: q.fee, meters: q.meters, approx: q.approx, out_of_range: q.outOfRange, by_air: !!q.byAir, max_meters: MAX_DELIVERY_METERS });
});

// Admin: foydalanuvchilarga ommaviy xabar yuborish
// Fonda ishlaydi — Railway 60s edge timeout-iga tushib qolmaslik uchun.
const broadcastJobs = new Map();
app.post('/api/admin/broadcast', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const message = (req.body && req.body.message || '').trim();
  if (!message) return res.status(400).json({ error: "Xabar bo'sh" });

  // Telegram identifiers — har qanday tanish manbalardan to'planadi
  const ids = new Set();
  try {
    db.prepare("SELECT telegram_id FROM customers WHERE telegram_id IS NOT NULL").all().forEach(r => r.telegram_id && ids.add(String(r.telegram_id)));
  } catch(e) {}
  try {
    db.prepare("SELECT telegram_id FROM users WHERE role IS NULL OR role='customer'").all().forEach(r => r.telegram_id && ids.add(String(r.telegram_id)));
  } catch(e) {}
  const recipients = Array.from(ids);

  const jobId = String(Date.now()) + '_' + Math.random().toString(36).slice(2,8);
  const job = { id: jobId, total: recipients.length, sent: 0, failed: 0, done: false, started: new Date().toISOString() };
  broadcastJobs.set(jobId, job);

  // Foydalanuvchiga darhol javob qaytaramiz
  res.json({ ok: true, job_id: jobId, total: recipients.length, sent: 0, failed: 0, accepted: true });

  // Fonda yuborish
  (async () => {
    for (const tid of recipients) {
      try {
        await bot.telegram.sendMessage(tid, message);
        job.sent++;
      } catch(e) {
        job.failed++;
      }
      // Telegram rate-limit (~30 msg/sec): xavfsiz 40ms pauza
      await new Promise(r => setTimeout(r, 40));
    }
    job.done = true;
    job.finished = new Date().toISOString();
    // 30 daqiqadan keyin map'dan tozalash
    setTimeout(() => broadcastJobs.delete(jobId), 30*60*1000);
  })().catch(e => { job.error = e.message; job.done = true; });
});

app.get('/api/admin/broadcast/:jobId', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const job = broadcastJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// Admin: Mavjud mijozlarni iiko-ga ommaviy sinxronlash
app.post('/api/admin/iiko/sync-customers', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  if (!iiko.isConfigured() || !iiko.crmEnabled()) {
    return res.status(400).json({ error: 'iiko CRM disabled' });
  }
  const customers = db.prepare("SELECT telegram_id, phone, card_number, iiko_customer_id FROM customers WHERE phone IS NOT NULL AND phone != ''").all();
  const toSync = customers.filter(c => !c.iiko_customer_id);
  res.json({ ok: true, total: customers.length, to_sync: toSync.length, accepted: true });

  // Fonda sinxronlash
  (async () => {
    let ok = 0, fail = 0;
    for (const c of toSync) {
      try {
        const r = await syncCustomerToIiko(c.telegram_id);
        if (r.ok) ok++; else fail++;
      } catch(e) { fail++; }
      await new Promise(r => setTimeout(r, 200));
    }
    console.log('[iiko] bulk customer sync done:', { ok, fail, total: toSync.length });
  })().catch(e => console.error('[iiko] bulk sync error:', e.message));
});

// Admin: iiko menyusini qo'lda sinxronlash
app.post('/api/admin/iiko/sync-menu', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  if (!iiko.isConfigured()) return res.status(400).json({ error: 'iiko not configured' });
  try {
    const result = await syncIikoMenu();
    res.json(result);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Admin: iiko ulanish holati va konfiguratsiya
app.get('/api/admin/iiko/status', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const out = {
    configured: iiko.isConfigured(),
    crm_enabled: iiko.crmEnabled(),
    organization_id: iiko.config.ORG_ID || null,
    terminal_group_id: iiko.config.TERMINAL_GROUP_ID || null,
    external_menu_id: process.env.IIKO_EXTERNAL_MENU_ID || null
  };
  if (out.configured) {
    try { await iiko.getToken(); out.token_ok = true; }
    catch(e) { out.token_ok = false; out.token_error = e.message; }
    // Diagnostika: nomenclature, list menus, external menu
    try {
      const noms = await iiko.getNomenclature();
      out.nomenclature_ok = true;
      out.nomenclature_products = (noms.products||[]).length;
    } catch(e) { out.nomenclature_ok = false; out.nomenclature_error = (e.message||'').slice(0,300); }
    try {
      const list = await iiko.listExternalMenus();
      out.menus_ok = true;
      out.menus = (list.externalMenus||[]).map(m => ({id:m.id, name:m.name}));
    } catch(e) { out.menus_ok = false; out.menus_error = (e.message||'').slice(0,300); }
    try {
      const menuId = process.env.IIKO_EXTERNAL_MENU_ID || (out.menus && out.menus[0] && out.menus[0].id);
      if (menuId) {
        const m = await iiko.getExternalMenu(menuId);
        out.external_menu_ok = true;
        out.external_menu_categories = (m.itemCategories||[]).length;
        out.external_menu_items = (m.itemCategories||[]).reduce((s,c)=>s+(c.items||[]).length, 0);
      }
    } catch(e) { out.external_menu_ok = false; out.external_menu_error = (e.message||'').slice(0,300); }
  }
  res.json(out);
});

// Mijoz profili: balans, karta, oxirgi tranzaksiyalar
app.get('/api/customer/me', (req, res) => {
  const tid = getTid(req);
  if (!tid) return res.status(401).json({ error: 'No telegram_id' });
  const customer = getCustomer(tid);
  if (!customer) return res.json({ registered: false });
  const tx = db.prepare("SELECT id, amount, kind, reason, order_id, expires_at, created_at FROM bonus_transactions WHERE customer_telegram_id=? ORDER BY created_at DESC LIMIT 30").all(tid);
  // Eng yaqin tugaydigan kredit
  const nextExpire = db.prepare("SELECT MIN(expires_at) as next_expire FROM bonus_transactions WHERE customer_telegram_id=? AND kind='credit' AND remaining>0 AND expires_at>datetime('now')").get(tid);
  res.json({
    registered: true,
    card_number: customer.card_number,
    bonus_balance: customer.bonus_balance,
    total_earned: customer.total_earned,
    total_spent: customer.total_spent,
    phone: customer.phone,
    first_name: customer.first_name,
    transactions: tx,
    next_expire: nextExpire ? nextExpire.next_expire : null,
    config: {
      bonus_percent: BONUS_PERCENT,
      welcome_bonus: WELCOME_BONUS,
      ttl_days: BONUS_TTL_DAYS,
      max_use_percent: MAX_BONUS_USE_PERCENT
    }
  });
});

// QR kod rasm — karta_raqami ni kodlaydi
app.get('/qr/:cardNumber', async (req, res) => {
  const cn = (req.params.cardNumber || '').replace(/\.png$/i, '').replace(/\D/g, '');
  if (!cn || cn.length < 4) return res.status(400).send('invalid');
  try {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const buf = await QRCode.toBuffer(cn, { width: 400, margin: 2, errorCorrectionLevel: 'M' });
    res.send(buf);
  } catch(e) {
    res.status(500).send('error');
  }
});

// Admin ko'rinish: barcha mijozlar bazasi
app.get('/api/admin/customers', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const customers = db.prepare("SELECT * FROM customers ORDER BY created_at DESC LIMIT 500").all();
  res.json(customers);
});

// Admin: mijozlar fikrlari — baho / taklif / shikoyat. ?days=30 &category=rating &order_id=12
app.get('/api/admin/feedback', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const where = [], args = [];
  const days = parseInt(req.query.days);
  if (days > 0) { where.push("created_at >= datetime('now', ?)"); args.push('-'+Math.min(days, 3650)+' days'); }
  const orderId = parseInt(req.query.order_id);
  if (orderId > 0) { where.push('order_id = ?'); args.push(orderId); }
  const base = where.length ? ' WHERE '+where.join(' AND ') : '';

  // Umumiy ko'rsatkichlar tur filtrisiz — tur tugmalarida sonlar ko'rinsin
  const s = db.prepare(
    "SELECT COUNT(*) total, TOTAL(category='rating') ratings, TOTAL(category='suggestion') suggestions," +
    " TOTAL(category='complaint') complaints," +
    " TOTAL(category='rating' AND (kassir<=2 OR taom<=2 OR tozalik<=2)) low," +
    " ROUND(AVG(kassir),1) kassir, ROUND(AVG(taom),1) taom, ROUND(AVG(tozalik),1) tozalik FROM feedback" + base
  ).get(...args);

  const cat = ['rating', 'suggestion', 'complaint'].includes(req.query.category) ? req.query.category : null;
  const itemWhere = cat ? (base ? base+' AND category = ?' : ' WHERE category = ?') : base;
  const items = db.prepare(
    'SELECT id,user_id,user_name,username,category,kassir,taom,tozalik,comment,photo_file_id,shift,order_id,created_at FROM feedback' +
    itemWhere + ' ORDER BY id DESC LIMIT 300'
  ).all(...args, ...(cat ? [cat] : []));
  // Telegram file_id brauzerga berilmaydi — rasm /api/admin/feedback/:id/photo orqali olinadi
  for (const f of items) { f.has_photo = !!f.photo_file_id; delete f.photo_file_id; }

  res.json({
    summary: {
      total: s.total, ratings: s.ratings, suggestions: s.suggestions, complaints: s.complaints, low: s.low,
      avg: { kassir: s.kassir, taom: s.taom, tozalik: s.tozalik },
    },
    items,
  });
});

// Fikrga biriktirilgan rasm — Telegram'dan server orqali (bot tokeni brauzerga chiqmaydi)
app.get('/api/admin/feedback/:id/photo', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const row = db.prepare('SELECT photo_file_id FROM feedback WHERE id=?').get(parseInt(req.params.id) || 0);
  if (!row || !row.photo_file_id) return res.status(404).json({ error: 'Rasm topilmadi' });
  try {
    const link = await bot.telegram.getFileLink(row.photo_file_id);
    const r = await fetch(String(link));
    if (!r.ok) throw new Error('http ' + r.status);
    // Telegram fayl serveri ba'zan application/octet-stream qaytaradi; bot rasmlari doim JPEG
    const ct = r.headers.get('content-type') || '';
    res.set('Content-Type', ct.startsWith('image/') ? ct : 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.warn('[feedback] rasm olinmadi:', e.message);
    res.status(502).json({ error: "Rasmni Telegram'dan olib bo'lmadi" });
  }
});

// Admin: birinchi buyurtma aksiyasi sozlamalari va statistikasi
app.get('/api/admin/promo', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const products = db.prepare('SELECT p.id, p.name_uz, p.price, c.name_uz AS cat_name FROM products p LEFT JOIN categories c ON c.id=p.category_id' +
    ' WHERE p.active=1 AND c.active=1 ORDER BY c.sort_order, p.name_uz').all();
  res.json({ config: promo.getConfig(), active: !!promo.getOffer(), max_gifts: promo.MAX_GIFTS, products, stats: promo.stats() });
});

app.put('/api/admin/promo', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const r = promo.saveConfig(req.body || {});
  if (r.error) return res.status(400).json(r);
  console.log('[promo] sozlamalar yangilandi:', JSON.stringify(r.config));
  res.json({ ok: true, config: r.config, active: !!promo.getOffer() });
});

// Admin: mijozni iiko loyalty'da telefon bo'yicha jonli tekshirish
app.get('/api/admin/iiko/customer-info', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  if (!iiko.isConfigured() || !iiko.crmEnabled()) return res.status(400).json({ error: 'iiko CRM disabled' });
  const phone = (req.query.phone || '').trim();
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const info = await iiko.customerInfo(phone);
    if (!info || !info.id) return res.json({ found: false });
    res.json({
      found: true,
      id: info.id,
      name: ((info.name || '') + ' ' + (info.surname || '')).trim(),
      phone: info.phone,
      cards: (info.cards || []).map(c => c.number),
      wallets: (info.walletBalances || []).map(w => ({ name: w.name, balance: w.balance }))
    });
  } catch (e) {
    // iiko topilmagan mijoz uchun xato qaytaradi — buni "found:false" deb ko'rsatamiz
    res.json({ found: false, error: (e.message || '').slice(0, 150) });
  }
});

app.get('/api/orders/my', (req, res) => {
  const tid = getTid(req);
  if (!tid) return res.json([]);
  const orders = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20').all(tid);
  orders.forEach(o => { o.items = JSON.parse(o.items); });
  res.json(orders);
});

app.get('/api/admin/groups', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.prepare('SELECT * FROM chats ORDER BY added_at DESC').all());
});

// Ochiq endpoint — guruh kashf qilish uchun (sensitive emas, faqat saqlangan guruhlar)
app.get('/api/groups-discovered', (req, res) => {
  res.json(db.prepare('SELECT id, title, type, username FROM chats ORDER BY added_at DESC').all());
});

// Username orqali chat-ni resolve qilish va saqlash
// Bot username @ kerakmas, lekin guruhda admin bo'lishi shart
app.get('/api/resolve-chat', async (req, res) => {
  const u = (req.query.username || '').replace(/^@/, '');
  if (!u) return res.status(400).json({ error: 'username required' });
  try {
    const chat = await bot.telegram.getChat('@'+u);
    rememberChat(chat);
    res.json({ id: chat.id, title: chat.title, type: chat.type, username: chat.username });
  } catch(e) {
    res.status(500).json({ error: e.description || e.message });
  }
});

app.get('/api/admin/stats', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({
    new: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status='new'").get().c,
    accepted: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status='accepted'").get().c,
    cooking: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status='cooking'").get().c,
    on_way: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status='on_way'").get().c,
    delivered: db.prepare("SELECT COUNT(*) as c FROM orders WHERE status='delivered'").get().c,
    today_total: db.prepare("SELECT COALESCE(SUM(total + COALESCE(delivery_fee,0)),0) as s FROM orders WHERE date(created_at)=date('now') AND status='delivered'").get().s,
    pending_payment: db.prepare("SELECT COUNT(*) as c FROM orders WHERE payment_status='checking'").get().c,
  });
});

app.get('/api/admin/orders', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const s = req.query.status;
  const orders = (s && s!=='all')
    ? db.prepare('SELECT * FROM orders WHERE status=? ORDER BY created_at DESC').all(s)
    : db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
  orders.forEach(o => { o.items = JSON.parse(o.items); });
  res.json(orders);
});

app.put('/api/admin/orders/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { status, courier_id, courier_name, payment_status } = req.body;
  if (payment_status) {
    db.prepare('UPDATE orders SET payment_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(payment_status, req.params.id);
  }
  if (status) {
    db.prepare('UPDATE orders SET status=?,courier_id=?,courier_name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(status, courier_id||null, courier_name||null, req.params.id);
    stampDelivered(req.params.id, status);
    if (status === 'cancelled') promo.releaseForOrder(parseInt(req.params.id));
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    notifyCustomer(order);
    if (courier_id && status==='on_way') notifyCourier(courier_id, order);
  }
  res.json({ ok: true });
});

app.get('/api/admin/couriers', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.prepare("SELECT * FROM users WHERE role='courier'").all());
});

// Kategoriya boshqaruvi
app.get('/api/admin/categories', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.prepare('SELECT id, name_uz, name_ru, emoji, sort_order, active, iiko_group_id FROM categories ORDER BY sort_order, id').all());
});

app.post('/api/admin/categories', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { name_uz, name_ru, emoji, sort_order, iiko_group_id } = req.body || {};
  if (!name_uz) return res.status(400).json({ error: 'name_uz required' });
  // Mavjudligini tekshirish (iiko_group_id orqali)
  if (iiko_group_id) {
    const existing = db.prepare('SELECT id FROM categories WHERE iiko_group_id=?').get(iiko_group_id);
    if (existing) return res.json({ ok: true, id: existing.id, existed: true });
  }
  const maxOrder = (db.prepare('SELECT MAX(sort_order) as m FROM categories').get().m || 0) + 1;
  const r = db.prepare('INSERT INTO categories (name_uz, name_ru, emoji, sort_order, active, iiko_group_id) VALUES (?, ?, ?, ?, 1, ?)')
    .run(name_uz, name_ru || name_uz, emoji || '🍽', sort_order || maxOrder, iiko_group_id || null);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.put('/api/admin/categories/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { name_uz, name_ru, emoji, sort_order, active } = req.body || {};
  const sets = [], vals = [];
  if (name_uz !== undefined) { sets.push('name_uz=?'); vals.push(name_uz); }
  if (name_ru !== undefined) { sets.push('name_ru=?'); vals.push(name_ru); }
  if (emoji !== undefined) { sets.push('emoji=?'); vals.push(emoji); }
  if (sort_order !== undefined) { sets.push('sort_order=?'); vals.push(sort_order); }
  if (active !== undefined) { sets.push('active=?'); vals.push(active); }
  if (!sets.length) return res.status(400).json({ error: 'no fields' });
  vals.push(req.params.id);
  db.prepare('UPDATE categories SET '+sets.join(',')+' WHERE id=?').run(...vals);
  res.json({ ok: true });
});

app.get('/api/admin/products', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.prepare('SELECT p.*,c.name_uz as cat_name FROM products p JOIN categories c ON p.category_id=c.id ORDER BY c.sort_order,p.id').all());
});

app.post('/api/admin/products', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { name_uz, name_ru, desc_uz, desc_ru, price, category_id, image, iiko_id, iiko_group_id } = req.body;
  // Agar iiko_id bo'lsa, mavjudligini tekshirib upsert qilamiz
  if (iiko_id) {
    const existing = db.prepare('SELECT id FROM products WHERE iiko_id=?').get(iiko_id);
    if (existing) {
      db.prepare("UPDATE products SET name_uz=?,name_ru=?,desc_uz=?,desc_ru=?,price=?,category_id=?,image=COALESCE(NULLIF(?, ''), image),iiko_group_id=?,active=1 WHERE id=?")
        .run(name_uz, name_ru||'', desc_uz||'', desc_ru||'', price, category_id||1, image||'', iiko_group_id||null, existing.id);
      return res.json({ ok: true, id: existing.id, updated: true });
    }
  }
  const r = db.prepare('INSERT INTO products (category_id,name_uz,name_ru,desc_uz,desc_ru,price,image,iiko_id,iiko_group_id,active) VALUES (?,?,?,?,?,?,?,?,?,1)')
    .run(category_id||1, name_uz, name_ru||'', desc_uz||'', desc_ru||'', price, image||'', iiko_id||null, iiko_group_id||null);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.put('/api/admin/products/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { name_uz, name_ru, desc_uz, desc_ru, price, category_id, image, iiko_id, iiko_group_id, active } = req.body;
  if (name_uz !== undefined) {
    db.prepare('UPDATE products SET name_uz=?,name_ru=?,desc_uz=?,desc_ru=?,price=?,category_id=?,image=?,iiko_id=COALESCE(?,iiko_id),iiko_group_id=COALESCE(?,iiko_group_id),active=? WHERE id=?')
      .run(name_uz, name_ru||'', desc_uz||'', desc_ru||'', price, category_id||1, image||'', iiko_id||null, iiko_group_id||null, active!==undefined?active:1, req.params.id);
  } else if (iiko_id !== undefined) {
    db.prepare('UPDATE products SET iiko_id=? WHERE id=?').run(iiko_id, req.params.id);
  } else {
    db.prepare('UPDATE products SET active=? WHERE id=?').run(active, req.params.id);
  }
  res.json({ ok: true });
});

app.get('/api/courier/orders', (req, res) => {
  const tid = getTid(req);
  if (!tid) return res.status(401).json({ error: 'Unauthorized' });
  const orders = db.prepare("SELECT * FROM orders WHERE courier_id=? AND status IN ('on_way','accepted') ORDER BY created_at DESC").all(tid);
  orders.forEach(o => { o.items = JSON.parse(o.items); });
  res.json(orders);
});

app.put('/api/courier/orders/:id', (req, res) => {
  const tid = getTid(req);
  if (!tid) return res.status(401).json({ error: 'Unauthorized' });
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order || order.courier_id !== tid) return res.status(403).json({ error: 'Forbidden' });
  // Kuryer faqat "oldim" va "yetkazdim" holatlarini qo'ya oladi
  if (!['on_way', 'delivered'].includes(req.body.status)) return res.status(400).json({ error: 'Invalid status' });
  db.prepare('UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(req.body.status, req.params.id);
  stampDelivered(req.params.id, req.body.status);
  notifyCustomer(db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id));
  res.json({ ok: true });
});

// JSON parse xatolari — Payme uchun JSON-RPC -32700 (HTTP 200)
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    if (req.path === '/payme') {
      return res.status(200).json({ jsonrpc: '2.0', id: null,
        error: payme.rpcError(payme.ERR.PARSE_ERROR, payme.msg('Ошибка парсинга JSON', 'JSON tahlil xatosi', 'JSON parse error')) });
    }
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  next(err);
});

app.listen(PORT, () => console.log('Server: ' + PORT));
bot.launch().catch(e => console.error('[bot] launch failed:', e.message));

// Bot menyusidagi buyruqlar (BotFather /setcommands o'rniga): /manzil bo'lmasa qo'shamiz, mavjudlari saqlanadi
async function ensureBotCommands() {
  try {
    const cur = await bot.telegram.getMyCommands();
    if (!Array.isArray(cur) || cur.some(c => c.command === 'manzil')) return;
    const next = (cur.length ? cur : [{ command: 'start', description: '🍔 Bosh sahifa va menyu' }])
      .concat([{ command: 'manzil', description: "📍 Manzil, xarita va yo'l" }]);
    await bot.telegram.setMyCommands(next);
    console.log('[bot] buyruqlar menyusi: '+next.map(c => '/'+c.command).join(' '));
  } catch (e) { console.warn('[bot] buyruqlar menyusi yangilanmadi:', e.message); }
}
setTimeout(ensureBotCommands, 3000);

// iiko menyusini avtomatik sinxronlash (ishga tushganda + har 4 soatda)
if (iiko.isConfigured()) {
  console.log('[iiko] token: '+(iiko.config.AUTH_V2 ? 'yangi tartib (/api/v2/access_token, appId)' : "eski tartib (/api/1/access_token) — IIKO_APP_ID/IIKO_CLIENT_SECRET yo'q"));
  const runSync = () => syncIikoMenu()
    .then(r => console.log('[iiko] menu sync:', JSON.stringify(r)))
    .catch(e => console.warn('[iiko] menu sync error:', e.message));
  setTimeout(runSync, 10*1000); // ishga tushgandan 10s keyin
  setInterval(runSync, 4*60*60*1000);
} else {
  console.log('[iiko] not configured (set IIKO_API_LOGIN, IIKO_ORGANIZATION_ID)');
}
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
