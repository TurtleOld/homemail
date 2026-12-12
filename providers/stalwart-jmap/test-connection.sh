#!/bin/bash

# Check a Stalwart Mail Server JMAP endpoint and mailbox access.
#
# Stalwart 0.16 accepts only OAuth access tokens, so check it with one:
#   STALWART_ACCESS_TOKEN=<token> ./test-connection.sh
# Password (HTTP Basic) works only on Stalwart 0.15 with a TOML configuration:
#   ./test-connection.sh <email> <password> [stalwart_url]

set -e

EMAIL=${1:-"admin@example.com"}
PASSWORD=${2:-"admin123"}
STALWART_URL=${STALWART_BASE_URL:-"https://example.com"}

if [ -z "$STALWART_ACCESS_TOKEN" ] && { [ -z "$1" ] || [ -z "$2" ]; }; then
    echo "Использование: $0 <email> <password> [stalwart_url]"
    echo "Пример: $0 admin@example.com admin123 https://example.com"
    echo "        STALWART_ACCESS_TOKEN=<токен> $0"
    exit 1
fi

if [ -n "$3" ]; then
    STALWART_URL="$3"
fi

# The session URL is requested directly instead of following the redirect from
# /.well-known/jmap: curl does not forward credentials across origins, and an
# unauthenticated hop is what the 0.16 server answers there.
SESSION_URL="${STALWART_URL}/jmap/session"

echo "🔍 Проверка подключения к Stalwart Mail Server"
echo "URL: $STALWART_URL"
if [ -n "$STALWART_ACCESS_TOKEN" ]; then
    echo "Аутентификация: OAuth access token"
else
    echo "Аутентификация: пароль (только Stalwart 0.15)"
    echo "Email: $EMAIL"
fi
echo ""

if [ -n "$STALWART_ACCESS_TOKEN" ]; then
    AUTH_HEADER="Bearer $STALWART_ACCESS_TOKEN"
else
    AUTH_HEADER="Basic $(echo -n "$EMAIL:$PASSWORD" | base64)"
fi

# Prints what to change when the server refuses the credential. Bearer and
# password clients are served by different Stalwart features, so the advice differs.
diagnose_401() {
    if [ -n "$STALWART_ACCESS_TOKEN" ]; then
        echo "💡 Возможные причины:"
        echo "   - Токен истёк, отозван или выдан другим сервером"
        echo "   - Получите новый токен входом в HomeMail или перевыпустите его"
        echo "   - OAuth-клиент заведён с другим redirect URI, чем OAUTH_REDIRECT_URI"
    else
        echo "💡 Возможные причины:"
        echo "   - Неверный email или пароль"
        echo "   - Пользователь не существует в Stalwart"
        echo "   - Пользователь не имеет доступа к JMAP"
    fi
}

