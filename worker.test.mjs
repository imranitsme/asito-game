import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import worker, { verifyTelegramInitData } from "./worker.mjs";

const BOT_TOKEN = "test-token-for-unit-tests";

function signedInitData(user, authDate) {
  const values = {
    auth_date: String(authDate),
    query_id: "AAEAAExample",
    user: JSON.stringify(user)
  };
  const check = Object.keys(values).sort().map((key) => `${key}=${values[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...values, hash }).toString();
}

test("accepts Telegram initData with a valid signature", async () => {
  const now = 1_800_000_000_000;
  const initData = signedInitData({ id: 12345, first_name: "Player", username: "player" }, now / 1000);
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

test("rejects Telegram webhook updates without the webhook secret", async () => {
  const response = await worker.fetch(
    new Request("https://asito.example/telegram/webhook", { method: "POST", body: "{}" }),
    {}
  );
  assert.equal(response.status, 403);
});

test("sends a virtual-game welcome and Mini App buttons for /start", async (t) => {
  let telegramRequest;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    telegramRequest = { url, body: JSON.parse(options.body) };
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
  assert.match(telegramRequest.url, /sendMessage$/);
  assert.match(telegramRequest.body.text, /игровые деньги.*виртуальные/s);
  const buttons = telegramRequest.body.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((button) => button.text), ["🎮 Играть", "⭐ Магазин", "👤 Профиль", "🏆 Рейтинг"]);
  assert.ok(buttons.every((button) => button.web_app.url.startsWith("https://asito.example/")));
});

test("serves static game assets for non-API paths", async () => {
  const assets = {
    fetch: async () => new Response("game html", { headers: { "content-type": "text/html" } })
  };
  const response = await worker.fetch(new Request("https://asito.example/"), { ASSETS: assets });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "game html");
});
