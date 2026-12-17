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

Успешный вход создаёт два объекта: запись сессии в базе `DATA_DIR/homemail.db` на сервере и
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

Список ожидающих отправки писем (`EmailSubmission` с `undoStatus: "pending"`), возможности отложенной отправки аккаунта и записи, перенесённые из старой локальной очереди и требующие решения пользователя.

#### POST /api/mail/scheduled/[id]/cancel

Отмена ожидающей отправки (`EmailSubmission/set` с `undoStatus: "canceled"`) с возвратом письма в черновики.

#### POST /api/mail/scheduled/[id]/send-now

Немедленная отправка удерживаемого письма: отмена ожидающей отправки и повторная отправка того же письма без удержания.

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
