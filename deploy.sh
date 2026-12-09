#!/bin/bash

# Production deployment script for Mail Client
# Usage: ./deploy.sh [environment]

set -e

ENVIRONMENT=${1:-production}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ "$ENVIRONMENT" = "production" ]; then
    COMPOSE_MAIN="docker-compose.production.yml"
else
    COMPOSE_MAIN="docker-compose.yml"
fi

# A finished 0.15 -> 0.16 migration leaves this file behind: it repoints the data
# volume, and every call has to see it or the next update falls back to the old one.
COMPOSE_FILES="-f $COMPOSE_MAIN"
if [ "$ENVIRONMENT" = "production" ] && [ -f "docker-compose.migrate.yml" ]; then
    COMPOSE_FILES="$COMPOSE_FILES -f docker-compose.migrate.yml"
fi

if docker compose version &> /dev/null; then
    COMPOSE="docker compose"
elif command -v docker-compose &> /dev/null; then
    COMPOSE="docker-compose"
fi

echo "🚀 Starting deployment for environment: $ENVIRONMENT"

# Check if .env.production exists
if [ ! -f ".env.production" ]; then
    echo "⚠️  Warning: .env.production not found. Creating from example..."
    if [ -f ".env.production.example" ]; then
        cp .env.production.example .env.production
        echo "📝 Please edit .env.production with your configuration"
        exit 1
    else
        echo "❌ Error: .env.production.example not found"
        exit 1
    fi
fi

# Install dependencies
echo "📦 Installing dependencies..."
npm ci --production=false

# Run tests (optional, uncomment if needed)
# echo "🧪 Running tests..."
# npm test

# Build the application
echo "🔨 Building application..."
NODE_ENV=production npm run build

# Check if build was successful
if [ ! -d ".next" ]; then
    echo "❌ Build failed: .next directory not found"
    exit 1
fi

echo "✅ Build completed successfully!"

# Volume names as Compose will actually mount them: the migrate override renames
# the data volume, so the declared key alone says nothing about what is used.
compose_volume_name() {
    $COMPOSE $COMPOSE_FILES config 2> /dev/null | awk -v key="$1:" '
        /^volumes:/ { section = 1; next }
        /^[^[:space:]]/ { section = 0 }
        section && $1 == key { found = 1; next }
        section && found && $1 == "name:" { print $2; exit }
    '
}

stalwart_migration_refusal() {
    echo ""
    echo "⛔ $1"
    echo "   Stalwart 0.16 при первом старте безвозвратно удаляет аккаунты, настройки и"
    echo "   квоты, поэтому запуск остановлен. Сначала выполните раздел"
    echo "   \"Переход с Stalwart 0.15 на 0.16\" в DEPLOYMENT.md."
    echo "   Если миграция уже сделана: STALWART_MIGRATION_CONFIRMED=1 $0 $ENVIRONMENT"
}

# Refuses to stop a Stalwart whose data volume was never marked as migrated: 0.16
# wipes incompatible records on its first start, so an unmigrated 0.15 must be
# handled by hand. Everything the checks cannot see counts as unmigrated.
stalwart_migration_guard() {
    local data_volume vols

    data_volume="$(compose_volume_name stalwart-data)"
    if [ -z "$data_volume" ]; then
        stalwart_migration_refusal "docker compose config не отдаёт том данных стека."
        return 1
    fi

    if ! vols="$(docker volume ls --format '{{.Name}}')"; then
        stalwart_migration_refusal "Docker не отвечает, список томов получить не удалось."
        return 1
    fi
    if ! printf '%s\n' "$vols" | grep -Fxq "$data_volume"; then
        # Created by the up -d that follows; the marker is stamped afterwards.
        STALWART_DATA_VOLUME="$data_volume"
        return 0
    fi

    if docker run --rm -v "$data_volume":/data:ro alpine test -f /data/.migrated-v016; then
        return 0
    fi

    stalwart_migration_refusal "В томе $data_volume нет отметки .migrated-v016."
    return 1
}

# If using Docker
if [ -n "${COMPOSE:-}" ] && [ -f "$COMPOSE_MAIN" ]; then
    read -p "🐳 Deploy with Docker? (y/n) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        if [ "$ENVIRONMENT" = "production" ] && [ "${STALWART_MIGRATION_CONFIRMED:-}" != "1" ]; then
            stalwart_migration_guard || exit 1
        fi
        # Pull or build before stopping anything, so a failed download leaves the
        # running stack untouched.
        if [ "$ENVIRONMENT" = "production" ]; then
            echo "🐳 Pulling Docker images..."
            $COMPOSE $COMPOSE_FILES pull
        else
            echo "🐳 Building Docker images..."
            $COMPOSE $COMPOSE_FILES build --no-cache
        fi
        $COMPOSE $COMPOSE_FILES down
        $COMPOSE $COMPOSE_FILES up -d
        if [ -n "${STALWART_DATA_VOLUME:-}" ]; then
            # A fresh install had no data volume until up -d created it; the marker
            # keeps the next run from reading that empty store as an unmigrated 0.15.
            $COMPOSE $COMPOSE_FILES exec -T stalwart sh -c 'touch /var/lib/stalwart/.migrated-v016' ||
                echo "⚠️  Не удалось отметить новый том данных - следующий запуск попросит подтверждение."
        fi
        echo "✅ Docker deployment completed!"
        echo "📊 Check status: $COMPOSE $COMPOSE_FILES ps"
        echo "📋 View logs: $COMPOSE $COMPOSE_FILES logs -f"
        exit 0
    fi
fi

# If using PM2
if command -v pm2 &> /dev/null; then
    read -p "⚡ Deploy with PM2? (y/n) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        echo "⚡ Starting with PM2..."
        pm2 delete mailclient 2>/dev/null || true
        pm2 start npm --name "mailclient" -- start
        pm2 save
        echo "✅ PM2 deployment completed!"
        echo "📊 Check status: pm2 status"
        echo "📋 View logs: pm2 logs mailclient"
        exit 0
    fi
fi

# Manual deployment instructions
echo ""
echo "📋 Manual deployment steps:"
echo "1. Ensure .env.production is configured"
echo "2. Run: npm run build"
echo "3. Run: npm start"
echo "4. Or use a process manager like PM2: pm2 start npm --name mailclient -- start"
echo ""
echo "✅ Deployment script completed!"
