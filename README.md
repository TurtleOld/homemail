# HomeMail

Современный веб-клиент для домашнего почтового сервера уровня mini-Gmail с полноценным BFF-слоем, безопасным рендерингом HTML писем и realtime обновлениями.

## Развертывание

### Production (Docker)

Образы публикуются в GitHub Container Registry (`ghcr.io/turtleold/homemail:latest`).

> ⚠️ Команда ниже — для **новой установки**. Если у вас уже работает Stalwart 0.15,
> сначала выполните [«Переход с Stalwart 0.15 на 0.16»](./DEPLOYMENT.md#переход-с-stalwart-015-на-016):
> первый старт 0.16 поверх базы 0.15 безвозвратно удаляет данные. Обновление
> существующей установки — через `./deploy.sh production` и `docker-compose.migrate.yml`
> (см. [PRODUCTION.md](./PRODUCTION.md#обновление)).

```bash
mkdir -p data && sudo chown -R 1001:1001 data
docker compose -f docker-compose.production.yml up -d
```

Прод-стек включает Stalwart 0.16, веб-клиент, локальный переводчик
`libretranslate` и внутренний Nginx (`config/nginx/default.conf`, опубликован на
`127.0.0.1:1080`). Снаружи его публикует внешний HTTPS-прокси.

Перевод по умолчанию включён через локальный LibreTranslate: настройки
`TRANSLATE_PROVIDER=libretranslate` и `TRANSLATE_API_URL=http://libretranslate:5000`
приходят из `config/translate.env`, а `.env.production` может их переопределить
или отключить перевод (`TRANSLATE_PROVIDER=disabled`). Модели языков ru/en
хранятся в именованном томе `libretranslate-models` и скачиваются при первом
старте. Суммарные лимиты памяти compose-стека с LibreTranslate — около 5.25 GB
(webmail 1 GB, Stalwart 2 GB, LibreTranslate 2 GB, Nginx 256 MB), поэтому
рекомендуется не менее 6 GB RAM.

Перед первым запуском скопируйте `.env.production.example` в `.env.production`,
заполните переменные и пройдите первичную настройку Stalwart и OAuth-клиента:
порядок описан в [DEPLOYMENT.md](./DEPLOYMENT.md). Полное руководство по
развертыванию, обновлению и резервным копиям — в [PRODUCTION.md](./PRODUCTION.md).
Обновление существующей установки выполняйте через `./deploy.sh production`: он
проверяет владельца `./data` (`1001:1001`), обновляет `webmail` и
`libretranslate` и не останавливает Stalwart.

### PM2 и systemd

Для production без Docker:

```bash
npm ci --production=false
npm run build
cp -r .next/static .next/standalone/.next/
cp -r public .next/standalone/
pm2 start .next/standalone/server.js --name "mailclient"
```

Systemd-юнит `mailclient.service` запускает
`node /opt/mailclient/.next/standalone/server.js`; не копируйте содержимое
`.next/standalone` поверх корня репозитория — достаточно скопировать статику
внутрь standalone (`cp -r .next/static .next/standalone/.next/` и
`cp -r public .next/standalone/`). Для развертывания скриптом используйте
`./deploy.sh production`. Шаблон Nginx для установки на хост (PM2/systemd) —
`config/nginx/default.conf` (замените `upstream webmail:3000` на `127.0.0.1:3000`,
добавьте `server_name` и TLS).

### Локальная разработка

```bash
npm install
npm run dev
```

Приложение будет доступно по адресу [http://localhost:3000](http://localhost:3000).
Для входа нужен локальный Stalwart с заведённым OAuth-клиентом — см.
[DEPLOYMENT.md](./DEPLOYMENT.md#локальная-разработка).

### Сборка

```bash
npm run build
cp -r .next/static .next/standalone/.next/
cp -r public .next/standalone/
node .next/standalone/server.js
```

## Технологии

- **Next.js 16.x** (App Router) + React 19 + TypeScript
- **Stalwart Mail Server 0.16** через JMAP (вход через OAuth 2.1 + PKCE)
- **Tailwind CSS** + shadcn/ui компоненты
- **TanStack Query** для кеширования и синхронизации данных
- **react-virtuoso** для виртуализации списков (поддержка 50k+ писем)
- **TipTap** для редактирования писем
- **DOMPurify** для санитизации HTML
- **Server-Sent Events (SSE)** для realtime обновлений: одна серверная подписка на
  JMAP `eventSourceUrl` на аккаунт с общим fallback-опросом, если сервер не отдаёт
  `eventSourceUrl`
- **SQLite (WAL)** через `better-sqlite3` для локального состояния
- **LibreTranslate / Google / disabled** для перевода писем
- **Vitest** + **Playwright** для тестирования

## Тестирование

### Unit и Component тесты

```bash
npm test
```

### E2E тесты (Playwright)

```bash
npm run test:e2e
```

С UI режимом:

```bash
npm run test:e2e:ui
```

## Архитектура

### BFF слой (Backend for Frontend)

Все запросы от UI идут только на `/api/*` внутри Next.js. BFF слой отвечает за:

- **Аутентификацию**: OAuth 2.1 + PKCE, HTTPOnly cookie `mail_session` и записи
  сессий в базе `DATA_DIR/homemail.db`; сервер сверяет cookie с записью сессии
- **CSRF**: double-submit cookie `csrf_token` (не HttpOnly, доступен JS) + заголовок
  `X-CSRF-Token` и проверка Origin/Referer для изменяющих запросов; исключения
  (`/api/auth/*`, `/api/mobile/*`, `/api/csp-report`) — в
  [docs/API.md](./docs/API.md#csrf-protection)
- **Rate limiting**: in-process окна по IP/аккаунту (по умолчанию 100 запросов/мин
  на API, 10/мин на bulk-операции, 20/мин на отправку, 5/мин на ручной запуск
  авто-сортировки; настраивается через `RATE_LIMIT_*`)
- **Валидацию**: все входные данные валидируются через Zod
- **Проксирование**: скрывает OAuth-токены почтового сервера; access- и
  refresh-токены хранятся только на сервере, зашифрованными в `DATA_DIR/homemail.db`
  (SQLite в режиме WAL)
- **Перевод**: нативный `/api/translate` с локальным LibreTranslate по умолчанию;
  выбор `google` отправляет текст во внешний сервис
- **Нормализацию**: выдает единообразные DTO для фронтенда

HomeMail рассчитан на один экземпляр с одним каталогом `DATA_DIR`; горизонтальное
масштабирование на несколько независимых инстансов не поддерживается.

### Mail Provider интерфейс

Система построена на абстракции `MailProvider`:

- **Stalwart JMAP Provider** (`providers/stalwart-jmap/`): чтение, изменение и
  отправка почты через JMAP (отправка — `EmailSubmission/set`)

### Безопасность

#### HTML письма

HTML письма рендерятся через **sandboxed iframe** по следующим причинам:

1. **Изоляция**: iframe с `sandbox="allow-same-origin"` предотвращает выполнение JavaScript
2. **Санитизация**: DOMPurify удаляет опасные теги и атрибуты перед рендерингом
3. **Защита от XSS**: даже если санитизация пропустит что-то, iframe изолирует контент
4. **Remote images**: по умолчанию блокируются и загружаются только через
   защищённый серверный прокси

#### API защита

- **CSRF**: все изменяющие запросы к `/api/*` проверяются по double-submit токену
  (`csrf_token` cookie, намеренно без HttpOnly — токен читает JS для заголовка
  `X-CSRF-Token`, + сам заголовок) и Origin/Referer; куки-токен выдаётся middleware
  или `GET /api/auth/csrf`. Исключения (`/api/auth/*`, `/api/mobile/*`,
  `/api/csp-report`) и детали — в [docs/API.md](./docs/API.md#csrf-protection)
- **Rate limiting**: на API-запросах и отдельных группах операций (см. выше)
- **Cookie**: `mail_session` — HttpOnly, SameSite=Lax, Secure в production и при
  `USE_HTTPS=true`; `csrf_token` — без HttpOnly для double-submit
- **Валидация**: все входные данные валидируются через Zod

#### Content Security Policy (CSP)

Политика собирается в `lib/csp-policy.js`:

```
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'unsafe-eval' 'unsafe-inline';
  style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:;
  font-src 'self' data: blob:;
  connect-src 'self';
  frame-src 'self' blob:;
  object-src 'none';
  base-uri 'self';
  form-action 'self';
  frame-ancestors 'none'
```

При `USE_HTTPS=true` добавляется `upgrade-insecure-requests` и HSTS; параллельно
отдаётся `Content-Security-Policy-Report-Only` без `unsafe-eval` с
`report-uri /api/csp-report`.

### Производительность

- **Виртуализация**: react-virtuoso для списков писем (поддержка 50k+ элементов)
- **Infinite scroll**: cursor-based pagination
- **Кеширование**: TanStack Query с настройками staleTime
- **Оптимистичные обновления**: для флагов и bulk операций

## Подключение почтового сервера

### Stalwart Mail Server (JMAP + OAuth 2.1)

Полная реализация для Stalwart Mail Server через JMAP доступна в
`providers/stalwart-jmap/`. Отправка писем идёт через JMAP `EmailSubmission/set`.

**Быстрый старт:**

1. Установите зависимости:
```bash
npm install
```

2. Настройте переменные окружения в `.env.production` (для Docker) или `.env.local`:

```env
# Внутренний адрес Stalwart для server-side запросов (в Docker: http://stalwart:8080)
STALWART_BASE_URL=http://stalwart:8080
STALWART_PUBLIC_URL=https://example.com
OAUTH_CLIENT_ID=mailclient
OAUTH_REDIRECT_URI=https://example.com/api/auth/oauth/callback
NEXT_PUBLIC_APP_URL=https://example.com
# Сгенерируйте: openssl rand -base64 32
SESSION_SECRET=
USE_HTTPS=true
TRUST_PROXY=true
ALLOWED_ORIGIN_HOSTS=example.com
# Необязательно: дополнительные origin для URL из JMAP session (например, отдельный blob-хост)
# ALLOWED_STALWART_ORIGINS=https://blobs.example.com
# Перевод: libretranslate (по умолчанию через config/translate.env), google или disabled
TRANSLATE_PROVIDER=libretranslate
TRANSLATE_API_URL=http://libretranslate:5000
# Ключ для npm run backup / restore (не короче 32 символов); иначе берётся SESSION_SECRET
BACKUP_ENCRYPTION_KEY=
```

Полный список переменных и их назначение — в `.env.production.example` и
[PRODUCTION.md](./PRODUCTION.md#переменные-окружения).

3. Проверьте соединение:
```bash
curl -i https://example.com/.well-known/jmap
```
На Stalwart 0.16 ответ — редирект `307` на `/jmap/session`.

4. Войдите через OAuth: приложение перенаправит вас на сервер Stalwart
   (OAuth 2.1 + PKCE) и вернёт обратно после авторизации. Пароль почтового
   ящика приложение не получает и не хранит.

Вход возможен только через OAuth 2.1 + PKCE: OAuth-клиент заводится в WebUI Stalwart,
а приложению нужны `STALWART_PUBLIC_URL`, `OAUTH_CLIENT_ID` и `OAUTH_REDIRECT_URI` —
см. [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-клиент-для-веб-клиента).

Переменные `STALWART_SMTP_HOST` и `STALWART_SMTP_PORT` используются только для
TCP-проверки доступности SMTP в `/api/mail/status` и на отправку писем не влияют;
`STALWART_SMTP_SECURE` эта проверка не читает.

**Подробная документация:** см. `providers/stalwart-jmap/README.md`.

### FCM push-релей (MobileMail)

Для пробуждения Android-клиента MobileMail по событиям JMAP `PushSubscription`
доступен встроенный FCM HTTP v1 релей (data-only сообщение `{ type: "jmap_state_change" }`
без данных писем):

- `POST /api/push/fcm/register` (`Authorization: Bearer <stalwart_oauth_access_token>`,
  тело `{ fcmToken, channelId? }`) — регистрирует или обновляет канал и возвращает `{ channelId, hookUrl }`.
- `PUT /api/push/fcm/register` (`Authorization: Bearer <token>`,
  тело `{ channelId, fcmToken }`) — обновляет `fcmToken` для существующего канала владельца.
- `DELETE /api/push/fcm/register/[channelId]` (`Authorization: Bearer <token>`) — удаляет канал владельца.
- `POST /api/push/fcm/hook/[channelId]` — вызывается Stalwart `PushSubscription`; при
  ответе FCM `UNREGISTERED` / `404` удаляет канал и возвращает `410 Gone` (RFC 8030).

Учётные данные Firebase задаются через `FIREBASE_SERVICE_ACCOUNT_JSON` (однострочный JSON)
либо `FIREBASE_SERVICE_ACCOUNT_PATH` (путь к JSON-файлу сервисного аккаунта).

### Маппинг сущностей

**JMAP (Stalwart):**
- **JMAP Mailbox.id** → `Folder.id`
- **JMAP Mailbox.role** → `Folder.role` (inbox/sent/drafts/trash/spam/archive)
- **JMAP Email.id** → `MessageDetail.id`
- **JMAP Email.keywords** → `MessageFlags` (отсутствие `$seen` → `unread`, `$flagged` → `starred`)
- **JMAP keywords `$label_*`** → назначения меток на письмах; имена, цвета и порядок меток хранятся в `DATA_DIR/homemail.db`
- **JMAP Blob.id** → `Attachment.id` (скачивание через blob download)

## Структура проекта

```
mailclient/
├── app/                    # Next.js App Router
│   ├── api/                # BFF Route Handlers
│   │   ├── auth/           # OAuth 2.1 + PKCE
│   │   └── mail/           # Почтовые операции
│   ├── mail/               # Приватная зона
│   └── login/              # Страница входа
├── components/             # React компоненты
│   ├── ui/                 # shadcn/ui компоненты
│   ├── message-list.tsx    # Виртуализированный список
│   ├── message-viewer.tsx  # Просмотр письма
│   ├── compose.tsx         # Редактор писем
│   └── sidebar.tsx         # Боковая панель
├── lib/                    # Утилиты и хелперы
│   ├── types.ts            # TypeScript типы
│   ├── sanitize.ts         # Санитизация HTML
│   ├── session.ts          # Управление сессиями
│   ├── csrf.ts             # CSRF-проверка
│   ├── rate-limit.ts       # Rate limiting
│   └── get-provider.ts     # Фабрика провайдеров
├── providers/              # Mail провайдеры
│   ├── mail-provider.ts    # Интерфейс
│   └── stalwart-jmap/      # Stalwart JMAP provider
├── config/                 # Nginx и шаблоны Stalwart
├── scripts/                # Backup, restore, авто-сортировка
├── e2e/                    # E2E тесты
└── lib/__tests__/          # Unit тесты
```

## Горячие клавиши

- `Ctrl+K` / `Cmd+K` — создать новое письмо
- `j` / `k` — навигация по списку писем
- `Enter` / `o` — открыть выбранное письмо
- `/` — фокус на поиске
- `r` — ответить
- `f` — переслать
- `Delete` / `Backspace` — удалить
- `Esc` — снять выделение
- `Ctrl+/` / `Cmd+/` — показать подсказку по горячим клавишам

## Настройки

- **Тема**: светлая/тёмная/системная (сохраняется на сервере)
- **Блокировка remote images**: по умолчанию включена
- **Автосохранение черновиков**: каждые 10 секунд

## Разработка

### Форматирование

```bash
npm run format
```

### Линтинг

```bash
npm run lint
```

## Лицензия

MIT
