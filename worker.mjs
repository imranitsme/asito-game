const PRODUCTS = Object.freeze({
  supporter_badge: {
    id: "supporter_badge",
    title: "Значок поддержки",
    description: "Косметический значок для профиля. Не даёт игрового преимущества.",
    stars: 25,
    emoji: "⭐"
  },
  violet_frame: {
    id: "violet_frame",
    title: "Фиолетовая рамка",
    description: "Косметическая рамка для профиля. Не даёт игрового преимущества.",
    stars: 50,
    emoji: "💜"
  },
  golden_frame: {
    id: "golden_frame",
    title: "Золотая рамка",
    description: "Косметическая рамка для профиля. Не даёт игрового преимущества.",
    stars: 100,
    emoji: "👑"
  }
});

const encoder = new TextEncoder();
const DAY_SECONDS = 24 * 60 * 60;
const MARKET_BRANDS = Object.freeze([
  "Афон", "Масунг", "Муавей", "Дугл", "Тони", "Ванплюс",
  "Пиаоми", "Деалми", "Эльджи", "Моторала", "Бертю"
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type"
    }
  });
}

function error(message, status = 400) {
  return json({ error: message }, status);
}

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}

export async function verifyTelegramInitData(initData, botToken, now = Date.now()) {
  if (typeof initData !== "string" || initData.length === 0 || initData.length > 8192) {
    return null;
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;

  const entries = Array.from(params.entries())
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  const secretKey = await hmac(encoder.encode("WebAppData"), encoder.encode(botToken));
  const calculatedHash = toHex(await hmac(secretKey, encoder.encode(dataCheckString)));
  if (!safeEqual(calculatedHash.toLowerCase(), receivedHash.toLowerCase())) return null;

  const authDate = Number(params.get("auth_date"));
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(authDate) || authDate > nowSeconds + 300) return null;
  if (nowSeconds - authDate > DAY_SECONDS) return null;

  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) return null;

  return {
    id: String(user.id),
    username: typeof user.username === "string" ? user.username.slice(0, 64) : null,
    firstName: typeof user.first_name === "string" ? user.first_name.slice(0, 128) : "Игрок"
  };
}

function levelForXp(xp) {
  return 1 + Math.floor(xp / 120);
}

function titleForLevel(level) {
  const titles = [
    [60, "Элита"],
    [50, "Император барахолки"],
    [40, "Магнат"],
    [30, "Коллекционер"],
    [20, "Делец"],
    [15, "Мастер"],
    [10, "Скупщик"],
    [5, "Перекупщик"],
    [1, "Барыга"]
  ];
  return titles.find(([minimum]) => level >= minimum)[1];
}

async function telegramApi(env, method, body) {
  if (!env.BOT_TOKEN) throw new Error("Telegram bot token is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram API ${method} failed`);
  }
  return result.result;
}

async function authenticatedUser(request, env) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("tma ")) return null;
  return verifyTelegramInitData(header.slice(4), env.BOT_TOKEN);
}

async function upsertPlayer(env, user, xp, money = null) {
  const level = levelForXp(xp);
  await env.DB.prepare(
    `INSERT INTO players (telegram_id, username, first_name, money, xp, level, title)
     VALUES (?, ?, ?, COALESCE(?, 0), ?, ?, ?)
     ON CONFLICT (telegram_id) DO UPDATE SET
       username = excluded.username,
       first_name = excluded.first_name,
       money = COALESCE(?, players.money),
       xp = MAX(players.xp, excluded.xp),
       level = MAX(players.level, excluded.level),
       title = CASE
         WHEN excluded.xp > players.xp THEN excluded.title
         ELSE players.title
       END,
       updated_at = CURRENT_TIMESTAMP`
  ).bind(
    user.id,
    user.username,
    user.firstName,
    money,
    xp,
    level,
    titleForLevel(level),
    money
  ).run();
}

