# API Документация

## Обзор

HomeMail предоставляет RESTful API для управления почтовыми сообщениями, настройками и контактами. Аутентификация зависит от группы эндпоинтов - см. раздел ниже.

## Базовый URL

```
/api
```

## Аутентификация

Вход возможен только через OAuth 2.1 + PKCE (`/api/auth/oauth/authorize`); режима
входа по паролю нет.

Успешный вход создаёт два объекта: запись сессии в базе `DATA_DIR/homemail.db` (SQLite в режиме WAL) на сервере и
HTTP-only cookie `mail_session`, в которой лежит идентификатор этой записи в
зашифрованном виде. Cookie сама по себе доступ не даёт: сервер сверяет её с записью,
поэтому выход из системы удаляет запись, и старая копия cookie перестаёт работать.

| Группа эндпоинтов | Аутентификация |
|:---|:---|
| `/api/auth/oauth/authorize`, `/api/auth/oauth/callback` | Без сессии: это и есть вход |
| `/api/auth/csrf` | Без сессии: выдаёт или возвращает cookie `csrf_token` и `{ "csrfToken": "..." }` |
| `/api/auth/logout` | Идемпотентен: завершает сессию, если она есть, и отвечает `200` без сессии; запрос с чужим `Origin` отклоняется с `403` |
| `/api/auth/me` | Сессия; `401`, если сессии нет или её OAuth-грант отозван (тогда сессия удаляется) |
| `/api/health`, `/api/csp-report` | Без аутентификации (см. `/api/health` ниже) |
| `/api/mobile/*` | Bearer-токен OAuth, cookie не используется |
| Остальные `/api/*` | Сессия из cookie `mail_session` |

Cookie без записи на сервере не даёт доступа: такой запрос получает `401`.
Отсутствие OAuth-токена проверяют только те эндпоинты, которые обращаются к
почтовому серверу: `/api/auth/me` отвечает `401` и удаляет непригодную сессию, а,
например, `/api/settings` отдаёт сохранённые настройки по одной валидной сессии,
не спрашивая Stalwart. Временная недоступность почтового сервера даёт `502`, сессия
при этом сохраняется.

## Коды ответов

- `200` - Успешный запрос
- `400` - Некорректные данные запроса
- `401` - Не авторизован
- `403` - Доступ запрещен
- `404` - Ресурс не найден
- `429` - Превышен лимит запросов
- `500` - Внутренняя ошибка сервера
- `502` - Почтовый сервер временно недоступен (сессия сохраняется)

## Эндпоинты

### Аутентификация

#### GET /api/auth/oauth/authorize

Начало входа: редирект на сервер авторизации Stalwart (OAuth 2.1 + PKCE).
Параметр `redirect` (относительный путь) запоминается вместе с PKCE-состоянием, и
callback возвращает пользователя на эту страницу — вместе с query-строкой.

#### GET /api/auth/oauth/callback

Возврат от Stalwart: обмен кода на токены, создание сессии и редирект на страницу,
запрошенную при входе, либо в почту, если её не было.

#### GET /api/auth/csrf

Возвращает токен CSRF из cookie `csrf_token` или создаёт новую cookie и отдаёт её значение.

**Ответ:**
```json
{
  "csrfToken": "hex-токен"
}
```

#### POST /api/auth/logout

Выход из системы. Проверяет `Origin` самостоятельно (маршруты `/api/auth/*` не проходят общую CSRF-проверку).

**Ответ:**
```json
{
  "success": true
}
```

#### GET /api/auth/me

Получение информации о текущем пользователе.

**Ответы:**
- `200` - информация об аккаунте
- `401` - сессии нет, либо её OAuth-грант отозван: в этом случае сессия удаляется, а в
  теле ответа приходит `{"error": "...", "requiresOAuth": true}`
- `502` - почтовый сервер временно недоступен, сессия сохраняется

**Ответ:**
```json
{
  "id": "user@example.com",
  "email": "user@example.com",
  "displayName": "User Name"
}
```

### Здоровье сервиса

#### GET /api/health

Публичная проверка готовности. Анонимный запрос (без сессии `mail_session`) получает только `status` и `timestamp`:

```json
{
  "status": "healthy",
  "timestamp": "2024-12-20T12:00:00.000Z"
}
```

`status` — `healthy`, `degraded` или `unhealthy`; для `healthy`/`degraded` возвращается `200`, для `unhealthy` — `503`.

С действующей сессией возвращаются `checks` (`storage`, `mailProvider`, `security`), а по флагам запроса:
- `?detailed=true` — подробные блоки `system`, `security`, `storage`, `mailProvider`;
- `?alerts=true` — массив `alerts`;
- `?mail=false` — без проверки почтового провайдера, если не запрошены алерты; при `?mail=false&alerts=true` проверка почтового провайдера всё равно выполняется, потому что нужна для алертов.

