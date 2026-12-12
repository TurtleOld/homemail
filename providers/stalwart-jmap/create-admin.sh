#!/bin/bash

# Create an administrator in Stalwart Mail Server 0.15 (TOML configuration).
# On Stalwart 0.16 the administrator is created in the WebUI setup wizard - see DEPLOYMENT.md.
# Usage: ./create-admin.sh <email> <password>

set -e

EMAIL=${1:-"admin@example.com"}
PASSWORD=${2:-"admin123"}

if [ -z "$1" ] || [ -z "$2" ]; then
    echo "Использование: $0 <email> <password>"
    echo "Пример: $0 admin@example.com admin123"
    exit 1
fi

STALWART_CONFIG=${STALWART_CONFIG:-"/etc/stalwart/config.toml"}
STALWART_CONFIG_BACKUP="${STALWART_CONFIG}.backup.$(date +%Y%m%d_%H%M%S)"

echo "🔧 Создание администратора в Stalwart Mail Server"
echo "Email: $EMAIL"
echo "Config: $STALWART_CONFIG"
echo ""

# Fail early when there is no configuration to edit
if [ ! -f "$STALWART_CONFIG" ]; then
    echo "❌ Файл конфигурации не найден: $STALWART_CONFIG"
    echo "💡 Создайте конфигурацию на основе примера:"
    echo "   cp providers/stalwart-jmap/config.toml $STALWART_CONFIG"
    exit 1
fi

# Keep the original around so a broken edit can be rolled back
echo "📋 Создание резервной копии конфигурации..."
cp "$STALWART_CONFIG" "$STALWART_CONFIG_BACKUP"
echo "✅ Резервная копия: $STALWART_CONFIG_BACKUP"

# Stalwart stores bcrypt hashes, never plain passwords in production
echo "🔐 Генерация bcrypt хеша пароля..."

if command -v python3 &> /dev/null; then
    BCRYPT_HASH=$(python3 -c "
import bcrypt
import sys

password = sys.argv[1].encode('utf-8')
hashed = bcrypt.hashpw(password, bcrypt.gensalt())
print('bcrypt:' + hashed.decode())
" "$PASSWORD")
else
    echo "⚠️  Python3 не найден. Используется plain пароль (НЕ БЕЗОПАСНО для production!)"
    BCRYPT_HASH="plain:$PASSWORD"
fi

echo "✅ Хеш пароля: ${BCRYPT_HASH:0:20}..."

# Refuse to add a second entry for an existing account
if grep -q "name = \"$EMAIL\"" "$STALWART_CONFIG"; then
    echo "⚠️  Пользователь $EMAIL уже существует в конфигурации"
    read -p "Заменить существующего пользователя? (y/n) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo "❌ Отменено"
        exit 1
    fi
    
    # Drop the existing entry so the new hash replaces it
    echo "🗑️  Удаление старого пользователя..."
    sed -i "/\[\[directory\."local"\.users\]\]/,/^$/ { /name = \"$EMAIL\"/,/^$/d; }" "$STALWART_CONFIG"
fi

# Add the new administrator
echo "➕ Добавление администратора в конфигурацию..."

# Append after the last line of the directory."local".users table
if ! grep -q "\[\[directory\."local"\.users\]\]" "$STALWART_CONFIG"; then
    # No users table yet: insert one after the [directory.local] header
    sed -i "/^\[directory\."local"\]/a\\
\\
[[directory.\"local\".users]]\\
name = \"$EMAIL\"\\
secret = \"$BCRYPT_HASH\"\\
type = \"individual\"\\
superuser = true
" "$STALWART_CONFIG"
else
    # Append another user to the existing table
    cat >> "$STALWART_CONFIG" << EOF

[[directory."local".users]]
name = "$EMAIL"
secret = "$BCRYPT_HASH"
type = "individual"
superuser = true
EOF
fi

echo "✅ Администратор добавлен в конфигурацию"

# Validate the TOML when a validator is available
if command -v toml-cli &> /dev/null; then
    echo "🔍 Проверка синтаксиса TOML..."
    if toml-cli validate "$STALWART_CONFIG"; then
        echo "✅ Синтаксис TOML корректен"
    else
        echo "❌ Ошибка синтаксиса TOML!"
        echo "💡 Восстановление из резервной копии..."
        cp "$STALWART_CONFIG_BACKUP" "$STALWART_CONFIG"
        exit 1
    fi
fi

echo ""
echo "✅ Администратор успешно создан!"
echo ""
echo "📋 Следующие шаги:"
echo "1. Перезапустите Stalwart Mail Server:"
echo "   sudo systemctl restart stalwart"
echo "   # или"
echo "   ./stalwart restart"
echo ""
echo "2. Проверьте JMAP с токеном доступа (Stalwart 0.16, OAuth):"
echo "   curl -H \"Authorization: Bearer \$ACCESS_TOKEN\" https://example.com/jmap/session"
echo ""
echo "3. Войдите в веб-интерфейс Stalwart с учетными данными:"
echo "   Email: $EMAIL"
echo "   Пароль: тот, что вы передали скрипту"
echo ""
