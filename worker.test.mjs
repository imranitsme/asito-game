import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import worker, { verifyTelegramInitData } from "./worker.mjs";

const BOT_TOKEN = "test-token-for-unit-tests";

function signedInitData(user, authDate, additional = {}) {
  const values = {
    auth_date: String(authDate),
    query_id: "AAEAAExample",
    user: JSON.stringify(user),
    ...additional
  };
  const check = Object.keys(values).sort().map((key) => `${key}=${values[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...values, hash }).toString();
}

test("accepts Telegram initData with a valid signature", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData(
    { id: 12345, first_name: "Player", username: "player" },
    now / 1000,
    {
      chat_instance: "123456789",
      chat_type: "private",
      signature: "telegram-third-party-signature",
      start_param: "open"
    }
  );
  const user = await verifyTelegramInitData(initData, BOT_TOKEN, now);
  assert.deepEqual(user, { id: "12345", firstName: "Player", username: "player" });
});

test("rejects modified Telegram initData", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData({ id: 12345, first_name: "Player" }, now / 1000)
    .replace("Player", "Impostor");
  assert.equal(await verifyTelegramInitData(initData, BOT_TOKEN, now), null);
});

test("rejects expired Telegram initData", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData({ id: 12345 }, now / 1000 - 86401);
  assert.equal(await verifyTelegramInitData(initData, BOT_TOKEN, now), null);
});

test("rejects timestamps too far in the future", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData({ id: 12345 }, now / 1000 + 301);
  assert.equal(await verifyTelegramInitData(initData, BOT_TOKEN, now), null);
});

test("rejects a signed payload without a valid Telegram user", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData({ first_name: "No id" }, now / 1000);
  assert.equal(await verifyTelegramInitData(initData, BOT_TOKEN, now), null);
});

test("exposes a public service health check", async () => {
  const response = await worker.fetch(new Request("https://asito.example/api/status"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "asito-online" });
});

test("does not accept API requests without configured Telegram authentication", async () => {
  const response = await worker.fetch(new Request("https://asito.example/api/profile"), {});
  assert.equal(response.status, 503);
});

test("ranks API leaderboard by balance without exposing Telegram usernames or IDs", async () => {
  const me = {
    firstName: "Player",
    money: 250000,
    xp: 240,
    level: 3,
    title: "Барыга"
  };
  const entry = { ...me, isMe: 1 };
  let leaderboardQuery = "";
  const db = {
    prepare(sql) {
      if (sql.includes("ORDER BY money DESC")) leaderboardQuery = sql;
      return {
        bind() { return this; },
        async run() { return {}; },
        async first() {
          if (sql.includes("AS rank")) return { rank: 1 };
          if (sql.includes("COUNT(*) AS count")) return { count: 1 };
          if (sql.includes("FROM players WHERE telegram_id = ?")) return me;
          return null;
        },
        async all() {
          return { results: [entry] };
        }
      };
    }
  };
  const authDate = Math.floor(Date.now() / 1000);
  const initData = signedInitData(
    { id: 12345, first_name: "Player", username: "private_username" },
    authDate,
    { signature: "telegram-third-party-signature" }
  );
  const response = await worker.fetch(new Request("https://asito.example/api/leaderboard", {
    headers: { authorization: `tma ${initData}` }
  }), {
    BOT_TOKEN,
    DB: db
  });

  assert.equal(response.status, 200);
  assert.match(leaderboardQuery, /ORDER BY money DESC/);
  const data = await response.json();
  assert.deepEqual(data.entries, [entry]);
  assert.equal("id" in data.entries[0], false);
  assert.equal("username" in data.entries[0], false);
  assert.equal("id" in data.me, false);
  assert.equal("username" in data.me, false);
});

test("syncs the validated game balance to the authenticated player", async () => {
  const player = {
    telegram_id: "12345",
    first_name: "Player",
    money: 72500,
    xp: 240,
    level: 3,
    title: "Барыга"
  };
  let upsertValues;
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          if (sql.includes("INSERT INTO players")) upsertValues = values;
          return this;
        },
        async run() { return {}; },
        async first() {
          if (sql.includes("AS rank")) return { rank: 1 };
          if (sql.includes("COUNT(*) AS count")) return { count: 1 };
          if (sql.includes("FROM players WHERE telegram_id = ?")) return player;
          return null;
        },
        async all() {
          return { results: [] };
        }
      };
    }
  };
  const initData = signedInitData(
    { id: 12345, first_name: "Player" },
    Math.floor(Date.now() / 1000),
    { signature: "telegram-third-party-signature" }
  );
  const response = await worker.fetch(new Request("https://asito.example/api/sync", {
    method: "POST",
    headers: {
      authorization: `tma ${initData}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ xp: 240, money: 72500 })
  }), {
    BOT_TOKEN,
    DB: db
  });

  assert.equal(response.status, 200);
  assert.equal(upsertValues[3], 72500);
  assert.equal(upsertValues[7], 72500);
  assert.equal((await response.json()).money, 72500);
});