Если внутри health-проверки произошло исключение, возвращается `503` с телом:

```json
{
  "status": "unhealthy",
  "timestamp": "2024-12-20T12:00:00.000Z",
  "error": "Health check failed"
}
```

### Сообщения

#### GET /api/mail/messages

Получение списка сообщений.

**Параметры запроса:**
- `folderId` (string, обязательный) - ID папки
- `cursor` (string, опциональный) - Курсор для пагинации
- `limit` (number, опциональный) - Количество сообщений (1-100)
- `q` (string, опциональный) - Поисковый запрос
- `filter` (string, опциональный) - Быстрый фильтр (unread, starred, attachments)
- `messageFilter` (string, опциональный) - JSON фильтр сообщений

**Ответ:**
```json
{
  "messages": [
    {
      "id": "msg123",
      "threadId": "thread123",
      "from": {
        "email": "sender@example.com",
        "name": "Sender Name"
      },
      "subject": "Тема письма",
      "snippet": "Краткое содержание...",
      "date": "2024-12-20T12:00:00Z",
      "flags": {
        "unread": true,
        "starred": false,
        "important": false,
        "hasAttachments": false
      },
      "size": 1024
    }
  ],
  "nextCursor": "cursor123"
}
```

#### GET /api/mail/messages/:id

Получение детальной информации о сообщении.

**Ответ:**
```json
{
  "id": "msg123",
  "threadId": "thread123",
  "headers": {},
  "from": {
    "email": "sender@example.com",
    "name": "Sender Name"
  },
  "to": [
    {
      "email": "recipient@example.com",
      "name": "Recipient Name"
    }
  ],
  "subject": "Тема письма",
  "date": "2024-12-20T12:00:00Z",
  "body": {
    "text": "Текст письма",
    "html": "<p>Текст письма</p>"
  },
  "attachments": [],
  "flags": {
    "unread": true,
    "starred": false,
    "important": false,
    "hasAttachments": false
  }
}
```

#### POST /api/mail/send

Отправка сообщения.

**Тело запроса:**
```json
{
  "to": ["recipient@example.com"],
  "cc": ["cc@example.com"],
  "bcc": ["bcc@example.com"],
  "subject": "Тема письма",
  "html": "<p>Содержимое письма</p>",
  "draftId": "draft123",
  "scheduledSend": {
    "enabled": true,
    "sendAt": "2024-12-21T10:00:00Z"
  },
  "holdForSeconds": 5,
  "attachments": [
    {
      "filename": "file.pdf",
      "mime": "application/pdf",
      "data": "base64encodeddata"
    }
  ]
}
```

**Ответ:**
```json
{
  "success": true,
  "messageId": "msg123"
}
```

Если после отправки не удалось перенести письмо в «Отправленные», добавляется `"sentFolderMoveFailed": true`. Отправка выполняется через JMAP `EmailSubmission/set`. При активном окне отмены (`holdForSeconds`) и поддержке `FUTURERELEASE` ответ содержит `"undoHoldApplied": true`, `"submissionId"` и `"holdForSeconds"`.

Для отложенной отправки (`FUTURERELEASE`, `HOLDUNTIL`):
```json
{
  "success": true,
  "scheduled": true,
  "messageId": "msg123",
  "submissionId": "submission123",
  "sendAt": "2024-12-21T10:00:00Z"
}
```

Если `FUTURERELEASE` недоступен или задержка превышает `maxDelayedSend`, возвращается 400 с кодом `future_release_unsupported`, `submission_capability_missing` или `delay_exceeds_maximum`.

#### GET /api/mail/scheduled

Список ожидающих отправки писем и возможности аккаунта:

```json
{
  "items": [
    {
      "id": "submission123",
      "emailId": "msg123",
      "sendAt": "2024-12-21T10:00:00Z",
      "undoStatus": "pending",
      "subject": "Тема письма",
      "to": [{ "email": "recipient@example.com", "name": "Recipient" }]
    }
  ],
  "capability": {
    "supported": true,
    "maxDelayedSend": 604800,
    "futureRelease": true
  },
  "migrated": []
}
```

`items` — `EmailSubmission` на стороне Stalwart с `undoStatus: "pending"`. `capability` описывает поддержку `FUTURERELEASE` и предел `maxDelayedSend` (в секундах; `reason` присутствует, когда задержка недоступна). `migrated` содержит сводки записей старой локальной очереди, которым нужно решение пользователя (`status`: `needs_review`, `failed` или `retained`).

#### POST /api/mail/scheduled

Решение по перенесённой записи старой локальной очереди:

```json
{
  "action": "retry",
  "id": "legacy-id"
}
```

`retry` повторно ставит письмо со статусом `failed` или `retained` в нативную отложенную отправку. Для `needs_review` запись остаётся без изменений. `discard` удаляет запись.