async function profile(env, user) {
  const player = await env.DB.prepare(
    `SELECT telegram_id, first_name, money, xp, level, title, avatar_data, avatar_unlocked
     FROM players WHERE telegram_id = ?`
  ).bind(user.id).first();
  if (!player) throw new Error("Player profile was not created");

  const rank = await env.DB.prepare(
    `SELECT COUNT(*) + 1 AS rank FROM players
     WHERE money > ? OR (money = ? AND (
       created_at < (SELECT created_at FROM players WHERE telegram_id = ?)
       OR (created_at = (SELECT created_at FROM players WHERE telegram_id = ?) AND telegram_id < ?)
     ))`
  ).bind(player.money, player.money, user.id, user.id, user.id).first();
  const entitlements = await env.DB.prepare(
    "SELECT product_id, quantity FROM entitlements WHERE telegram_id = ? ORDER BY product_id"
  ).bind(user.id).all();

  return {
    id: player.telegram_id,
    firstName: player.first_name,
    money: player.money,
    avatar: player.avatar_data || null,
    avatarUnlocked: Boolean(player.avatar_unlocked),
    xp: player.xp,
    level: player.level,
    title: player.title,
    rank: rank.rank,
    players: (await env.DB.prepare("SELECT COUNT(*) AS count FROM players").first()).count,
    entitlements: entitlements.results
  };
}

async function leaderboard(env, user) {
  const top = await env.DB.prepare(
    `SELECT first_name AS firstName, avatar_data AS avatar, money, xp, level, title,
       CASE WHEN telegram_id = ? THEN 1 ELSE 0 END AS isMe
     FROM players
     ORDER BY money DESC, created_at ASC, telegram_id ASC
     LIMIT 20`
  ).bind(user.id).all();
  const me = await env.DB.prepare(
    `SELECT first_name AS firstName, avatar_data AS avatar, money, xp, level, title
     FROM players WHERE telegram_id = ?`
  ).bind(user.id).first();
  if (!me) throw new Error("Player profile was not created");

  const rank = await env.DB.prepare(
    `SELECT COUNT(*) + 1 AS rank FROM players
     WHERE money > ? OR (money = ? AND (
       created_at < (SELECT created_at FROM players WHERE telegram_id = ?)
       OR (created_at = (SELECT created_at FROM players WHERE telegram_id = ?) AND telegram_id < ?)
     ))`
  ).bind(me.money, me.money, user.id, user.id, user.id).first();

  return {
    entries: top.results,
    me,
    rank: rank.rank,
    players: (await env.DB.prepare("SELECT COUNT(*) AS count FROM players").first()).count
  };
}

async function readJson(request, maxBytes = 4096) {
  const body = await request.text();
  if (encoder.encode(body).byteLength > maxBytes) throw new Error("Request is too large");
  return JSON.parse(body);
}

async function currentMarketEvent(env) {
  const now = Date.now();
  let event = await env.DB.prepare(
    "SELECT brand, multiplier, expires_at FROM market_event WHERE id = 1"
  ).first();
  if (!event || event.expires_at <= now) {
    const brand = MARKET_BRANDS[Math.floor(Math.random() * MARKET_BRANDS.length)];
    const multiplier = [0.8, 0.85, 1.2, 1.25][Math.floor(Math.random() * 4)];
    await env.DB.prepare(
      `INSERT INTO market_event (id, brand, multiplier, expires_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         brand = excluded.brand,
         multiplier = excluded.multiplier,
         expires_at = excluded.expires_at
       WHERE market_event.expires_at <= ?`
    ).bind(brand, multiplier, now + 90_000, now).run();
    event = await env.DB.prepare(
      "SELECT brand, multiplier, expires_at FROM market_event WHERE id = 1"
    ).first();
  }
  if (!event) throw new Error("Shared market event was not created");
  return {
    brand: event.brand,
    multiplier: Number(event.multiplier),
    expiresAt: Number(event.expires_at)
  };
}

async function getPlayerMarket(env, user) {
  const listings = await env.DB.prepare(
    `SELECT l.listing_id AS listingId,
       CASE WHEN l.seller_id = ? THEN l.local_item_id ELSE NULL END AS localItemId,
       l.model_id AS modelId, l.condition, l.price, l.created_at AS createdAt,
       p.first_name AS sellerName, p.avatar_data AS sellerAvatar,
       CASE WHEN l.seller_id = ? THEN 1 ELSE 0 END AS isMine
     FROM player_listings l
     JOIN players p ON p.telegram_id = l.seller_id
     WHERE l.status = 'open'
     ORDER BY l.created_at DESC
     LIMIT 60`
  ).bind(user.id, user.id).all();
  return { listings: listings.results };
}

