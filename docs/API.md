# API Документация

## Обзор

HomeMail предоставляет RESTful API для управления почтовыми сообщениями, настройками и аккаунтами. Аутентификация зависит от группы эндпоинтов - см. раздел ниже.

## Базовый URL

```
/api
```

## Аутентификация

Вход возможен только через OAuth 2.1 + PKCE (`/api/auth/oauth/authorize`); режима
входа по паролю нет.

Успешный вход создаёт два объекта: запись сессии в `sessions.json` на сервере и
HTTP-only cookie `mail_session`, в которой лежит идентификатор этой записи в
зашифрованном виде. Cookie сама по себе доступ не даёт: сервер сверяет её с записью,
поэтому выход из системы удаляет запись, и старая копия cookie перестаёт работать.

| Группа эндпоинтов | Аутентификация |
|:---|:---|
| `/api/auth/oauth/authorize`, `/api/auth/oauth/callback` | Без сессии: это и есть вход |
| `/api/auth/logout` | Идемпотентен: завершает сессию, если она есть, и всегда отвечает `200`; запрос без сессии и с чужим `Origin` отклоняется с `403` |
| `/api/auth/me` | Сессия; `401`, если сессии нет или её OAuth-грант отозван (тогда сессия удаляется) |
| `/api/health`, `/api/csp-report` | Без аутентификации |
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

#### POST /api/auth/logout

Выход из системы.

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

### Сообщения

#### GET /api/mail/messages

Получение списка сообщений.

**Параметры запроса:**
- `folderId` (string, обязательный) - ID папки
- `cursor` (string, опциональный) - Курсор для пагинации
- `limit` (number, опциональный) - Количество сообщений (10-100)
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
  "messageId": "msg123",
  "scheduled": false
}
```

Или для отложенной отправки:
```json
{
  "success": true,
  "scheduled": true,
  "scheduledId": "scheduled123",
  "sendAt": "2024-12-21T10:00:00Z"
}
```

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

Все POST/PUT/DELETE запросы защищены от CSRF атак через проверку Origin заголовка.