#### POST /api/mail/scheduled/[id]/cancel

Отмена ожидающей отправки (`EmailSubmission/set` с `undoStatus: "canceled"`) с возвратом письма в черновики. Отвечает `409` с кодом `cannot_unsend`, если отправку уже нельзя отменить.

#### POST /api/mail/scheduled/[id]/send-now

Немедленная отправка удерживаемого письма: отмена ожидающей отправки и повторная отправка того же письма без удержания. Отвечает `409` с кодом `submission_conflict`, если отправка уже не ожидает.

#### GET /api/mail/quota

Квота почтового ящика из JMAP `Quota/get`:

```json
{
  "used": 123456789,
  "hardLimit": 1073741824,
  "warnLimit": 858993459,
  "softLimit": 966367641
}
```

Поля `warnLimit` и `softLimit` необязательны и приходят только если их отдаёт сервер; если Stalwart не сообщает квоту, возвращается `null`.

#### GET /api/mail/realtime

Server-Sent Events поток обновлений почты для текущей сессии. Отдаёт события `connected`, `ping`, `mailbox.counts`, `message.new`, `message.updated` и `oauth.reauthorization_required`. Одновременно допускается до пяти соединений на аккаунт в одном процессе (`429` при превышении); соединение принудительно закрывается через 30 минут, после чего `EventSource` переподключается.

Сервер держит одну исходящую подписку на JMAP `eventSourceUrl` на аккаунт (`RFC 8620 §7.3`) и раздаёт события всем браузерным SSE-клиентам и движку авто-сортировки. Если сервер не предоставляет `eventSourceUrl`, используется один общий fallback-опрос на аккаунт.

#### GET /api/mail/vacation

Чтение нативного автоответчика (`VacationResponse`) из Stalwart:

```json
{
  "id": "singleton",
  "isEnabled": false,
  "fromDate": null,
  "toDate": null,
  "subject": null,
  "textBody": null,
  "htmlBody": null
}
```

#### POST /api/mail/vacation

Обновление автоответчика. Все поля опциональны:

```json
{
  "isEnabled": true,
  "fromDate": "2024-12-20T00:00:00Z",
  "toDate": "2024-12-31T23:59:59Z",
  "subject": "Я в отпуске",
  "textBody": "Отвечу после праздников",
  "htmlBody": "<p>Отвечу после праздников</p>",
  "confirmSwitchActiveScriptId": "script123"
}
```

Нативный `VacationResponse` может конфликтовать с активным сторонним Sieve-скриптом. В этом случае запрос возвращает `409` с `code: "active_script_conflict"` и `activeScript`; чтобы осознанно переключить активный скрипт, повторите запрос с `confirmSwitchActiveScriptId`. Изменение состояния Sieve во время записи возвращает `409` с `code: "state_mismatch"`. Если сервер не поддерживает `vacationresponse`, возвращается `501`.

#### GET /api/mail/forwarding

Состояние пересылки, которую HomeMail ведёт через собственный Sieve-скрипт `homemail-forwarding`:

```json
{
  "enabled": false,
  "email": "",
  "keepCopy": true,
  "activeScript": null,
  "conflict": false
}
```

#### POST /api/mail/forwarding

Включение или изменение пересылки:

```json
{
  "enabled": true,
  "email": "forward@example.com",
  "keepCopy": true,
  "confirmSwitchActiveScriptId": "script123"
}
```

Другие активные Sieve-скрипты не изменяются: если включение пересылки должно заменить активный скрипт, без `confirmSwitchActiveScriptId` возвращается `409` с `code: "active_script_conflict"` и `activeScript`. При `state_mismatch` возвращается `409` с текущим состоянием в `state`. Если Sieve недоступен, возвращается `501`.

#### GET /api/mail/labels

Список меток аккаунта:

```json
[
  {
    "id": "label_123",
    "name": "Работа",
    "color": "#3b82f6",
    "keyword": "$label_work",
    "createdAt": "2024-12-20T12:00:00Z",
    "updatedAt": "2024-12-20T12:00:00Z"
  }
]
```

Назначение метки на письме хранится на сервере Stalwart как нативный JMAP keyword с префиксом `$label_*` (`Email.keywords`), а имя, цвет и порядок меток — локально в `DATA_DIR/homemail.db`. Пока идёт удаление, метка скрыта (`deleting: true`).

#### POST /api/mail/labels

Создание метки:

```json
{
  "name": "Работа",
  "color": "#3b82f6"
}
```

`color` необязателен; без него берётся акцентный цвет аккаунта. Возвращается созданная метка вместе с `keyword`.

#### PUT /api/mail/labels/[id]

Изменение метки: `name` и/или `color` в теле запроса. `404`, если метки нет.

#### DELETE /api/mail/labels/[id]