async function publishPlayerListing(request, env, user) {
  let body;
  try {
    body = await readJson(request);
  } catch {
    return error("Не получилось прочитать объявление.");
  }
  if (!body || !Number.isSafeInteger(body.localItemId) || body.localItemId < 1
    || !Number.isSafeInteger(body.modelId) || body.modelId < 1 || body.modelId > 10000
    || !Number.isSafeInteger(body.condition) || body.condition < 0 || body.condition > 4
    || !Number.isSafeInteger(body.price) || body.price < 100 || body.price > 1000000000000) {
    return error("Проверьте телефон, состояние и цену объявления.");
  }
  const createdAt = Date.now();
  await env.DB.prepare(
    `INSERT INTO player_listings
       (listing_id, seller_id, local_item_id, model_id, condition, price, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
     ON CONFLICT (seller_id, local_item_id) DO UPDATE SET
       model_id = excluded.model_id,
       condition = excluded.condition,
       price = excluded.price,
       status = 'open',
       created_at = excluded.created_at`
  ).bind(
    crypto.randomUUID(),
    user.id,
    body.localItemId,
    body.modelId,
    body.condition,
    body.price,
    createdAt
  ).run();
  const listing = await env.DB.prepare(
    `SELECT listing_id AS listingId, local_item_id AS localItemId,
       model_id AS modelId, condition, price, created_at AS createdAt
     FROM player_listings
     WHERE seller_id = ? AND local_item_id = ? AND status = 'open'`
  ).bind(user.id, body.localItemId).first();
  if (!listing) throw new Error("Published listing could not be read");
  return json({ listing });
}

async function withdrawPlayerListing(request, env, user) {
  let body;
  try {
    body = await readJson(request);
  } catch {
    return error("Не получилось прочитать запрос.");
  }
  if (typeof body?.listingId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.listingId)) {
    return error("Не выбрано объявление.");
  }
  const result = await env.DB.prepare(
    `UPDATE player_listings SET status = 'withdrawn'
     WHERE listing_id = ? AND seller_id = ? AND status = 'open'`
  ).bind(body.listingId, user.id).run();
  if (!result.meta?.changes) return error("Объявление уже снято или вам не принадлежит.", 404);
  return json({ ok: true });
}

async function getTradeRequests(env, user) {
  const requests = await env.DB.prepare(
    `SELECT r.request_id AS requestId, r.listing_id AS listingId,
       r.offer_price AS offerPrice, r.message, r.status,
       r.created_at AS createdAt, r.updated_at AS updatedAt,
       l.model_id AS modelId, l.condition, l.price AS askingPrice,
       seller.first_name AS sellerName, buyer.first_name AS buyerName,
       CASE WHEN r.seller_id = ? THEN 1 ELSE 0 END AS isSeller
     FROM trade_requests r
     JOIN player_listings l ON l.listing_id = r.listing_id
     JOIN players seller ON seller.telegram_id = r.seller_id
     JOIN players buyer ON buyer.telegram_id = r.buyer_id
     WHERE r.seller_id = ? OR r.buyer_id = ?
     ORDER BY r.created_at DESC
     LIMIT 100`
  ).bind(user.id, user.id, user.id).all();
  return { requests: requests.results };
}