test("rejects Telegram webhook updates without the webhook secret", async () => {
  const response = await worker.fetch(
    new Request("https://asito.example/telegram/webhook", { method: "POST", body: "{}" }),
    {}
  );
  assert.equal(response.status, 403);
});

test("sends a lively welcome with a Mini App button and Telegram section buttons for /start", async (t) => {
  const telegramRequests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });

  const response = await worker.fetch(new Request("https://asito.example/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "webhook-secret"
    },
    body: JSON.stringify({
      message: {
        chat: { id: 987, type: "private" },
        from: { id: 12345, first_name: "Player" },
        text: "/start"
      }
    })
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret"
  });

  assert.equal(response.status, 200);
  assert.deepEqual(telegramRequests.map(({ url }) => url.split("/").pop()), [
    "setChatMenuButton",
    "sendMessage"
  ]);
  assert.deepEqual(telegramRequests[0].body, {
    chat_id: 987,
    menu_button: {
      type: "web_app",
      text: "Играть",
      web_app: { url: "https://asito.example/" }
    }
  });
  const message = telegramRequests[1].body;
  assert.match(message.text, /построишь свой телефонный бизнес/);
  assert.match(message.text, /игровые деньги.*виртуальные/is);
  const buttons = message.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((button) => button.text), ["🎮 Играть", "⭐ Магазин", "👤 Профиль", "🏆 Рейтинг"]);
  assert.equal(buttons[0].web_app.url, "https://asito.example/");
  assert.deepEqual(buttons.slice(1).map((button) => button.callback_data), [
    "asito:shop",
    "asito:profile",
    "asito:leaderboard"
  ]);
  assert.ok(buttons.slice(1).every((button) => !button.web_app));
});

test("sends the welcome message if updating the Telegram chat menu button fails", async (t) => {
  const telegramMethods = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = url.split("/").pop();
    telegramMethods.push(method);
    if (method === "setChatMenuButton") {
      return new Response(JSON.stringify({ ok: false, description: "Menu update failed" }), { status: 400 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });
  t.mock.method(console, "error", () => {});

  const response = await worker.fetch(new Request("https://asito.example/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "webhook-secret"
    },
    body: JSON.stringify({
      message: {
        chat: { id: 987, type: "private" },
        from: { id: 12345, first_name: "Player" },
        text: "/start"
      }
    })
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret"
  });

  assert.equal(response.status, 200);
  assert.deepEqual(telegramMethods, ["setChatMenuButton", "sendMessage"]);
});

test("shows shop details in Telegram with a separate game button", async (t) => {
  const telegramRequests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ ok: true, result: true }));
  });

  const response = await worker.fetch(new Request("https://asito.example/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "webhook-secret"
    },
    body: JSON.stringify({
      callback_query: {
        id: "callback-1",
        from: { id: 12345, first_name: "Player" },
        message: { chat: { id: 987, type: "private" } },
        data: "asito:shop"
      }
    })
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret"
  });

  assert.equal(response.status, 200);
  assert.deepEqual(telegramRequests.map(({ url }) => url.split("/").pop()), [
    "answerCallbackQuery",
    "sendMessage"
  ]);
  const message = telegramRequests[1].body;
  assert.match(message.text, /Значок поддержки/);
  assert.match(message.text, /Фиолетовая рамка/);
  assert.equal(message.reply_markup.inline_keyboard[0][0].web_app.url, "https://asito.example/?screen=shop");
  assert.equal(message.reply_markup.inline_keyboard[1][0].callback_data, "asito:menu");
});

