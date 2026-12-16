# Stalwart JMAP Provider

Реализация `MailProvider` для Stalwart Mail Server 0.16 через JMAP: чтение,
изменение и отправка почты идут через JMAP (отправка — `EmailSubmission/set`).
Вход возможен только через OAuth 2.1 + PKCE; пароль почтового ящика
приложение не получает и не хранит.

## Конфигурация

### Переменные окружения

Добавьте в `.env.production` (или `.env.local` для разработки):

```env
STALWART_BASE_URL=http://stalwart:8080
STALWART_PUBLIC_URL=https://example.com
OAUTH_CLIENT_ID=mailclient
OAUTH_REDIRECT_URI=https://example.com/api/auth/oauth/callback
# Необязательно, если discovery лежит не по адресу
# <STALWART_PUBLIC_URL>/.well-known/oauth-authorization-server
# OAUTH_DISCOVERY_URL=
SESSION_SECRET=
TRUST_PROXY=true
```

### Описание переменных

- `STALWART_BASE_URL` — адрес Stalwart для server-side запросов
  (`http://stalwart:8080` внутри Docker-сети или публичный URL при установке на
  хост)
- `STALWART_PUBLIC_URL` — публичный адрес Stalwart для OAuth discovery
- `OAUTH_CLIENT_ID` — идентификатор OAuth-клиента из WebUI Stalwart
- `OAUTH_REDIRECT_URI` — адрес возврата в HomeMail после авторизации; должен
  посимвольно совпадать с redirect URI OAuth-клиента в Stalwart
- `OAUTH_DISCOVERY_URL` — необязательный явный URL discovery
- `SESSION_SECRET` — секрет шифрования локальных данных и сессий, не короче
  32 символов
- `TRUST_PROXY=true` — доверять заголовкам `X-Forwarded-*` от reverse proxy

Переменные `STALWART_SMTP_HOST` и `STALWART_SMTP_PORT` используются только для
TCP-проверки доступности SMTP в `/api/mail/status` и на отправку писем не влияют;
`STALWART_SMTP_SECURE` эта проверка не читает.

## Проверка соединения

### 1. Проверка JMAP Discovery

```bash
curl -i https://example.com/.well-known/jmap
```

На Stalwart 0.16 этот адрес отвечает редиректом `307` на `/jmap/session` — это
значит, что discovery доступен. Саму сессию забирайте по `/jmap/session` с
OAuth-токеном.

### 2. Проверка JMAP Session

Сессия JMAP отдаётся по адресу `/jmap/session`; `/.well-known/jmap` отвечает на
него редиректом, а токен через редирект не передаётся.

```bash
curl -H "Authorization: Bearer $ACCESS_TOKEN" https://example.com/jmap/session
```

### 3. Проверка скриптом

```bash
STALWART_BASE_URL=https://example.com STALWART_ACCESS_TOKEN="$ACCESS_TOKEN" \
    ./providers/stalwart-jmap/test-connection.sh
```

## Администрирование Stalwart

HomeMail не создаёт и не изменяет аккаунты, домены, почтовые ящики, OAuth-клиенты
и настройки сервера (см. ADR 0009). Всё это настраивается напрямую в WebUI
Stalwart — `https://<домен>/admin`.

- Первичная настройка Stalwart 0.16 и создание администратора в мастере WebUI:
  [DEPLOYMENT.md](../../DEPLOYMENT.md)
- Создание OAuth-клиента и заполнение переменных окружения:
  [OAuth-клиент для веб-клиента](../../DEPLOYMENT.md#oauth-клиент-для-веб-клиента)
- Настройка TLS и сертификатов: в WebUI Stalwart (раздел сертификатов и
  слушателей); шаблоны локальной разработки — в `config/stalwart/`

## Безопасность

### Хранение учётных данных

- Пароль почтового ящика приложение не получает и не хранит: вход идёт через OAuth 2.1 + PKCE
- Access- и refresh-токены хранятся **только на сервере**, зашифрованными в `DATA_DIR/homemail.db`, и никогда не передаются на клиент
- Access-токен передаётся в Stalwart в заголовке `Authorization: Bearer`
- Токен аккаунта удаляется, когда из аккаунта выходит последняя сессия

### Логирование

- Содержимое писем не логируется
- Пароли не логируются
- Логируются только ошибки соединения (без чувствительных данных)

## Архитектура

### JMAP Client

`jmap-client.ts` реализует:

- Discovery и Session management с кешированием
- Базовые JMAP методы: `Mailbox/get`, `Email/query`, `Email/get`, `Email/set`,
  `EmailSubmission/set`
- Загрузку и скачивание blob-вложений
- Автоматическую обработку ошибок и повторов запросов

### Stalwart Provider

`stalwart-provider.ts` реализует интерфейс `MailProvider`:

- Маппинг JMAP Mailbox → Folder
- Маппинг JMAP Email → MessageDetail/MessageListItem
- Управление флагами через keywords (`$seen`, `$flagged`, `$important`)
- Bulk операции и импорт/экспорт писем через JMAP
- Отправку через JMAP `EmailSubmission/set`
- Скачивание вложений через JMAP blob download
- Синхронизацию алиасов и Sieve-скриптов через JMAP
- Realtime-подписку на новые письма через polling (интервал 15 секунд)

## Отладка

### Включение детального логирования

В development режиме ошибки логируются в консоль. Для production:

```env
NODE_ENV=production
```

### Проверка работы provider

1. Войдите в систему через OAuth 2.1 + PKCE
2. Проверьте `/api/mail/folders` — должны вернуться папки из Stalwart
3. Проверьте `/api/mail/messages?folderId=...` — должны вернуться письма
4. Откройте письмо — должно загрузиться содержимое
5. Попробуйте отправить письмо — оно уйдёт через JMAP `EmailSubmission/set`

## Известные ограничения

1. **Realtime**: новые письма определяются polling каждые 15 секунд через JMAP
   changes; браузер получает обновления по SSE от HomeMail.
2. **Drafts**: черновики сохраняются через JMAP `Email/set` в папку Drafts.
3. **Attachments**: вложения скачиваются через JMAP blob download URL;
   убедитесь, что URL template корректно настроен в Stalwart.

## Troubleshooting

### Ошибка "JMAP discovery failed"

- Проверьте доступность `https://example.com/.well-known/jmap`
- Убедитесь, что TLS настроен корректно
- Проверьте, что reverse proxy пропускает `/.well-known/*` на Stalwart
- Проверьте firewall правила

### Ошибка "JMAP session failed" / 401

- Токен истёк, отозван или выдан другим сервером — выполните вход в HomeMail
  заново
- Убедитесь, что OAuth-клиент в Stalwart заведён с тем же redirect URI, что
  указан в `OAUTH_REDIRECT_URI`
- Проверьте, что аккаунт существует в Stalwart и имеет доступ к JMAP

### Ошибка отправки письма

- Проверьте, что в Stalwart есть папки Sent и Drafts и заполнены identity
  аккаунта
- Посмотрите логи Stalwart и `docker compose -f docker-compose.production.yml logs webmail`
- Убедитесь, что у OAuth-токена есть область `urn:ietf:params:oauth:scope:mail`

### Письма не отображаются

- Проверьте, что папки правильно маппятся (role inbox/sent/drafts)
- Проверьте JMAP Email/query фильтры
- Убедитесь, что письма есть в Stalwart (проверьте через другой клиент)