async function createTradeRequest(request, env, user) {
  let body;
  try {
    body = await readJson(request, 2048);
  } catch {
    return error("Не получилось прочитать предложение.");
  }
  if (typeof body?.listingId !== "string"
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.listingId)
    || !Number.isSafeInteger(body.offerPrice)
    || body.offerPrice < 100
    || body.offerPrice > 1000000000000
    || (body.message !== undefined && typeof body.message !== "string")) {
    return error("Проверьте объявление, цену и сообщение.");
  }
  const message = (body.message || "").trim();
  if (message.length > 240) return error("Сообщение должно быть короче 240 символов.");
  const listing = await env.DB.prepare(
    `SELECT seller_id AS sellerId FROM player_listings
     WHERE listing_id = ? AND status = 'open'`
  ).bind(body.listingId).first();
  if (!listing) return error("Это объявление уже недоступно.", 404);
  if (listing.sellerId === user.id) return error("Нельзя отправить предложение самому себе.", 409);

  const duplicate = await env.DB.prepare(
    `SELECT request_id FROM trade_requests
     WHERE listing_id = ? AND buyer_id = ? AND status = 'pending'`
  ).bind(body.listingId, user.id).first();
  if (duplicate) return error("Вы уже отправили предложение по этому объявлению.", 409);

  const now = Date.now();
  const requestId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO trade_requests
       (request_id, listing_id, seller_id, buyer_id, buyer_name, offer_price,
        message, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(
    requestId,
    body.listingId,
    listing.sellerId,
    user.id,
    user.firstName,
    body.offerPrice,
    message,
    now,
    now
  ).run();
  return json({ requestId, status: "pending" }, 201);
}

async function decideTradeRequest(request, env, user) {
  let body;
  try {
    body = await readJson(request);
  } catch {
    return error("Не получилось прочитать ответ.");
  }
  if (typeof body?.requestId !== "string"
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.requestId)
    || !["accept", "decline"].includes(body.action)) {
    return error("Выберите предложение и действие.");
  }
  const status = body.action === "accept" ? "accepted" : "declined";
  const result = await env.DB.prepare(
    `UPDATE trade_requests
     SET status = ?, updated_at = ?
     WHERE request_id = ? AND seller_id = ? AND status = 'pending'`
  ).bind(status, Date.now(), body.requestId, user.id).run();
  if (!result.meta?.changes) {
    return error("Предложение уже обработано или адресовано другому продавцу.", 409);
  }
  return json({ requestId: body.requestId, status });
}

