# Production Deployment Guide

Полное руководство по развертыванию Mail Web Client в production окружении.

## Требования

- Node.js 22 LTS (22.12+) или Docker
- Nginx (рекомендуется) или другой reverse proxy
- SSL сертификат (Let's Encrypt)
- Доступ к Stalwart Mail Server 0.16

## Варианты развертывания

### 1. Docker (Рекомендуется)

Самый простой способ для production.

#### Шаги:

1. **Подготовка конфигурации:**

   ```bash
   cp .env.production.example .env.production
   # Отредактируйте .env.production с вашими настройками
   ```

2. **Первый запуск (только для новой установки):**

   > ⚠️ Если у вас уже работает Stalwart 0.15, сначала выполните
   > [«Переход с Stalwart 0.15 на 0.16»](./DEPLOYMENT.md#переход-с-stalwart-015-на-016):
   > первый старт 0.16 поверх базы 0.15 безвозвратно удаляет данные. Обновление
   > существующей установки — через `./deploy.sh production` и `docker-compose.migrate.yml`
   > (см. [Обновление](#обновление)).

3. **Подготовка каталога данных:**

   ```bash
   mkdir -p data && sudo chown -R 1001:1001 data
   ```

4. **Сборка и запуск:**

   ```bash
   docker compose -f docker-compose.production.yml up -d
   ```

5. **Проверка статуса:**

   ```bash
   docker compose -f docker-compose.production.yml ps
   docker compose -f docker-compose.production.yml logs -f
   ```

6. **Остановка:**
   ```bash
   docker compose -f docker-compose.production.yml down
   ```

#### Обновление:

```bash
git pull
./deploy.sh production
```

`deploy.sh` скачивает только образ веб-клиента, обновляет только сервис `webmail`
(`up -d --no-deps webmail`) без `down` (работающий Stalwart не останавливается),
перезапускает nginx и передаёт
`docker-compose.migrate.yml` в каждый вызов compose, если файл лежит рядом. Скрипт
также отказывается запускать Stalwart, в томе которого нет отметки `.migrated-v016`.
Для Docker-обновления Node.js на хосте не нужен.

Обновлять compose вручную можно только после того, как «Переход с Stalwart 0.15 на
0.16» в `DEPLOYMENT.md` выполнен до конца: первый старт 0.16 поверх базы 0.15
безвозвратно удаляет аккаунты, домены и настройки. Команды ниже отметку `.migrated-v016`
не проверяют, а потерянный `docker-compose.migrate.yml` вернёт compose к старому тому с
данными 0.15.

```bash
git pull

COMPOSE="docker compose -f docker-compose.production.yml"
[ -f docker-compose.migrate.yml ] && COMPOSE="$COMPOSE -f docker-compose.migrate.yml"

$COMPOSE pull webmail
$COMPOSE up -d --no-deps webmail
$COMPOSE restart nginx
```

### 2. PM2 (Node.js Process Manager)

Для production без Docker.

#### Установка PM2:

```bash
npm install -g pm2
```

#### Развертывание:

```bash
# 1. Установите зависимости
npm ci --production=false

# 2. Соберите приложение
NODE_ENV=production npm run build

# 3. Запустите с PM2
pm2 start npm --name "mailclient" -- start

# 4. Сохраните конфигурацию PM2
pm2 save

# 5. Настройте автозапуск
pm2 startup
```

#### Управление:

```bash
pm2 status              # Статус
pm2 logs mailclient      # Логи
pm2 restart mailclient   # Перезапуск
pm2 stop mailclient      # Остановка
pm2 delete mailclient    # Удаление
```

### 3. Systemd Service (Linux)

Для системного сервиса на Linux.

#### Установка:

1. **Скопируйте файлы:**

   ```bash
   sudo cp -r /path/to/mailclient /opt/mailclient
   sudo cp mailclient.service /etc/systemd/system/
   ```

2. **Настройте права:**

   ```bash
   sudo chown -R www-data:www-data /opt/mailclient
   sudo chmod +x /opt/mailclient/deploy.sh
   ```

3. **Настройте .env.production:**

   ```bash
   sudo nano /opt/mailclient/.env.production
   ```

4. **Установите зависимости и соберите:**

   ```bash
   cd /opt/mailclient
   sudo -u www-data npm ci --production=false
   sudo -u www-data npm run build
   sudo -u www-data cp -r .next/standalone/. /opt/mailclient/
   sudo -u www-data mkdir -p /opt/mailclient/data
   ```

5. **Запустите сервис:**
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable mailclient
   sudo systemctl start mailclient
   ```

#### Управление:

```bash
sudo systemctl status mailclient    # Статус
sudo systemctl restart mailclient  # Перезапуск
sudo journalctl -u mailclient -f   # Логи
```

## Настройка Nginx

### Docker-развёртывание

В production-стеке Nginx уже входит в `docker-compose.production.yml`: конфигурация
лежит в `config/nginx/default.conf` и публикуется на `127.0.0.1:1080`. Копировать
её в этом режиме не нужно.

Снаружи поставьте HTTPS-прокси на хосте и направьте его на `127.0.0.1:1080` для
`/` и `/api/*`, а `/jmap`, `/.well-known/*` и `/admin` — на Stalwart
(`https://127.0.0.1:8443`). Маршруты и требования к заголовкам описаны в
[DEPLOYMENT.md](./DEPLOYMENT.md#порты-и-маршруты): внешний прокси обязан
перезаписывать `X-Forwarded-For` и `X-Forwarded-Proto`, а не дописывать их.

### PM2 / systemd

Для установки приложения прямо на хост используйте шаблон `config/nginx/default.conf`:

1. **Установите Nginx:**

   ```bash
   sudo apt update
   sudo apt install nginx
   ```

2. **Скопируйте конфигурацию:**

   ```bash
   sudo cp config/nginx/default.conf /etc/nginx/sites-available/mailclient
   sudo nano /etc/nginx/sites-available/mailclient
   # Замените upstream webmail:3000 на 127.0.0.1:3000 и добавьте TLS/server_name
   ```

3. **Активируйте сайт:**
   ```bash
   sudo ln -s /etc/nginx/sites-available/mailclient /etc/nginx/sites-enabled/
   sudo nginx -t  # Проверка конфигурации
   sudo systemctl reload nginx
   ```

## SSL сертификат (Let's Encrypt)

1. **Установите Certbot:**

   ```bash
   sudo apt install certbot python3-certbot-nginx
   ```

2. **Получите сертификат:**

   ```bash
   sudo certbot --nginx -d your-domain.com -d www.your-domain.com
   ```

3. **Автообновление:**
   Certbot автоматически настроит cron для обновления сертификатов.

## Переменные окружения

Создайте `.env.production` на основе `.env.production.example`:

```env
# Stalwart: внутренний адрес для запросов из контейнера webmail
# (при установке на хост укажите публичный URL Stalwart)
STALWART_BASE_URL=http://stalwart:8080
STALWART_PUBLIC_URL=https://example.com
# Необязательно: нужен, если discovery лежит не по адресу
# <STALWART_PUBLIC_URL>/.well-known/oauth-authorization-server
# OAUTH_DISCOVERY_URL=

# OAuth 2.1 + PKCE (обязательно: вход только через OAuth)
OAUTH_CLIENT_ID=your-oauth-client-id
OAUTH_REDIRECT_URI=https://your-domain.com/api/auth/oauth/callback

# Приложение
NODE_ENV=production
PORT=3000
NEXT_PUBLIC_APP_URL=https://your-domain.com

# Секрет сессий и шифрования файлов данных (обязателен, не короче 32 символов)
# Сгенерируйте: openssl rand -base64 32
SESSION_SECRET=

# Ключ шифрования резервных копий (не короче 32 символов). Если не задан,
# npm run backup и npm run restore используют SESSION_SECRET.
BACKUP_ENCRYPTION_KEY=

# Публичный HTTPS: включает HSTS и upgrade-insecure-requests в CSP,
# а также Secure-флаг cookies
USE_HTTPS=true

# Reverse proxy (nginx/Traefik) выставляет X-Forwarded-*
TRUST_PROXY=true

# Дополнительные origin-хосты для проверки CSRF/Origin (через запятую)
ALLOWED_ORIGIN_HOSTS=example.com

# Необязательно: каталог локальных данных (в production по умолчанию /app/data)
# DATA_DIR=/app/data

# Необязательно: только для TCP-проверки доступности SMTP в /api/mail/status
# (проверка читает STALWART_SMTP_HOST и STALWART_SMTP_PORT; STALWART_SMTP_SECURE
# не читается). Отправка писем идёт через JMAP EmailSubmission/set.
STALWART_SMTP_HOST=stalwart
STALWART_SMTP_PORT=465
```

`TRUST_PROXY=true` нужен, когда перед приложением стоит reverse proxy: только
тогда `X-Forwarded-For` / `X-Real-Ip` используются для определения IP клиента
(rate limit, журнал безопасности), а `X-Forwarded-Host` / `X-Forwarded-Proto` —
для публичных ссылок. Если приложение доступно напрямую, переменную надо
оставить незаданной: заголовки прокси игнорируются, а все запросы попадают в
одну корзину rate limit с адресом `unknown`.

`USE_HTTPS=true` включает HSTS и `upgrade-insecure-requests` в CSP для
production-ответов и помечает cookie как Secure. Без него HSTS и
`upgrade-insecure-requests` не добавляются (например, при работе по HTTP в
локальной сети).

`ALLOWED_ORIGIN_HOSTS` перечисляет через запятую дополнительные хосты, которым
разрешено быть источником изменяющих запросов. Основной origin берётся из
`NEXT_PUBLIC_APP_URL` (или из заголовков доверенного прокси).

`NEXT_PUBLIC_APP_URL` задаёт публичный базовый адрес и имеет приоритет над
заголовками прокси: без него редиректы после входа могут указывать на
внутренний адрес контейнера.

`BACKUP_ENCRYPTION_KEY` нужен для `npm run backup` и `npm run restore`; без него
используется `SESSION_SECRET`. Оба значения должны быть не короче 32 символов.

Вход в приложение идёт только через OAuth 2.1 + PKCE: OAuth-клиент заводится в WebUI
Stalwart, а `OAUTH_CLIENT_ID` и `OAUTH_REDIRECT_URI` должны совпадать с ним. Порядок
описан в [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-клиент-для-веб-клиента).

## Мониторинг

### Health Check

Приложение предоставляет endpoint для проверки здоровья:

```bash
# С хоста: Nginx опубликован на loopback
curl http://127.0.0.1:1080/api/health

# Снаружи: через HTTPS-прокси по вашему домену
curl https://<домен>/api/health
```

Анонимный запрос (без сессии) возвращает только готовность:

```json
{
  "status": "healthy",
  "timestamp": "2024-01-01T00:00:00.000Z"
}
```

`status` принимает значения `healthy`, `degraded` или `unhealthy`; для `healthy`
и `degraded` возвращается HTTP `200`, для `unhealthy` — `503`.

С действующей сессией (`mail_session`) в ответ добавляются `checks`
(`storage`, `mailProvider`, `security`), а также `alerts` при `?alerts=true`.
Флаг `?detailed=true` добавляет подробные блоки `system`, `security`, `storage`
и `mailProvider`. Флаг `?mail=false` отключает проверку почтового провайдера,
только если не запрошены алерты: при `?mail=false&alerts=true` проверка
почтового провайдера всё равно выполняется, потому что нужна для алертов.
Подробные данные и алерты доступны только аутентифицированному вызову.

Если внутри health-проверки произошло исключение, ответ `503` содержит
`status: "unhealthy"`, `timestamp` и `error: "Health check failed"`.

### Логи

- **Docker:** `docker compose -f docker-compose.production.yml logs -f`
- **PM2:** `pm2 logs mailclient`
- **Systemd:** `sudo journalctl -u mailclient -f`
- **Nginx:** `/var/log/nginx/mailclient-*.log`

## Безопасность

### Рекомендации:

1. **Firewall:**

   ```bash
   sudo ufw allow 22/tcp    # SSH
   sudo ufw allow 80/tcp     # HTTP
   sudo ufw allow 443/tcp    # HTTPS
   sudo ufw enable
   ```

2. **Обновления:**
   Регулярно обновляйте систему и зависимости:

   ```bash
   npm audit fix
   npm update
   ```

3. **Резервное копирование:**
   Настройте автоматическое резервное копирование конфигурации и данных.
   CLI-копия (`npm run backup`) шифрует локальные данные HomeMail из `DATA_DIR`: сессии, учётные записи, настройки, контакты, группы, шаблоны, метки, правила, OAuth-токены и очередь отправки. Письма, Sieve-скрипты и состояние OAuth в Stalwart в неё не входят — их копируйте на почтовом сервере отдельно. Для шифрования бэкапов задайте `BACKUP_ENCRYPTION_KEY` (или `SESSION_SECRET`) длиной не менее 32 символов; подробнее см. раздел «Бэкапы» в [DEPLOYMENT.md](./DEPLOYMENT.md#бэкапы).

4. **Rate Limiting:**
   Убедитесь, что rate limiting включен (включен по умолчанию).

## Масштабирование

HomeMail рассчитан на один экземпляр с одним общим каталогом `DATA_DIR`.
Сессии, настройки, очередь и файловые блокировки хранятся в этом каталоге, а
rate limiting ведётся в памяти процесса, поэтому несколько независимых инстансов
за load balancer не поддерживаются (подробнее — в разделе «Ограничения хранения»
[DEPLOYMENT.md](./DEPLOYMENT.md#ограничения-хранения)).

Масштабирование — только вертикальное: увеличьте ресурсы сервера (CPU: минимум
2 ядра, RAM: минимум 2GB, рекомендуется 4GB+, диск: SSD).

## Troubleshooting

### Приложение не запускается

1. Проверьте логи: `docker compose -f docker-compose.production.yml logs` или `pm2 logs`
2. Убедитесь, что порт 3000 свободен: `lsof -i :3000`
3. Проверьте переменные окружения: `cat .env.production`

### Ошибки подключения к Stalwart

1. Проверьте доступность: `curl -i https://example.com/.well-known/jmap`
   (на Stalwart 0.16 ожидается редирект `307` на `/jmap/session`)
2. Проверьте, что в `.env.production` заданы `STALWART_BASE_URL`,
   `STALWART_PUBLIC_URL`, `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URI` и что
   OAuth-клиент в Stalwart создан с тем же redirect URI
3. Проверьте firewall правила

### Проблемы с SSL

1. Проверьте сертификаты: `sudo certbot certificates`
2. Обновите сертификат: `sudo certbot renew`
3. Проверьте конфигурацию Nginx: `sudo nginx -t`

## Обновление

### Docker:

```bash
git pull
./deploy.sh production
```

Отметку `.migrated-v016` и `docker-compose.migrate.yml` проверяет сам скрипт. Без
Node.js на хосте обновляйте вручную - только после того, как «Переход с Stalwart 0.15
на 0.16» в `DEPLOYMENT.md` выполнен до конца:

```bash
git pull

COMPOSE="docker compose -f docker-compose.production.yml"
[ -f docker-compose.migrate.yml ] && COMPOSE="$COMPOSE -f docker-compose.migrate.yml"

$COMPOSE pull webmail
$COMPOSE up -d --no-deps webmail
$COMPOSE restart nginx
```

### PM2:

```bash
git pull
npm ci --production=false
npm run build
pm2 restart mailclient
```

### Systemd:

```bash
cd /opt/mailclient
sudo -u www-data git pull
sudo -u www-data npm ci --production=false
sudo -u www-data npm run build
sudo -u www-data cp -r .next/standalone/. /opt/mailclient/
sudo -u www-data mkdir -p /opt/mailclient/data
sudo systemctl restart mailclient
```

## Отложенная отправка: состояние и ручное разрешение

Очередь отложенных писем хранится в `DATA_DIR/allScheduledMessages.json`. У каждой записи есть `status`; если поля нет (старая запись), она считается `pending`:

- `pending` — письмо ждёт отправки; после ошибки, при которой сервер заведомо не принял письмо, обработчик возвращает запись в `pending` и повторит попытку при следующем запуске;
- `sending` — запись захвачена обработчиком; в `attempt` сохранены `owner` и `startedAt`, другие процессы не отправляют её повторно. Отметка `startedAt` ставится один раз при захвате, heartbeat нет: если запись остаётся в `sending` дольше 10 минут (`SENDING_LEASE_MS`), следующий запуск переводит её в `needs_review`;
- `sent` — сервер подтвердил отправку; запись удаляется при следующем запуске;
- `needs_review` — результат отправки неизвестен (обрыв сети, пустой ответ сервера или остановка процесса после захвата). Автоматического повтора нет, чтобы не отправить письмо дважды; запись разрешается вручную по инструкции ниже.

Если запись получила `needs_review`:

1. Откройте папку «Отправленные» в почтовом ящике и проверьте, дошло ли письмо (совпадение темы, получателей и времени).
2. Остановите HomeMail, чтобы демон не читал файл во время правки.
3. Если письмо уже отправлено — удалите запись из массива аккаунта. Если не отправлено — замените `status` на `pending` и удалите поля `attempt`, `lastError`; при следующем запуске письмо уйдёт снова.
4. Запустите HomeMail.

Не редактируйте файл при работающем приложении: очередь перезаписывается целиком под файловой блокировкой.

Блокировка очереди — файл `DATA_DIR/allScheduledMessages.json.lock`. Если процесс был убит во время записи, файл блокировки остаётся и следующие запуски ждут 5 секунд и пишут ошибку `Timed out waiting for storage lock: allScheduledMessages`. Удаляйте такой файл только после того, как убедились, что процесс HomeMail действительно остановлен: автоматического снятия блокировки по возрасту нет, чтобы живой медленный процесс не потерял её.

## Поддержка

При возникновении проблем:

1. Проверьте логи
2. Проверьте health check endpoint
3. Убедитесь, что все переменные окружения установлены
4. Проверьте документацию в README.md
