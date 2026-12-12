# Создание администратора в Stalwart Mail Server

> Документ описывает Stalwart **0.15** и его TOML-конфигурацию. На Stalwart 0.16
> администратор заводится в мастере начальной настройки WebUI, а конфигурация хранится
> в базе сервера — см. [DEPLOYMENT.md](../../DEPLOYMENT.md).

## Проблема

Данные из `config.toml` не подходят для входа, потому что это **пример конфигурации**, который нужно применить на самом сервере Stalwart.

## Решение

### Вариант 1: Через конфигурационный файл (Рекомендуется)

#### Шаг 1: Найдите конфигурацию Stalwart на сервере

Обычно конфигурация находится в:
- `/etc/stalwart/config.toml`
- `/opt/stalwart/config.toml`
- Или путь, указанный при запуске Stalwart

#### Шаг 2: Используйте скрипт для создания админа

```bash
# На сервере Stalwart
cd /path/to/mailclient
./providers/stalwart-jmap/create-admin.sh admin@example.com your_secure_password
```

Скрипт автоматически:
- Создаст резервную копию конфигурации
- Сгенерирует bcrypt хеш пароля
- Добавит администратора в конфигурацию
- Проверит синтаксис TOML

#### Шаг 3: Перезапустите Stalwart

```bash
sudo systemctl restart stalwart
# или
./stalwart restart
```

#### Шаг 4: Проверьте подключение

```bash
./providers/stalwart-jmap/test-connection.sh admin@example.com your_secure_password
```

### Вариант 2: Ручное редактирование config.toml

1. **Откройте конфигурацию Stalwart:**
   ```bash
   sudo nano /etc/stalwart/config.toml
   ```

2. **Найдите секцию `[directory."local"]`** и добавьте администратора:

   ```toml
   [[directory."local".users]]
   name = "admin@example.com"
   secret = "bcrypt:$2b$12$..."  # Сгенерируйте через скрипт setup-admin.sh
   type = "individual"
   superuser = true
   ```

3. **Сгенерируйте bcrypt хеш:**
   ```bash
   ./providers/stalwart-jmap/setup-admin.sh your_secure_password
   ```

4. **Замените `plain:admin123` на сгенерированный bcrypt хеш**

5. **Перезапустите Stalwart**

### Вариант 3: Через веб-интерфейс Stalwart (если доступен)

1. Откройте `https://example.com` (или ваш домен)
2. Если есть начальная настройка, создайте первого администратора
3. Войдите и создайте пользователей через веб-интерфейс

## Проверка работы

### Тест 1: Проверка JMAP Discovery

```bash
curl -i https://example.com/.well-known/jmap
```

На Stalwart 0.16 ответ - редирект `307` на `/jmap/session` (значит, discovery доступен);
на 0.15 - JSON сессии с `apiUrl`, `downloadUrl` и т.д.

### Тест 2: Проверка JMAP Session

Сессия JMAP отдаётся GET-запросом; метода `Session/get` в JMAP нет. На Stalwart 0.16
запрос идёт с OAuth-токеном, на 0.15 — с паролем (HTTP Basic):

```bash
# Stalwart 0.16: сессия живёт по /jmap/session, /.well-known/jmap отвечает редиректом
curl -H "Authorization: Bearer $ACCESS_TOKEN" https://example.com/jmap/session

# Stalwart 0.15
curl -H "Authorization: Basic $(echo -n 'admin@example.com:your_password' | base64)" \
  https://example.com/jmap/session
```

Должен вернуть JSON с `accounts` и `primaryAccounts`.

### Тест 3: Использование скрипта

```bash
# Stalwart 0.16
STALWART_BASE_URL=https://example.com STALWART_ACCESS_TOKEN="$ACCESS_TOKEN" \
    ./providers/stalwart-jmap/test-connection.sh

# Stalwart 0.15
./providers/stalwart-jmap/test-connection.sh admin@example.com your_password https://example.com
```

## Создание обычных пользователей

После входа администратором в веб-интерфейс Stalwart:

1. Войдите с учетными данными администратора
2. Перейдите в раздел управления пользователями (если доступен)
3. Или создайте пользователей через конфигурацию:

```toml
[[directory."local".users]]
name = "user@example.com"
secret = "bcrypt:$2b$12$..."  # Сгенерируйте хеш
type = "individual"
superuser = false
```

## Troubleshooting

### Ошибка "Invalid credentials"

1. **Проверьте, что пользователь существует:**
   ```bash
   grep "admin@example.com" /etc/stalwart/config.toml
   ```

2. **Проверьте формат пароля:**
   - Для тестирования: `secret = "plain:admin123"`
   - Для production: `secret = "bcrypt:$2b$12$..."`

3. **Проверьте, что Stalwart перезапущен:**
   ```bash
   sudo systemctl status stalwart
   ```

### Ошибка "JMAP session failed"

1. **Проверьте доступность сервера:**
   ```bash
   curl -I https://example.com/.well-known/jmap
   ```

2. **Проверьте TLS сертификат:**
   ```bash
   openssl s_client -connect example.com:443 -servername example.com
   ```

3. **Проверьте логи Stalwart:**
   ```bash
   sudo journalctl -u stalwart -f
   # или
   tail -f /var/log/stalwart/stalwart.log
   ```

### Пользователь не может войти в HomeMail

Вход в HomeMail идёт только через OAuth 2.1 + PKCE на сервере Stalwart, пароль ящика
приложение не принимает.

1. Убедитесь, что `.env.production` содержит правильные настройки:
   ```env
      STALWART_BASE_URL=https://example.com
      STALWART_PUBLIC_URL=https://example.com
      OAUTH_CLIENT_ID=mailclient
      OAUTH_REDIRECT_URI=https://example.com/api/auth/oauth/callback
   ```
   OAuth-клиент с этим же redirect URI должен быть заведён в WebUI Stalwart: см.
   [OAuth-клиент для веб-клиента](../../DEPLOYMENT.md#oauth-клиент-для-веб-клиента).

2. Проверьте логи webmail:
   ```bash
   docker compose -f docker-compose.production.yml logs webmail
   ```

3. Проверьте JMAP через test-connection.sh (на 0.16 — с `STALWART_ACCESS_TOKEN`)

## Безопасность

⚠️ **Важно для production:**

1. **Никогда не используйте `plain:` пароли в production**
2. **Всегда используйте `bcrypt:` хеши**
3. **Храните конфигурацию Stalwart в безопасном месте**
4. **Ограничьте доступ к `/etc/stalwart/config.toml`**

## Быстрая команда

```bash
# Создать админа и проверить подключение одной командой
./providers/stalwart-jmap/create-admin.sh admin@example.com secure_password && \
sudo systemctl restart stalwart && \
sleep 2 && \
./providers/stalwart-jmap/test-connection.sh admin@example.com secure_password
```
