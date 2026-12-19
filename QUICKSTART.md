# Quick Start Guide

Быстрое руководство по запуску HomeMail.

## Development

```bash
# 1. Установите зависимости
npm install

# 2. Запустите dev сервер
npm run dev

# 3. Откройте http://localhost:3000
```

Вход возможен только через OAuth 2.1 + PKCE, поэтому для локальной разработки
нужен Stalwart с заведённым OAuth-клиентом и заполненные переменные окружения —
см. [DEPLOYMENT.md](./DEPLOYMENT.md#локальная-разработка).

## Production с Docker (Рекомендуется)

> ⚠️ Шаги ниже — для **новой установки**. Если у вас уже работает Stalwart 0.15,
> сначала выполните [«Переход с Stalwart 0.15 на 0.16»](./DEPLOYMENT.md#переход-с-stalwart-015-на-016):
> первый старт 0.16 поверх базы 0.15 безвозвратно удаляет данные. Обновление
> существующей установки — через `./deploy.sh production` и `docker-compose.migrate.yml`
> (см. [PRODUCTION.md](./PRODUCTION.md#обновление)).

```bash
# 1. Создайте файл с переменными окружения
cp .env.production.example .env.production

# 2. Отредактируйте .env.production
nano .env.production

# 3. Подготовьте каталог данных для UID 1001 (пользователь nextjs)
mkdir -p data && sudo chown -R 1001:1001 data

# 4. Запустите production-стек для новой установки
# (Stalwart 0.16 + веб-клиент + LibreTranslate + Nginx)
docker compose -f docker-compose.production.yml up -d

# 5. Проверьте статус
docker compose -f docker-compose.production.yml ps
docker compose -f docker-compose.production.yml logs -f
```

Первичная настройка Stalwart и OAuth-клиента описана в
[DEPLOYMENT.md](./DEPLOYMENT.md). Внутренний Nginx уже входит в стек и использует
`config/nginx/default.conf` (опубликован на `127.0.0.1:1080`); снаружи его
публикует внешний HTTPS-прокси.

Локальный перевод включён по умолчанию через `config/translate.env`: сервис
`libretranslate` получает модели ru/en в томе `libretranslate-models`
(`/home/libretranslate/.local`) и скачивает их при первом старте. Суммарные лимиты
памяти production-стека с LibreTranslate — около 5.25 GB (webmail 1 GB,
Stalwart 2 GB, LibreTranslate 2 GB, Nginx 256 MB), поэтому рекомендуется не менее
6 GB RAM. Отключить перевод или выбрать внешний google можно через
`TRANSLATE_PROVIDER` в `.env.production`.

`docker-compose.yml` (без `-f`) — это локальная dev-сборка на Stalwart 0.16 с
`.env`; для production она не подходит.

## Production с PM2

```bash
# 1. Установите PM2 глобально
npm install -g pm2

# 2. Создайте .env.production
cp .env.production.example .env.production
nano .env.production

# 3. Соберите приложение
npm ci
npm run build

# 4. Подготовьте статику standalone и запустите с PM2
cp -r .next/static .next/standalone/.next/
cp -r public .next/standalone/
pm2 start .next/standalone/server.js --name "mailclient"

# 5. Сохраните конфигурацию
pm2 save
pm2 startup
```

## Production с Systemd

```bash
# 1. Скопируйте проект
sudo cp -r /path/to/mailclient /opt/mailclient
sudo chown -R www-data:www-data /opt/mailclient

# 2. Установите зависимости
cd /opt/mailclient
sudo -u www-data npm ci --production=false

# 3. Создайте .env.production
sudo -u www-data cp .env.production.example .env.production
sudo nano .env.production

# 4. Соберите приложение и подготовьте standalone-сборку
sudo -u www-data npm run build
sudo -u www-data cp -r .next/static .next/standalone/.next/
sudo -u www-data cp -r public .next/standalone/
sudo -u www-data mkdir -p /opt/mailclient/data

# 5. Установите systemd service (ExecStart запускает .next/standalone/server.js)
sudo cp mailclient.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable mailclient
sudo systemctl start mailclient

# 6. Проверьте статус
sudo systemctl status mailclient
```

## Настройка Nginx

### Docker

В production-стеке используется `config/nginx/default.conf`; отдельная установка
Nginx не требуется. Снаружи настройте HTTPS-прокси на `127.0.0.1:1080` для `/` и
`/api/*` и на Stalwart (`https://127.0.0.1:8443`) для `/jmap`, `/.well-known/*` и
`/admin` — см. [DEPLOYMENT.md](./DEPLOYMENT.md#порты-и-маршруты).

### PM2 и systemd (установка на хост)

```bash
# 1. Скопируйте конфигурацию
sudo cp config/nginx/default.conf /etc/nginx/sites-available/mailclient

# 2. Отредактируйте (upstream webmail:3000 на 127.0.0.1:3000, server_name и TLS)
sudo nano /etc/nginx/sites-available/mailclient

# 3. Активируйте сайт
sudo ln -s /etc/nginx/sites-available/mailclient /etc/nginx/sites-enabled/

# 4. Проверьте конфигурацию
sudo nginx -t

# 5. Перезагрузите Nginx
sudo systemctl reload nginx
```

## SSL сертификат (Let's Encrypt)

```bash
# 1. Установите Certbot
sudo apt install certbot python3-certbot-nginx

# 2. Получите сертификат
sudo certbot --nginx -d your-domain.com

# Сертификат будет автоматически обновляться
```

## Переменные окружения

Минимальная конфигурация для `.env.production`:

```env
STALWART_BASE_URL=http://stalwart:8080
STALWART_PUBLIC_URL=https://example.com
OAUTH_CLIENT_ID=mailclient
OAUTH_REDIRECT_URI=https://your-domain.com/api/auth/oauth/callback
# Сгенерируйте: openssl rand -base64 32
SESSION_SECRET=
# Ключ для npm run backup / restore (не короче 32 символов)
BACKUP_ENCRYPTION_KEY=
USE_HTTPS=true
TRUST_PROXY=true
ALLOWED_ORIGIN_HOSTS=example.com
# Необязательно: дополнительные origin для URL из JMAP session
# ALLOWED_STALWART_ORIGINS=https://blobs.example.com
# Перевод: Docker Compose подключает config/translate.env с libretranslate;
# эти значения в .env.production переопределяют его
TRANSLATE_PROVIDER=libretranslate
TRANSLATE_API_URL=http://libretranslate:5000
NODE_ENV=production
PORT=3000
NEXT_PUBLIC_APP_URL=https://your-domain.com
```

`STALWART_BASE_URL` в Docker указывает на внутренний сервис compose
(`http://stalwart:8080`); при установке на хост укажите публичный URL Stalwart.
Переменные `STALWART_SMTP_HOST` и `STALWART_SMTP_PORT` нужны только для
TCP-проверки доступности SMTP в `/api/mail/status`; `STALWART_SMTP_SECURE` эта
проверка не читает. Отправка писем идёт через JMAP `EmailSubmission/set`.
`ALLOWED_STALWART_ORIGINS` перечисляет через запятую дополнительные origin для
URL из JMAP session (`apiUrl`, `downloadUrl`, `uploadUrl`, `eventSourceUrl`),
которым разрешено получать bearer-токен; origin `STALWART_BASE_URL` доверен
всегда. Настройки перевода по умолчанию лежат в `config/translate.env`. Полное
описание переменных — в
[PRODUCTION.md](./PRODUCTION.md#переменные-окружения).

Вход в приложение идёт только через OAuth 2.1 + PKCE. `OAUTH_REDIRECT_URI` должен
совпадать с redirect URI OAuth-клиента в Stalwart, иначе сервер отклонит авторизацию.
Как завести OAuth-клиент и заполнить эти переменные, описано в
[DEPLOYMENT.md](./DEPLOYMENT.md#oauth-клиент-для-веб-клиента).

## Проверка работы

```bash
# Docker: приложение за Nginx на 1080 (внутрь контейнера ведёт порт 3000)
curl http://localhost:1080/api/health

# PM2 и systemd: приложение слушает порт 3000 напрямую
curl http://localhost:3000/api/health

# Анонимный ответ содержит только готовность:
# {"status":"healthy","timestamp":"..."}
```

`status` равен `healthy`, `degraded` или `unhealthy`; подробные проверки и
алерты доступны только с действующей сессией (см.
[PRODUCTION.md](./PRODUCTION.md#health-check)).

## Troubleshooting

### Порт занят
```bash
# Проверьте, что использует порт 3000
lsof -i :3000

# Или измените PORT в .env.production
```

### Ошибки сборки
```bash
# Очистите кеш и пересоберите
rm -rf .next node_modules
npm ci
npm run build
```

### Проблемы с Docker

Образ публикуется в GHCR и локально не собирается. Не пересоздавайте стек вручную
через `down`/`pull`/`up -d`: на существующей установке это может запустить 0.16
поверх базы 0.15 и уничтожить данные. Используйте безопасную процедуру обновления:

```bash
git pull
./deploy.sh production
```

Скрипт проверяет, что `./data` принадлежит `1001:1001`
(`mkdir -p data && sudo chown -R 1001:1001 data`), обновляет `webmail` и
`libretranslate` и не останавливает Stalwart. Для dev-режима (`./deploy.sh dev`)
он проверяет `.env`, а не `.env.production`.

Если на хосте нет Node.js или установка ранее работала на Stalwart 0.15, сначала
выполните [«Переход с Stalwart 0.15 на 0.16»](./DEPLOYMENT.md#переход-с-stalwart-015-на-016)
и обновление по [PRODUCTION.md](./PRODUCTION.md#обновление).

## Дополнительная документация

- Полное руководство: [PRODUCTION.md](./PRODUCTION.md)
- Развёртывание и миграция Stalwart: [DEPLOYMENT.md](./DEPLOYMENT.md)
- Основной README: [README.md](./README.md)