Удаление метки: с писем снимается `$label_*` keyword, затем удаляется локальная запись метки.

#### POST /api/mail/messages/[id]/labels

Назначение меток письму. В теле передаётся одно из:

```json
{ "labelIds": ["label_123"] }
```

или

```json
{
  "addLabelIds": ["label_123"],
  "removeLabelIds": ["label_456"]
}
```

`labelIds` заменяет полный набор меток письма; `addLabelIds`/`removeLabelIds` комбинировать с `labelIds` нельзя. Изменения уходят в JMAP keywords `$label_*` через `Email/set`.

### Настройки

#### GET /api/settings

Получение настроек пользователя.

**Ответ:**
```json
{
  "signature": "Подпись письма",
  "signatures": [
    {
      "id": "sig1",
      "name": "Рабочая подпись",
      "content": "Содержимое подписи",
      "isDefault": true,
      "context": "work"
    }
  ],
  "theme": "light",
  "undoSendSeconds": 5,
  "autoReply": {
    "enabled": false,
    "subject": "",
    "message": "",
    "schedule": {
      "enabled": false,
      "startDate": "",
      "endDate": "",
      "startTime": "",
      "endTime": ""
    }
  },
  "ui": {
    "density": "comfortable",
    "messagesPerPage": 50,
    "sortBy": "date",
    "sortOrder": "desc",
    "groupBy": "none"
  },
  "locale": {
    "language": "ru",
    "dateFormat": "DD.MM.YYYY",
    "timeFormat": "24h",
    "timezone": "Europe/Moscow"
  }
}
```

#### POST /api/settings

Сохранение настроек пользователя.

**Тело запроса:** (все поля опциональны)
```json
{
  "signature": "Новая подпись",
  "signatures": [
    {
      "id": "sig1",
      "name": "Рабочая подпись",
      "content": "Содержимое",
      "isDefault": true,
      "context": "work"
    }
  ],
  "theme": "dark",
  "ui": {
    "density": "compact",
    "messagesPerPage": 25
  }
}
```

### Перевод

#### GET /api/translate

Статус перевода и доступные языки:

```json
{
  "enabled": true,
  "provider": "libretranslate",
  "external": false,
  "languages": ["ru", "en"]
}
```

`provider` — `libretranslate`, `google` или `disabled`; `external: true` только у `google`, который отправляет текст во внешний сервис. Для `libretranslate` список языков берётся из локального LibreTranslate, а если он недоступен, возвращается пустой массив с `Cache-Control: no-store`.

#### POST /api/translate

Перевод текста сообщения:

```json
{
  "text": "Hello",
  "targetLang": "ru",
  "sourceLang": "en",
  "provider": "libretranslate"
}
```

`text` — до 5000 символов, `targetLang` и `sourceLang` — двухбуквенные коды языков (`sourceLang` необязателен). `provider` должен совпадать с текущей конфигурацией, иначе возвращается `409`. При успехе:

```json
{
  "translatedText": "Привет"
}
```

Запросы ограничены rate limit `translate` (по умолчанию 30 в минуту). Если перевод выключен, возвращается `503`; при неверном теле — `400`; при превышении лимита — `429`. Настройки провайдера: `TRANSLATE_PROVIDER`, `TRANSLATE_API_URL`, `LIBRETRANSLATE_URL`, `LIBRETRANSLATE_API_KEY`; в Docker-стеке значения по умолчанию задаёт `config/translate.env`.

## Обработка ошибок

Все ошибки возвращаются в следующем формате:

```json
{
  "error": "Описание ошибки",
  "details": "Дополнительная информация (опционально)"
}
```

## Rate Limiting

API защищен от злоупотреблений через rate limiting. При превышении лимита возвращается код `429` с информацией о времени сброса:

```json
{
  "error": "Too many requests",
  "resetAt": 1234567890
}
```

## CSRF Protection

Изменяющие запросы (`POST`, `PUT`, `PATCH`, `DELETE`) к `/api/*` защищены double-submit-проверкой:

1. Браузер получает не-HttpOnly cookie `csrf_token` (её выставляет middleware на страницах или `GET /api/auth/csrf`).
2. Клиент отправляет заголовок `X-CSRF-Token` с тем же значением.
3. Middleware сравнивает cookie и заголовок, а также проверяет `Sec-Fetch-Site` и `Origin`/`Referer` против публичного origin приложения (`NEXT_PUBLIC_APP_URL` или доверенный прокси) и списка `ALLOWED_ORIGIN_HOSTS`.

При несовпадении возвращается `403` с `{"error":"CSRF validation failed"}`. Исключения: маршруты `/api/auth/*` (у `/api/auth/logout` своя проверка `Origin`), `/api/mobile/*` (Bearer-токен OAuth) и `/api/csp-report` (отчёты браузера без cookie).