async function createInvoice(request, env, user) {
  let body;
  try {
    body = await readJson(request);
  } catch {
    return error("Не получилось прочитать товар.");
  }
  if (!body || typeof body !== "object" || typeof body.productId !== "string") {
    return error("Не выбран товар.");
  }
  const product = Object.hasOwn(PRODUCTS, body.productId) ? PRODUCTS[body.productId] : null;
  if (!product) return error("Такого товара нет.", 404);

  const orderId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO orders (order_id, telegram_id, product_id, amount, currency, status)
     VALUES (?, ?, ?, ?, 'XTR', 'pending')`
  ).bind(orderId, user.id, product.id, product.stars).run();

  try {
    const url = await telegramApi(env, "createInvoiceLink", {
      title: product.title,
      description: product.description,
      payload: orderId,
      currency: "XTR",
      prices: [{ label: product.title, amount: product.stars }]
    });
    return json({ invoiceUrl: url });
  } catch (cause) {
    await env.DB.prepare(
      "UPDATE orders SET status = 'failed' WHERE order_id = ? AND status = 'pending'"
    ).bind(orderId).run();
    console.error("Could not create Telegram Stars invoice");
    return error("Не получилось создать счёт. Попробуй позже.", 502);
  }
}

async function handleApi(request, env, url) {
  if (request.method === "OPTIONS") return json({ ok: true });
  if (url.pathname === "/api/status" && request.method === "GET") {
    return json({ ok: true, service: "asito-online" });
  }

  if (!env.BOT_TOKEN) return error("Сервер Telegram ещё не настроен.", 503);
  const user = await authenticatedUser(request, env);
  if (!user) return error("Не удалось подтвердить вход через Telegram. Закрой мини-приложение и открой его заново кнопкой «Играть» из чата.", 401);
  await upsertPlayer(env, user, 0);

  if (url.pathname === "/api/profile" && request.method === "GET") {
    return json(await profile(env, user));
  }
  if (url.pathname === "/api/leaderboard" && request.method === "GET") {
    return json(await leaderboard(env, user));
  }
  if (url.pathname === "/api/shop" && request.method === "GET") {
    return json({ products: Object.values(PRODUCTS) });
  }
  if (url.pathname === "/api/market-event" && request.method === "GET") {
    return json(await currentMarketEvent(env));
  }
  if (url.pathname === "/api/player-market" && request.method === "GET") {
    return json(await getPlayerMarket(env, user));
  }
  if (url.pathname === "/api/player-market/listings" && request.method === "POST") {
    return publishPlayerListing(request, env, user);
  }
  if (url.pathname === "/api/player-market/listings/withdraw" && request.method === "POST") {
    return withdrawPlayerListing(request, env, user);
  }
  if (url.pathname === "/api/player-market/requests" && request.method === "GET") {
    return json(await getTradeRequests(env, user));
  }
  if (url.pathname === "/api/player-market/requests" && request.method === "POST") {
    return createTradeRequest(request, env, user);
  }
  if (url.pathname === "/api/player-market/requests/decision" && request.method === "POST") {
    return decideTradeRequest(request, env, user);
  }
  if (url.pathname === "/api/avatar" && request.method === "POST") {
    let body;
    try {
      body = await readJson(request, 24_000);
    } catch {
      return error("Не получилось прочитать изображение.");
    }
    const match = typeof body?.avatar === "string"
      ? /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.avatar)
      : null;
    if (!match || body.avatar.length > 22_000) {
      return error("Загрузите изображение в формате JPG.");
    }
    let image;
    try {
      image = atob(match[1]);
    } catch {
      return error("Изображение повреждено.");
    }
    if (image.length > 16_000
      || image.charCodeAt(0) !== 0xff
      || image.charCodeAt(1) !== 0xd8
      || image.charCodeAt(2) !== 0xff) {
      return error("Изображение слишком большое или не является JPG.");
    }
    const result = await env.DB.prepare(
      `UPDATE players
       SET avatar_data = ?,
           money = CASE WHEN avatar_unlocked = 0 THEN money - 100000 ELSE money END,
           avatar_unlocked = 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE telegram_id = ? AND (avatar_unlocked = 1 OR money >= 100000)`
    ).bind(body.avatar, user.id).run();
    if (!result.meta?.changes) return error("Для первой загрузки аватара нужно 100 000 ₽.");
    return json(await profile(env, user));
  }
  if (url.pathname === "/api/sync" && request.method === "POST") {
    let body;
    try {
      body = await readJson(request);
    } catch {
      return error("Не удалось прочитать игровые данные.");
    }
    if (!body || !Number.isSafeInteger(body.xp) || body.xp < 0 || body.xp > 10000000) {
      return error("Некорректное количество опыта.");
    }
    if (body.money !== undefined
      && (!Number.isSafeInteger(body.money) || body.money < 0 || body.money > 1000000000000)) {
      return error("Некорректный игровой баланс.");
    }
    await upsertPlayer(env, user, body.xp, body.money ?? null);
    return json(await profile(env, user));
  }
  if (url.pathname === "/api/invoice" && request.method === "POST") {
    try {
      return await createInvoice(request, env, user);
    } catch {
      return error("Не получилось создать счёт. Попробуй позже.", 502);
    }
  }
  return error("Такого онлайн-раздела нет.", 404);
}

async function sendStartMessage(update, env, origin) {
  const message = update.message;
  if (!message?.from || message.chat?.type !== "private") return;
  await sendWelcomeMessage(message.chat.id, message.from, env, origin);
}

function userFromTelegram(from) {
  return {
    id: String(from.id),
    username: typeof from.username === "string" ? from.username.slice(0, 64) : null,
    firstName: typeof from.first_name === "string" ? from.first_name.slice(0, 128) : "Игрок"
  };
}

async function sendWelcomeMessage(chatId, from, env, origin) {
  await upsertPlayer(env, userFromTelegram(from), 0);
  const firstName = typeof from.first_name === "string"
    ? from.first_name.replace(/[\r\n]+/g, " ").slice(0, 64)
    : "игрок";
  const app = new URL("/", origin).toString();
  const text = `Привет, ${firstName}! 👋\n\n✨ Добро пожаловать в «Асито» — здесь ты построишь свой телефонный бизнес! Ищи выгодные модели, чини и продавай технику, участвуй в аукционах и поднимайся в рейтинге. 📱🔧🏆\n\n🎮 Играй в своём темпе и развивай магазин шаг за шагом.\n\nℹ️ Игровые деньги, телефоны и рейтинг виртуальные: у них нет реальной стоимости, их нельзя обменять на деньги. Покупки за Telegram Stars — только косметические украшения профиля.`;
  try {
    await telegramApi(env, "setChatMenuButton", {
      chat_id: chatId,
      menu_button: {
        type: "web_app",
        text: "Играть",
        web_app: { url: app }
      }
    });
  } catch (cause) {
    console.error("Could not update Telegram chat menu button", cause?.message || "unknown error");
  }
  await telegramApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: "🎮 Играть", web_app: { url: app } }],
        [
          { text: "⭐ Магазин", callback_data: "asito:shop" },
          { text: "👤 Профиль", callback_data: "asito:profile" }
        ],
        [{ text: "🏆 Рейтинг", callback_data: "asito:leaderboard" }]
      ]
    }
  });
}

async function handleMenuCallback(query, env, origin) {
  if (!query.id) return;
  await telegramApi(env, "answerCallbackQuery", { callback_query_id: query.id });

  const chat = query.message?.chat;
  const from = query.from;
  if (chat?.type !== "private" || !from || !Number.isSafeInteger(from.id)) return;

  if (query.data === "asito:menu") {
    await sendWelcomeMessage(chat.id, from, env, origin);
    return;
  }

  const section = {
    "asito:shop": "shop",
    "asito:profile": "profile",
    "asito:leaderboard": "leaderboard"
  }[query.data];
  if (!section) return;

  const app = new URL(`/?screen=${section}`, origin).toString();
  let text;
  if (section === "shop") {
    text = `⭐ Магазин «Асито»\n\n${Object.values(PRODUCTS)
      .map((product) => `${product.emoji} ${product.title} — ${product.stars} ⭐\n${product.description}`)
      .join("\n\n")}\n\nПокупки — только для оформления профиля.`;
  } else {
    const user = userFromTelegram(from);
    await upsertPlayer(env, user, 0);

    if (section === "profile") {
      const data = await profile(env, user);
      const cosmetics = data.entitlements
        .map((item) => {
          const product = PRODUCTS[item.product_id];
          return product ? `${product.emoji} ${product.title} ×${item.quantity}` : null;
        })
        .filter(Boolean);
      text = `👤 Профиль в «Асито»\n\nИгрок: ${data.firstName || "Игрок"}\nБаланс: ${Number(data.money || 0).toLocaleString("ru-RU")} ₽\nЗвание: ${data.title}\nУровень: ${data.level}\nОпыт: ${data.xp} XP\nМесто в рейтинге по балансу: ${data.rank} из ${data.players}\n\nУкрашения: ${cosmetics.length ? cosmetics.join(", ") : "пока нет"}`;
    } else {
      const data = await leaderboard(env, user);
      const entries = data.entries.slice(0, 10).map((player, index) => {
        const name = String(player.firstName || "Игрок").replace(/[\r\n]+/g, " ").slice(0, 64);
        const money = Number(player.money || 0).toLocaleString("ru-RU");
        return `${index + 1}. ${name} — ${money} ₽ (ур. ${player.level})`;
      });
      const balance = Number(data.me.money || 0).toLocaleString("ru-RU");
      text = `🏆 Рейтинг «Асито» по балансу\n\n${entries.length ? entries.join("\n") : "Пока нет игроков в рейтинге."}\n\nТы: место ${data.rank} из ${data.players} · баланс ${balance} ₽`;
    }
  }

  const buttonText = {
    shop: "🛍 Открыть магазин в игре",
    profile: "👤 Открыть профиль в игре",
    leaderboard: "🏆 Открыть рейтинг в игре"
  }[section];
  await telegramApi(env, "sendMessage", {
    chat_id: chat.id,
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: buttonText, web_app: { url: app } }],
        [{ text: "↩️ Главное меню", callback_data: "asito:menu" }]
      ]
    }
  });
}

async function sendSupportMessage(update, env, command) {
  const message = update.message;
  if (!message?.from || message.chat?.type !== "private") return;
  const username = String(env.SUPPORT_USERNAME || "").replace(/^@/, "");
  const contact = /^[A-Za-z0-9_]{5,32}$/.test(username)
    ? `@${username}`
    : "создателю игры в Telegram";
  const text = command === "/paysupport"
    ? `По вопросам оплаты напиши ${contact}. Укажи название покупки и примерное время платежа. Не отправляй токен бота.`
    : `«Асито» — развлекательная игра. Игровые деньги и вещи не имеют реальной стоимости и не обмениваются на деньги. Цифровые покупки оплачиваются Telegram Stars и содержат только косметические украшения профиля. По вопросам покупки напиши ${contact}.`;
  await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text });
}

async function handlePreCheckout(query, env) {
  const order = await env.DB.prepare(
    `SELECT order_id FROM orders
     WHERE order_id = ? AND telegram_id = ? AND amount = ?
       AND currency = ? AND status = 'pending'`
  ).bind(
    query.invoice_payload,
    String(query.from.id),
    query.total_amount,
    query.currency
  ).first();

  await telegramApi(env, "answerPreCheckoutQuery", {
    pre_checkout_query_id: query.id,
    ok: Boolean(order),
    ...(!order ? { error_message: "Счёт устарел. Открой магазин и создай новый." } : {})
  });
}

async function handleSuccessfulPayment(message, env) {
  const payment = message.successful_payment;
  const userId = String(message.from.id);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO payments (charge_id, order_id, telegram_id, amount)
       SELECT ?, order_id, telegram_id, amount
       FROM orders
       WHERE order_id = ? AND telegram_id = ? AND amount = ?
         AND currency = ? AND status = 'pending'`
    ).bind(
      payment.telegram_payment_charge_id,
      payment.invoice_payload,
      userId,
      payment.total_amount,
      payment.currency
    ),
    env.DB.prepare(
      `UPDATE orders SET status = 'paid', paid_at = CURRENT_TIMESTAMP
       WHERE order_id = ? AND status = 'pending'
         AND EXISTS (SELECT 1 FROM payments WHERE order_id = ? AND charge_id = ?)`
    ).bind(
      payment.invoice_payload,
      payment.invoice_payload,
      payment.telegram_payment_charge_id
    ),
    env.DB.prepare(
      `INSERT INTO entitlements (telegram_id, product_id, quantity)
       SELECT telegram_id, product_id, 1 FROM orders
       WHERE order_id = ? AND status = 'paid' AND changes() = 1
       ON CONFLICT (telegram_id, product_id)
       DO UPDATE SET quantity = entitlements.quantity + 1`
    ).bind(payment.invoice_payload)
  ]);
}