test("shows a Telegram profile using the player's saved data", async (t) => {
  const telegramRequests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ ok: true, result: true }));
  });
  const player = {
    telegram_id: "12345",
    username: null,
    first_name: "Player",
    money: 250000,
    xp: 240,
    level: 3,
    title: "Барыга"
  };
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async run() { return {}; },
        async first() {
          if (sql.includes("AS rank")) return { rank: 1 };
          if (sql.includes("COUNT(*) AS count")) return { count: 1 };
          return player;
        },
        async all() {
          return { results: [] };
        }
      };
    }
  };

  const response = await worker.fetch(new Request("https://asito.example/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "webhook-secret"
    },
    body: JSON.stringify({
      callback_query: {
        id: "callback-2",
        from: { id: 12345, first_name: "Player" },
        message: { chat: { id: 987, type: "private" } },
        data: "asito:profile"
      }
    })
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    DB: db
  });

  assert.equal(response.status, 200);
  const message = telegramRequests[1].body;
  assert.match(message.text, /Баланс: 250\s000 ₽/);
  assert.match(message.text, /Уровень: 3/);
  assert.match(message.text, /Опыт: 240 XP/);
  assert.match(message.text, /Место в рейтинге по балансу: 1 из 1/);
  assert.equal(message.reply_markup.inline_keyboard[0][0].web_app.url, "https://asito.example/?screen=profile");
});

test("shows the leaderboard in Telegram with the player's rank", async (t) => {
  const telegramRequests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ ok: true, result: true }));
  });
  const top = [{
    firstName: "Player",
    money: 250000,
    xp: 240,
    level: 3,
    title: "Барыга"
  }];
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async run() { return {}; },
        async first() {
          if (sql.includes("AS rank")) return { rank: 1 };
          if (sql.includes("WHERE telegram_id = ?")) return top[0];
          if (sql.includes("COUNT(*) AS count")) return { count: 1 };
          return null;
        },
        async all() {
          return { results: top };
        }
      };
    }
  };

  const response = await worker.fetch(new Request("https://asito.example/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "webhook-secret"
    },
    body: JSON.stringify({
      callback_query: {
        id: "callback-3",
        from: { id: 12345, first_name: "Player", username: "player" },
        message: { chat: { id: 987, type: "private" } },
        data: "asito:leaderboard"
      }
    })
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    DB: db
  });

  assert.equal(response.status, 200);
  const message = telegramRequests[1].body;
  assert.match(message.text, /1\. Player — 250\s000 ₽ \(ур\. 3\)/);
  assert.doesNotMatch(message.text, /@player/);
  assert.match(message.text, /Ты: место 1 из 1 · баланс 250\s000 ₽/);
  assert.equal(message.reply_markup.inline_keyboard[0][0].web_app.url, "https://asito.example/?screen=leaderboard");
});

test("registers callback-query updates when setting the Telegram webhook", async (t) => {
  let telegramRequest;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequest = { url, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ ok: true, result: true }));
  });

  const response = await worker.fetch(new Request("https://asito.example/api/setup-webhook", {
    method: "POST",
    headers: { authorization: "Bearer setup-secret" }
  }), {
    BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    SETUP_SECRET: "setup-secret"
  });

  assert.equal(response.status, 200);
  assert.deepEqual(telegramRequest.body.allowed_updates, ["message", "callback_query", "pre_checkout_query"]);
});

test("serves static game assets for non-API paths", async () => {
  const assets = {
    fetch: async () => new Response("game html", { headers: { "content-type": "text/html" } })
  };
  const response = await worker.fetch(new Request("https://asito.example/"), { ASSETS: assets });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "game html");
});
