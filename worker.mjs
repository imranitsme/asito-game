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
    `SELECT telegram_id, first_name, money, xp, level, title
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
    `SELECT first_name AS firstName, money, xp, level, title,
       CASE WHEN telegram_id = ? THEN 1 ELSE 0 END AS isMe
     FROM players
     ORDER BY money DESC, created_at ASC, telegram_id ASC
     LIMIT 20`
  ).bind(user.id).all();
  const me = await env.DB.prepare(
    `SELECT first_name AS firstName, money, xp, level, title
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

async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 4096) throw new Error("Request is too large");
  return request.json();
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