async function handleWebhook(request, env, url) {
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || !secret || !safeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET)) {
    return error("Forbidden", 403);
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return error("Invalid update");
  }

  if (update.pre_checkout_query) {
    await handlePreCheckout(update.pre_checkout_query, env);
  } else if (update.message?.successful_payment) {
    await handleSuccessfulPayment(update.message, env);
  } else if (update.callback_query) {
    await handleMenuCallback(update.callback_query, env, url.origin);
  } else if (update.message?.text) {
    const command = update.message.text.split(/\s+/, 1)[0].split("@")[0];
    if (command === "/start") {
      await sendStartMessage(update, env, url.origin);
    } else if (command === "/paysupport" || command === "/terms") {
      await sendSupportMessage(update, env, command);
    }
  }
  return json({ ok: true });
}

async function setupWebhook(request, env, url) {
  const supplied = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.SETUP_SECRET || !safeEqual(supplied, env.SETUP_SECRET)) return error("Forbidden", 403);
  if (!env.BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return error("Bot secrets are not configured.", 503);

  await telegramApi(env, "setWebhook", {
    url: new URL("/telegram/webhook", url.origin).toString(),
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "pre_checkout_query"]
  });
  return json({ ok: true, message: "Webhook is configured." });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/telegram/webhook" && request.method === "POST") {
        return await handleWebhook(request, env, url);
      }
      if (url.pathname === "/api/setup-webhook" && request.method === "POST") {
        return await setupWebhook(request, env, url);
      }
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, url);
      }

      return env.ASSETS.fetch(request);
    } catch (cause) {
      console.error("Asito Worker request failed", url.pathname, cause?.message || "unknown error");
      return error("Сервис временно недоступен. Попробуй позже.", 500);
    }
  }
};
