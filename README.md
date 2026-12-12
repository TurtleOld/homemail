# HomeMail

Современный веб-клиент для домашнего почтового сервера уровня mini-Gmail с полноценным BFF слоем, безопасным рендерингом HTML писем и realtime обновлениями.

## 🚀 Быстрый старт (Production)

```bash
# Использование готовых образов из GitHub Container Registry
docker compose -f docker-compose.production.yml up -d
```

Образы доступны на `ghcr.io/turtleold/homemail:latest`

Подробнее в [DEPLOYMENT.md](./DEPLOYMENT.md)

## Технологии

- **Next.js 16.x** (App Router) + React 19 + TypeScript
- **Tailwind CSS** + shadcn/ui компоненты
- **TanStack Query** для кеширования и синхронизации данных
- **react-virtuoso** для виртуализации списков (поддержка 50k+ писем)
- **TipTap** для редактирования писем
- **DOMPurify** для санитизации HTML
- **Server-Sent Events (SSE)** для realtime обновлений
- **Vitest** + **Playwright** для тестирования

## Быстрый старт

### Установка

```bash
npm install
```

### Разработка

```bash
npm run dev
```

Приложение будет доступно по адресу [http://localhost:3000](http://localhost:3000)

### Сборка

```bash
npm run build
npm start
```

## Production Deployment

Для production развертывания используйте один из вариантов:

1. **Docker** (рекомендуется) - см. [PRODUCTION.md](./PRODUCTION.md)
2. **PM2** - для Node.js окружения
3. **Systemd** - для Linux сервисов

Быстрый старт:
```bash
./deploy.sh production
```

Подробная документация: [PRODUCTION.md](./PRODUCTION.md)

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

- **Аутентификацию**: HTTPOnly cookies, сессии в памяти (с возможностью расширения до Redis/DB)
- **Rate limiting**: токен-бакет по IP/сессии для защиты от злоупотреблений
- **Валидацию**: все входные данные валидируются через Zod
- **Проксирование**: скрывает реальные токены доступа к почтовому серверу
- **Нормализацию**: выдает единообразные DTO для фронтенда

### Mail Provider интерфейс

Система построена на абстракции `MailProvider`, что позволяет использовать реальные реализации:

- **Stalwart JMAP Provider** (`providers/stalwart-jmap/`): реализация для JMAP + SMTP

### Безопасность

#### HTML письма

HTML письма рендерятся через **sandboxed iframe** по следующим причинам:

1. **Изоляция**: iframe с `sandbox="allow-same-origin"` предотвращает выполнение JavaScript
2. **Санитизация**: DOMPurify удаляет опасные теги и атрибуты перед рендерингом
3. **Защита от XSS**: даже если санитизация пропустит что-то, iframe изолирует контент
4. **Remote images**: по умолчанию блокируются, можно включить для конкретного письма

#### API защита

- **CSRF**: проверка Origin/Referer для state-changing запросов
- **Rate limiting**: на API-запросах (100 запросов/мин) и bulk операциях (10 запросов/мин)
- **Cookie**: HttpOnly, SameSite=Lax, Secure в production
- **Валидация**: все входные данные валидируются через Zod

#### Content Security Policy (CSP)

Рекомендуемая конфигурация для production:

```
Content-Security-Policy: 
  default-src 'self';
  script-src 'self';
  style-src 'self' 'unsafe-inline';
  img-src 'self' data:;
  object-src 'none';
  frame-ancestors 'none';
  base-uri 'self';
  form-action 'self';
```

### Производительность

- **Виртуализация**: react-virtuoso для списков писем (поддержка 50k+ элементов)
- **Infinite scroll**: cursor-based pagination
- **Кеширование**: TanStack Query с настройками staleTime
- **Оптимистичные обновления**: для флагов и bulk операций

## Подключение реального почтового сервера

### Stalwart Mail Server (JMAP + SMTP)

Полная реализация для Stalwart Mail Server через JMAP и SMTP доступна в `providers/stalwart-jmap/`.

**Быстрый старт:**

1. Установите зависимости (уже включены):
```bash
npm install
```

2. Настройте переменные окружения в `.env.local`:
```env
STALWART_BASE_URL=https://example.com
STALWART_PUBLIC_URL=https://example.com
STALWART_SMTP_HOST=example.com
STALWART_SMTP_PORT=587
STALWART_SMTP_SECURE=false
OAUTH_CLIENT_ID=mailclient
OAUTH_REDIRECT_URI=https://example.com/api/auth/oauth/callback
# Сгенерируйте: openssl rand -base64 32
SESSION_SECRET=
```

3. Проверьте соединение:
```bash
curl https://example.com/.well-known/jmap
```

4. Войдите через OAuth: приложение перенаправит вас на сервер Stalwart
   (OAuth 2.1 + PKCE) и вернёт обратно после авторизации. Пароль почтового
   ящика приложение не хранит.

Вход возможен только через OAuth 2.1 + PKCE: OAuth-клиент заводится в WebUI Stalwart,
а приложению нужны `STALWART_PUBLIC_URL`, `OAUTH_CLIENT_ID` и `OAUTH_REDIRECT_URI` -
см. [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-клиент-для-веб-клиента).

**Подробная документация:** См. `providers/stalwart-jmap/README.md`

### Маппинг сущностей

**JMAP (Stalwart):**
- **JMAP Mailbox.id** → `Folder.id`
- **JMAP Mailbox.role** → `Folder.role` (inbox/sent/drafts/trash/spam/archive)
- **JMAP Email.id** → `MessageDetail.id`
- **JMAP Email.keywords** → `MessageFlags` ($seen → unread, $flagged → starred)
- **JMAP Blob.id** → `Attachment.id` (скачивание через downloadUrl)

## Структура проекта

```
mailclient/
├── app/                    # Next.js App Router
│   ├── api/                # BFF Route Handlers
│   │   ├── auth/          # Аутентификация
│   │   └── mail/          # Почтовые операции
│   ├── mail/              # Приватная зона
│   └── login/             # Страница входа
├── components/            # React компоненты
│   ├── ui/               # shadcn/ui компоненты
│   ├── message-list.tsx  # Виртуализированный список
│   ├── message-viewer.tsx # Просмотр письма
│   ├── compose.tsx       # Редактор писем
│   └── sidebar.tsx       # Боковая панель
├── lib/                   # Утилиты и хелперы
│   ├── types.ts          # TypeScript типы
│   ├── sanitize.ts       # Санитизация HTML
│   ├── session.ts        # Управление сессиями
│   ├── rate-limit.ts     # Rate limiting
│   └── get-provider.ts   # Фабрика провайдеров
├── providers/             # Mail провайдеры
│   ├── mail-provider.ts  # Интерфейс
│   ├── mock/            # Mock реализация
├── e2e/                  # E2E тесты
└── lib/__tests__/        # Unit тесты
```

## Горячие клавиши

- `j` / `k` - навигация по списку писем
- `Enter` / `o` - открыть выбранное письмо
- `c` - создать новое письмо
- `/` - фокус на поиске
- `r` - ответить
- `a` - ответить всем
- `f` - переслать
- `#` - удалить

## Настройки

- **Тема**: светлая/темная (сохраняется в localStorage)
- **Блокировка remote images**: по умолчанию включена
- **Автосохранение черновиков**: каждые 10 секунд

## Генерация данных

Mock provider генерирует тестовые данные:

- По умолчанию: 10,000 писем
- Для 50k: установите `NEXT_PUBLIC_SEED_SIZE=50000`
- Seed детерминированный: одинаковые данные между перезапусками

## Разработка

### Форматирование

```bash
npm run format
```

### Линтинг

```bash
npm run lint
```

## Production Deployment

Для production развертывания используйте один из вариантов:

1. **Docker** (рекомендуется) - см. [PRODUCTION.md](./PRODUCTION.md)
2. **PM2** - для Node.js окружения  
3. **Systemd** - для Linux сервисов

**Быстрый старт:**
```bash
./deploy.sh production
```

**Подробная документация:** [PRODUCTION.md](./PRODUCTION.md)

### Основные шаги:

1. Установите переменные окружения (см. `.env.production.example`)
2. Настройте SSL сертификат (Let's Encrypt)
3. Настройте Nginx reverse proxy (см. `nginx.conf.example`)
4. Запустите приложение через Docker, PM2 или Systemd
5. Настройте мониторинг и логирование

## Лицензия

MIT
