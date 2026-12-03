# Асито — онлайн-версия для Telegram

Этот вариант раздаёт игру и API с одного бесплатного Cloudflare Worker. D1 хранит Telegram-профили, опыт, рейтинг, заказы и косметические покупки. Токен бота нужен только серверу и хранится в Cloudflare Secrets — не клади его в файлы проекта и не отправляй в чат.

## Что появится

- Ответ бота на `/start` с приветствием, объяснением, что игра виртуальная, кнопкой запуска игры и разделами магазина, профиля и рейтинга с краткими данными прямо в Telegram.
- Ответы на `/terms` и `/paysupport`, включая контакт создателя из `SUPPORT_USERNAME`.
- Вход по проверенным данным Telegram Mini App.
- Профиль игрока и таблица лидеров по опыту.
- Покупка косметических значков и рамок за Telegram Stars. Эти предметы не дают преимущества в игре.

Рейтинг пока использует опыт из сохранения браузера и не защищён от подмены на клиенте. Не выдавай за него ценные призы и не добавляй вывод денег, пока игровые действия не будут рассчитываться сервером.

## Настроить один раз

### 1. Подготовить Cloudflare и Wrangler

1. Создай аккаунт на [cloudflare.com](https://dash.cloudflare.com/sign-up) и подтверди почту.
2. Установи Node.js LTS с [nodejs.org](https://nodejs.org/), затем открой новое окно PowerShell.
3. Проверь команды:

   ```powershell
   node --version
   npm --version
   ```

4. В `wrangler.jsonc` в поле `vars.SUPPORT_USERNAME` позже укажи свой Telegram username без `@`. Он будет показан в ответе на `/paysupport`.
5. Открой PowerShell в папке `asito-online`. Например, в Проводнике открой эту папку, нажми на строку адреса, введи `powershell` и нажми Enter.
6. Пока не запускай `npx wrangler login`: для первой публикации мы настроим подключение через GitHub Actions.

### 2. База уже создана

Бесплатная база D1 `asito-online` уже создана, а её ID записан в `wrangler.jsonc`. Не запускай команду создания базы повторно. Таблицы создадутся автоматически при первой публикации через GitHub Actions.

### 3. Разрешить автоматическую публикацию

1. В Cloudflare создай API Token с доступом **Workers Scripts: Edit** и **D1: Edit** только к своему аккаунту.
2. Открой GitHub-репозиторий `imranitsme/asito-game` → **Settings → Secrets and variables → Actions → New repository secret**. Создай два секрета:
   - `CLOUDFLARE_API_TOKEN` — Cloudflare API Token.
   - `CLOUDFLARE_ACCOUNT_ID` — Account ID из Cloudflare.

GitHub Actions автоматически запустит проверки, применит новые миграции и опубликует проект при каждой отправке изменений в ветку `main`. Для этого в репозитории должны лежать все файлы проекта: `.github/workflows/deploy.yml`, `migrations/`, `public/`, `worker.mjs` и `wrangler.jsonc`.

### 4. Передать проект в GitHub и получить адрес

Для первого раза установи [GitHub Desktop](https://desktop.github.com/), войди в аккаунт и клонируй `imranitsme/asito-game`. Скопируй в эту локальную папку файлы из `asito-online`, не удаляя созданный GitHub Desktop файл `.git`. Проверь, что обновлён `wrangler.jsonc` с настоящим ID базы, и сохрани все файлы коммитом. Нажми **Push origin** — запускается автоматическая публикация.

Дождавшись зелёной галочки в GitHub → **Actions**, открой Cloudflare Workers → `asito-online`. Адрес будет примерно таким:

```text
https://asito-online.ТВОЁ-ИМЯ.workers.dev
```

Проверь, что по этому адресу открывается игра, а путь `/api/status` показывает `{"ok":true,...}`. Можно также нажать GitHub → **Actions → Test and deploy Asito → Run workflow** для ручного запуска.

### 5. Подключить бота один раз

Теперь, когда Worker уже опубликован, добавь его секреты из PowerShell. Если Wrangler ещё не установлен локально, запускай через `npx`:

```powershell
npx wrangler@4 login
npx wrangler@4 secret put BOT_TOKEN
npx wrangler@4 secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler@4 secret put SETUP_SECRET
```

Для `BOT_TOKEN` используй новый токен BotFather после `/revoke`, вводя его только в запрос Wrangler. Два других значения должны быть разными случайными строками, например сгенерированными `[guid]::NewGuid().ToString("N")`. Временно сохрани значение `SETUP_SECRET`, чтобы зарегистрировать webhook.

Чтобы один раз связать бота с сервером:

1. В PowerShell из папки проекта выполни, подставив адрес Worker:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-webhook.ps1 -WorkerUrl "https://ТВОЙ-АДРЕС.workers.dev"
   ```

2. Скрипт попросит `SETUP_SECRET`; введи сохранённое значение. Ввод скрыт. После успешного ответа удали временный секрет:

   ```powershell
   npx wrangler@4 secret delete SETUP_SECRET
   ```

При повторной настройке webhook обработчик также включает `callback_query` — он нужен кнопкам магазина, профиля и рейтинга в Telegram.

3. Открой `@BotFather`, отправь `/setmenubutton`, выбери своего бота и укажи адрес Worker с подписью `Играть`. Если настроен Main App, обнови URL и там.
4. Открой своего бота и отправь `/start`. Проверь кнопки, затем команды `/terms` и `/paysupport`.

## Как публиковать изменения после настройки

1. Измени файлы внутри клонированной папки `asito-game`.
2. В GitHub Desktop добавь описание изменения и нажми **Commit to main**.
3. Нажми **Push origin**. GitHub Actions проверит код и автоматически обновит Worker, игру и миграции, если они изменились.

Каждое обновление исходного кода можно отправлять через **Push origin**; токен бота вводить заново не нужно.

## Идеи для будущего магазина

- Сезонные рамки и оформления профиля.
- Темы витрины магазина и стили карточек телефонов.
- Значки за поддержку игры и коллекционные наборы оформления.
- Косметические эффекты для экрана успешной продажи.

Показывай цену в Stars до покупки, оставляй игру полноценной без оплаты и не продавай обещания реального заработка.
