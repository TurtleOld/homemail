# 🚀 Начните здесь

## Быстрый запуск в Production

### Вариант 1: Docker (Самый простой) ⭐

> ⚠️ Это запуск **новой установки**. Если у вас уже работает Stalwart 0.15,
> сначала выполните [«Переход с Stalwart 0.15 на 0.16»](./DEPLOYMENT.md#переход-с-stalwart-015-на-016):
> первый старт 0.16 поверх базы 0.15 безвозвратно удаляет данные. Обновление
> существующей установки — через `./deploy.sh production` и `docker-compose.migrate.yml`
> (см. [PRODUCTION.md](./PRODUCTION.md#обновление)).

```bash
# 1. Создайте файл конфигурации
cp .env.production.example .env.production

# 2. Отредактируйте настройки
nano .env.production

# 3. Подготовьте каталог данных для UID 1001 (пользователь nextjs контейнера)
mkdir -p data && sudo chown -R 1001:1001 data

# 4. Запустите (только для новой установки)
docker compose -f docker-compose.production.yml up -d

# Готово! Приложение отвечает на внутреннем Nginx: http://localhost:1080
# Снаружи его публикует HTTPS-прокси по вашему домену.
# Первичная настройка Stalwart и OAuth-клиента — в DEPLOYMENT.md.
```

Стек поднимает Stalwart 0.16, веб-клиент, локальный `libretranslate` и Nginx.
Перевод по умолчанию идёт через `config/translate.env`
(`TRANSLATE_PROVIDER=libretranslate`, `TRANSLATE_API_URL=http://libretranslate:5000`),
модели ru/en лежат в томе `libretranslate-models` и скачиваются при первом
старте. Суммарные лимиты памяти стека — около 5.25 GB с LibreTranslate,
рекомендуется не менее 6 GB RAM.

### Вариант 2: Автоматический скрипт

```bash
./deploy.sh production
```

Скрипт автоматически:
- Проверит конфигурацию (для production — `.env.production`, для dev — `.env`)
- Предложит запуск через Docker или PM2
- Проверит владельца `./data` (`1001:1001`) и покажет команду исправления прав
- Для Docker скачает/обновит `webmail` и `libretranslate`, не останавливая
  Stalwart, либо соберёт образ для dev; для PM2 установит зависимости и соберёт
  приложение

### Вариант 3: PM2 (Node.js)

```bash
npm ci
npm run build
cp -r .next/static .next/standalone/.next/
cp -r public .next/standalone/
pm2 start .next/standalone/server.js --name "mailclient"
```

## Что нужно настроить

1. **Переменные окружения** (`.env.production`):
   - `STALWART_BASE_URL` — адрес Stalwart для server-side запросов
   - `STALWART_PUBLIC_URL` — публичный адрес Stalwart для OAuth discovery
   - `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URI` — параметры OAuth-клиента
   - `SESSION_SECRET`, `BACKUP_ENCRYPTION_KEY` — секреты шифрования
     (не короче 32 символов; `BACKUP_ENCRYPTION_KEY` необязателен, если задан
     `SESSION_SECRET`)
   - `USE_HTTPS`, `TRUST_PROXY`, `ALLOWED_ORIGIN_HOSTS` — настройки HTTPS, прокси
     и допустимых origin-хостов
   - `ALLOWED_STALWART_ORIGINS` — необязательный список origin через запятую для
     URL из JMAP session (например, отдельного blob-хоста)
   - `TRANSLATE_PROVIDER`, `TRANSLATE_API_URL`, `LIBRETRANSLATE_URL`,
     `LIBRETRANSLATE_API_KEY` — перевод; Docker Compose подключает
     `config/translate.env` с локальным LibreTranslate по умолчанию
   - Остальные переменные — в `.env.production.example` и
     [PRODUCTION.md](./PRODUCTION.md#переменные-окружения)

2. **Вход через OAuth 2.1 + PKCE**:
   - В WebUI Stalwart заведите OAuth-клиент и заполните `.env.production` по
     [DEPLOYMENT.md](./DEPLOYMENT.md#oauth-клиент-для-веб-клиента)
   - `STALWART_SMTP_HOST` и `STALWART_SMTP_PORT` нужны только для TCP-проверки
     доступности SMTP в `/api/mail/status` (`STALWART_SMTP_SECURE` эта проверка не
     читает), отправка писем идёт через JMAP

3. **Nginx**:
   - В Docker используется `config/nginx/default.conf` (уже в составе стека)
   - При установке на хост (PM2/systemd) используйте `config/nginx/default.conf`
     как шаблон (замените `upstream webmail:3000` на `127.0.0.1:3000`, добавьте
     `server_name` и TLS)
   - Настройте SSL через Let's Encrypt

4. **Firewall**:
   ```bash
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw allow 22/tcp
   sudo ufw enable
   ```

## Документация

- **QUICKSTART.md** — Быстрое руководство
- **PRODUCTION.md** — Полное руководство по production
- **DEPLOYMENT.md** — Развёртывание, миграция Stalwart и OAuth-клиент
- **README.md** — Основная документация

## Проверка работы

```bash
# Health check на хосте (через Nginx)
curl http://localhost:1080/api/health

# Анонимный ответ: {"status":"healthy","timestamp":"..."}
```

`status` принимает значения `healthy`, `degraded` или `unhealthy`; подробные
проверки и алерты доступны только с действующей сессией.

## Проблемы?

1. Проверьте логи: `docker compose -f docker-compose.production.yml logs` или `pm2 logs`
2. Проверьте переменные окружения, включая настройки OAuth-клиента
3. Убедитесь, что порты 1080 и 8443 свободны
4. См. раздел Troubleshooting в [PRODUCTION.md](./PRODUCTION.md)