# 1. JMAP Discovery
# 0.16 answers with a redirect to the session resource, so any HTTP status below
# 400 means discovery is reachable; only a transport failure is fatal here.
echo "1️⃣  Проверка JMAP Discovery..."
DISCOVERY_URL="${STALWART_URL}/.well-known/jmap"
DISCOVERY_RESPONSE=$(curl -s -o /dev/null -w "%{http_code} %{redirect_url}" "$DISCOVERY_URL" || echo "000 ")
HTTP_CODE=${DISCOVERY_RESPONSE%% *}
REDIRECT_URL=${DISCOVERY_RESPONSE#* }

if [ "$HTTP_CODE" = "000" ]; then
    echo "❌ JMAP Discovery недоступен: ${DISCOVERY_URL}"
    exit 1
fi

if [ -n "$REDIRECT_URL" ]; then
    echo "✅ JMAP Discovery отвечает (HTTP $HTTP_CODE, сессия: $REDIRECT_URL)"
else
    echo "✅ JMAP Discovery отвечает (HTTP $HTTP_CODE)"
fi

echo ""

# 2. JMAP Session
echo "2️⃣  Проверка JMAP Session..."
SESSION_RESPONSE=$(curl -s -w "\n%{http_code}" "$SESSION_URL" \
    -H "Authorization: $AUTH_HEADER" || echo -e "\n000")

HTTP_CODE=$(echo "$SESSION_RESPONSE" | tail -n1)
SESSION_BODY=$(echo "$SESSION_RESPONSE" | sed '$d')

if [ "$HTTP_CODE" != "200" ]; then
    echo "❌ Ошибка получения JMAP Session (HTTP $HTTP_CODE)"
    echo "$SESSION_BODY"
    if [ "$HTTP_CODE" = "401" ]; then
        echo ""
        diagnose_401
    fi
    exit 1
fi

echo "✅ JMAP Session получена"
echo "$SESSION_BODY" | jq '.accounts' 2>/dev/null || echo "$SESSION_BODY"

ACCOUNT_ID=$(echo "$SESSION_BODY" | jq -r '.primaryAccounts["urn:ietf:params:jmap:mail"] // .primaryAccounts.mail // empty' 2>/dev/null)
API_URL=$(echo "$SESSION_BODY" | jq -r '.apiUrl // empty' 2>/dev/null)
API_URL=${API_URL:-"${STALWART_URL}/jmap"}

if [ -z "$ACCOUNT_ID" ]; then
    echo "❌ В сессии нет почтового аккаунта: у пользователя нет доступа к JMAP Mail"
    exit 1
fi

echo ""
echo "📧 Account ID: $ACCOUNT_ID"
echo ""

# 3. Mailbox access
# JMAP reports method failures inside a 200 response, so the methodResponses
# array decides the outcome, not the HTTP status alone.
echo "3️⃣  Проверка получения папок (Mailbox/get)..."
MAILBOX_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$API_URL" \
    -H "Content-Type: application/json" \
    -H "Authorization: $AUTH_HEADER" \
    -d "{
        \"using\": [\"urn:ietf:params:jmap:core\", \"urn:ietf:params:jmap:mail\"],
        \"methodCalls\": [[\"Mailbox/get\", {\"accountId\": \"$ACCOUNT_ID\"}, \"0\"]]
    }" || echo -e "\n000")

HTTP_CODE=$(echo "$MAILBOX_RESPONSE" | tail -n1)
MAILBOX_BODY=$(echo "$MAILBOX_RESPONSE" | sed '$d')

if [ "$HTTP_CODE" = "000" ]; then
    echo "❌ Mailbox/get не выполнен: нет ответа от ${API_URL}"
    exit 1
fi

if [ "$HTTP_CODE" = "401" ]; then
    echo "❌ Mailbox/get отклонён (HTTP 401)"
    echo "$MAILBOX_BODY"
    echo ""
    diagnose_401
    exit 1
fi

if [ "$HTTP_CODE" != "200" ]; then
    echo "❌ Mailbox/get не выполнен (HTTP $HTTP_CODE)"
    echo "$MAILBOX_BODY"
    exit 1
fi

# A JMAP method error arrives as ["error", {...}] in methodResponses.
METHOD_NAME=$(echo "$MAILBOX_BODY" | jq -r '.methodResponses[0][0] // empty' 2>/dev/null)

if [ "$METHOD_NAME" = "error" ]; then
    echo "❌ Mailbox/get вернул ошибку JMAP:"
    echo "$MAILBOX_BODY" | jq '.methodResponses[0][1]' 2>/dev/null || echo "$MAILBOX_BODY"
    METHOD_ERROR=$(echo "$MAILBOX_BODY" | jq -r '.methodResponses[0][1].type // empty' 2>/dev/null)
    if [ "$METHOD_ERROR" = "forbidden" ] || [ "$METHOD_ERROR" = "accountNotFound" ]; then
        echo ""
        echo "💡 Проверьте, что аккаунт $ACCOUNT_ID имеет доступ к JMAP Mail"
    fi
    exit 1
fi

if [ "$METHOD_NAME" != "Mailbox/get" ]; then
    echo "❌ Неожиданный ответ на Mailbox/get:"
    echo "$MAILBOX_BODY"
    exit 1
fi

MAILBOX_COUNT=$(echo "$MAILBOX_BODY" | jq '.methodResponses[0][1].list | length' 2>/dev/null || echo "0")
echo "✅ Папки успешно получены"
echo "📁 Количество папок: $MAILBOX_COUNT"

echo ""
echo "✅ Все проверки пройдены успешно!"
echo ""
if [ -n "$STALWART_ACCESS_TOKEN" ]; then
    echo "🎉 OAuth-токен работает корректно!"
else
    echo "🎉 Аутентификация работает корректно!"
    echo "   Email: $EMAIL"
    echo ""
    echo "💡 Этими данными можно войти в веб-интерфейс Stalwart"
fi
