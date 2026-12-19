# Администратор Stalwart и проверка подключения

HomeMail не администрирует Stalwart: аккаунты, домены, почтовые ящики,
OAuth-клиенты и настройки сервера создаются напрямую в WebUI Stalwart (ADR 0009).
Продовая установка работает на Stalwart 0.16, где конфигурация хранится в базе
сервера, а не в `config.toml`.

## Первичная настройка

Порядок первичной настройки Stalwart 0.16 (режим мастера, постоянный
администратор, WebUI, OAuth-клиент и HTTPS-прокси) описан в
[DEPLOYMENT.md](../../DEPLOYMENT.md).

Кратко:

1. Запустите production-стек и завершите мастер в WebUI Stalwart
   (`http://127.0.0.1:9080/admin`, затем `https://<домен>/admin`).
2. Создайте в WebUI OAuth-клиент с redirect URI, равным `OAUTH_REDIRECT_URI`
   (`https://<домен>/api/auth/oauth/callback`), без секрета (публичный клиент с
   PKCE).
3. Заполните `.env.production`: `STALWART_PUBLIC_URL`, `OAUTH_CLIENT_ID`,
   `OAUTH_REDIRECT_URI`, `SESSION_SECRET`, `NEXT_PUBLIC_APP_URL`, `USE_HTTPS`,
   `TRUST_PROXY` и при необходимости `ALLOWED_ORIGIN_HOSTS` /
   `ALLOWED_STALWART_ORIGINS` / `BACKUP_ENCRYPTION_KEY`.
4. Пересоздайте контейнер `webmail` и проверьте вход через браузер.

Никогда не храните пароли администратора в репозитории и в конфигурации
открытым текстом: для локальной разработки на Stalwart 0.16 используйте шаблон
`config/stalwart/config.json.example` (в нём намеренно нет секции с паролем) и
задайте администратора в WebUI.

## Проверка подключения

JMAP Discovery:

```bash
curl -i https://example.com/.well-known/jmap
```

На Stalwart 0.16 ожидается редирект `307` на `/jmap/session`.

Проверка JMAP Session и доступа к папкам с OAuth-токеном:

```bash
STALWART_BASE_URL=https://example.com STALWART_ACCESS_TOKEN="$ACCESS_TOKEN" \
    ./providers/stalwart-jmap/test-connection.sh
```

Для JMAP Session вручную:

```bash
curl -H "Authorization: Bearer $ACCESS_TOKEN" https://example.com/jmap/session
```

## Troubleshooting

### Ошибка "JMAP session failed" или 401

1. Проверьте, что OAuth-токен не истёк и не отозван: выполните вход в HomeMail
   заново.
2. Убедитесь, что OAuth-клиент в Stalwart создан с тем же redirect URI, что и
   `OAUTH_REDIRECT_URI`.
3. Проверьте логи Stalwart и webmail:
   ```bash
   docker compose -f docker-compose.production.yml logs webmail
   ```

### Пользователь не может войти в HomeMail

Вход в HomeMail идёт только через OAuth 2.1 + PKCE, пароль ящика приложение не
принимает.

1. Проверьте `.env.production`:
   ```env
   STALWART_PUBLIC_URL=https://example.com
   OAUTH_CLIENT_ID=mailclient
   OAUTH_REDIRECT_URI=https://example.com/api/auth/oauth/callback
   ```
2. Убедитесь, что OAuth-клиент с этим redirect URI заведён в WebUI Stalwart:
   см. [OAuth-клиент для веб-клиента](../../DEPLOYMENT.md#oauth-клиент-для-веб-клиента).
3. Проверьте логи webmail:
   ```bash
   docker compose -f docker-compose.production.yml logs webmail
   ```
