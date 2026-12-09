# Развертывание HomeMail

## Production развертывание

### Использование готовых образов из GitHub Container Registry

```bash
docker compose -f docker-compose.production.yml up -d
```

### Образы

- `ghcr.io/turtleold/homemail:latest` - веб-клиент
- `ghcr.io/turtleold/homemail-nginx:latest` - Nginx reverse proxy
- `stalwartlabs/stalwart:v0.16.27` - Stalwart Mail Server (официальный образ, в compose закреплён по digest)

### Настройка

1. Скопируйте `.env.production.example` в `.env.production` и заполните переменные.
2. Запустите контейнеры: `docker compose -f docker-compose.production.yml up -d`
3. Завершите первичную настройку Stalwart - уже после запуска контейнера. При первом
   старте Stalwart не находит `config.json` и работает в режиме начальной настройки:
   поднимается только мастер на `127.0.0.1:9080` с временным администратором `admin`,
   почтовые сервисы не запускаются.
   - Пароль временного администратора печатается один раз в вывод контейнера, причём
     заново при каждом старте в этом режиме:
     `docker compose -f docker-compose.production.yml logs stalwart | grep -A8 'bootstrap mode'`.
   - Если нужен постоянный пароль, впишите `STALWART_RECOVERY_ADMIN=admin:<пароль>` в
     `environment` сервиса `stalwart` в `docker-compose.production.yml` и пересоздайте
     контейнер: `docker compose -f docker-compose.production.yml up -d --force-recreate stalwart`.
     `.env.production` не подойдёт: `env_file` подключён только к сервису `webmail`, до
     Stalwart эти переменные не доходят. После мастера строку из compose уберите и
     пересоздайте контейнер ещё раз, иначе она останется постоянным входом администратора.
   - Откройте `http://127.0.0.1:9080/admin` (снаружи - через SSH-туннель), войдите
     и пройдите мастер. В мастере выберите назначение лога `Console`, иначе в контейнере
     лог не пишется вообще.
   - Пересоздайте контейнер: `docker compose -f docker-compose.production.yml up -d --force-recreate stalwart`.
     Мастер записывает `/etc/stalwart/config.json` в том `stalwart-etc`, но сервер читает
     его только при старте и до пересоздания остаётся в режиме настройки. `restart` тут
     не годится: если вы добавляли `STALWART_RECOVERY_ADMIN`, он оставил бы контейнер
     со старым окружением.
4. Домены, аккаунты, слушатели и TLS-сертификаты Stalwart хранит в своей базе и меняет
   через WebUI. После настройки WebUI доступен по HTTPS (`https://<домен>/admin`), а не
   на порту 8080.

### Порты и маршруты

Внутренний Nginx и административный порт Stalwart опубликованы только на loopback:
снаружи к ним обращается внешний HTTPS-прокси на том же хосте.

| Порт хоста | Контейнер | Назначение |
|:---|:---|:---|
| `1025` | `stalwart:25` | приём почты от внешних серверов (MTA) |
| `1465` | `stalwart:465` | отправка почты клиентами, implicit TLS |
| `1993` | `stalwart:993` | IMAP, implicit TLS |
| `127.0.0.1:8443` | `stalwart:443` | HTTPS Stalwart: WebUI `/admin`, JMAP, OAuth-эндпоинты |
| `127.0.0.1:9080` | `stalwart:8080` | мастер начальной настройки, после него - обычный HTTP |
| `127.0.0.1:1080` | `nginx:80` | веб-клиент |

Порты 143 (IMAP) и 587 (submission) в 0.16 по умолчанию не поднимаются и здесь не
публикуются: клиентов подключайте на TLS-порты `1993` (IMAPS) и `1465` (SMTPS). Если
нужны STARTTLS-слушатели, включите их в WebUI Stalwart и добавьте соответствующие
порты в `docker-compose.production.yml`.

В настройках почтовых клиентов указывайте внешние порты: `1993` для IMAPS и `1465` для
SMTPS. Входящий TCP `25` от чужих серверов пробросьте на хосте на `1025`
(DNAT/файрвол или проброс на роутере): контейнер слушает 25, а наружу опубликован как
1025, поэтому без проброса почта извне не придёт.

Веб-клиент обращается к Stalwart по JMAP и отправляет почту через `EmailSubmission/set`,
поэтому `STALWART_SMTP_PORT=465` и `STALWART_SMTP_SECURE=true` нужны только для проверки
доступности SMTP в статусе сервисов.

Внешний HTTPS-прокси должен маршрутизировать:

- `/` и `/api/*` - на `http://127.0.0.1:1080` (веб-клиент через Nginx);
- `/jmap`, `/.well-known/*`, `/admin` - на `https://127.0.0.1:8443` (Stalwart);
- публичный адрес Stalwart на `https://127.0.0.1:8443`. HomeMail берёт authorize- и
  token-эндпоинты из discovery самого Stalwart
  (`/.well-known/oauth-authorization-server` по `STALWART_PUBLIC_URL`), отдельных
  переменных для них нет. Прокси должен пропускать на Stalwart `/.well-known/*` и те
  пути, которые Stalwart отдаёт в discovery;
- `OAUTH_REDIRECT_URI` - адрес возврата в HomeMail, а не в Stalwart, и идёт он по тому же
  маршруту, что и `/api/*`, - на `http://127.0.0.1:1080`:
  `https://<домен>/api/auth/oauth/callback`. Этот же адрес должен быть прописан как
  redirect URI OAuth-клиента в Stalwart - при расхождении Stalwart отклонит авторизацию.

Nginx принимает `X-Forwarded-Proto` от loopback (`127.0.0.1/32`, `::1/128`) и приватных
подсетей Docker (`10/8`, `172.16/12`, `192.168/16`), всем остальным отдаёт собственный
`$scheme`. Приватные подсети доверены потому, что порт `1080` опубликован только на
`127.0.0.1`: внешний клиент до Nginx напрямую не дойдёт, а запрос прокси приходит на хост
и контейнер видит его источник как bridge-gateway Docker. Прокси обязан перезаписывать
заголовок, а не добавлять свой: склеенное значение вида `https, http` не пройдёт
проверку и приложение увидит `http`.

Само приложение читает эти заголовки только при `TRUST_PROXY=true` (см.
`.env.production.example`); без него оно игнорирует и `X-Forwarded-Proto`, и
`X-Forwarded-For`.

### Обновление

```bash
# только после перехода на 0.16; для установки с 0.15 сначала выполните шаги ниже
docker compose -f docker-compose.production.yml pull
docker compose -f docker-compose.production.yml up -d
```

> ⚠️ На существующей установке Stalwart 0.15 команда `pull && up -d` из этого блока
> данные уничтожит. При первом старте 0.16 поверх базы 0.15 безвозвратно удаляет
> directory-записи (аккаунты, группы, домены, OAuth-клиенты), все настройки, отчёты
> DMARC/TLS/ARF, очередь задач, телеметрию и счётчики квот. Сначала выполните
> "Переход с Stalwart 0.15 на 0.16".

### Переход с Stalwart 0.15 на 0.16

В 0.16 сменилась и раскладка томов, и формат конфигурации: вместо одного `/opt/stalwart`
два тома - `/etc/stalwart` (`config.json`) и `/var/lib/stalwart` (данные), а
`config.toml` заменён на `config.json`, который описывает только хранилище. Всё
остальное лежит в базе Stalwart.

Порядок (по
[UPGRADING/v0_16.md](https://github.com/stalwartlabs/stalwart/blob/main/UPGRADING/v0_16.md)):

1. На **ещё работающем** Stalwart 0.15 выгрузите настройки: `migrate_v016.py dump`, затем
   `convert`. Сервер продолжает обслуживать почту, скрипт только читает конфигурацию
   через его API. На выходе - `config.json` и `export.json`. Пока 0.15 остановлен,
   выгрузить уже нечего, поэтому этот шаг строго первый.
2. Найдите действующую базу и снимите копию. Источник тома берётся из `docker inspect`, а
   не из имени проекта: установка могла использовать bind-mount каталога хоста. `SRC` -
   это путь, смонтированный старым контейнером в `/opt/stalwart`; путь базы внутри тома
   задаёт `store.rocksdb.path` в конфигурации 0.15:

   ```bash
   SRC=$(docker inspect homemail-stalwart \
       --format '{{range .Mounts}}{{if eq .Destination "/opt/stalwart"}}{{.Source}}{{end}}{{end}}')
   docker run --rm -v "$SRC":/old alpine sh -c 'ls -la /old && grep -A3 "\[store" /old/etc/config.toml'
   ```

   Остановите контейнер 0.15 и сохраните том целиком как откат:

   ```bash
   docker run --rm -v "$SRC":/old -v "$PWD":/backup \
       alpine tar -czf /backup/stalwart-v015.tar.gz -C /old .
   ```

3. Положите `config.json` так, чтобы внутри тома `stalwart-etc` он оказался по пути
   `/etc/stalwart/config.json`, и сразу выставьте владельца `2000:2000` - образ 0.16
   работает не от root и иначе не прочтёт файл:

   ```bash
   PROJECT=$(docker compose -f docker-compose.production.yml config | awk '/^name:/{print $2; exit}')
   docker volume create "${PROJECT}_stalwart-etc"
   docker run --rm -v /path/to/config.json:/src/config.json:ro \
       -v "${PROJECT}_stalwart-etc":/dst \
       alpine sh -c 'cp /src/config.json /dst/config.json && chown 2000:2000 /dst/config.json'
   ```

4. Скопируйте базу в отдельный целевой том, сохранив тот же путь `/var/lib/stalwart/data`,
   который указан в `config.json` и будет использоваться при запуске. `chown -R 2000:2000`
   идёт **после** `cp -a`: копирование сохраняет владельцев файлов старого тома, и без
   последующего `chown` база останется недоступной процессу 0.16.

   ```bash
   docker volume create stalwart-migrated
   docker run --rm -v "$SRC":/old -v stalwart-migrated:/new \
       alpine sh -c 'mkdir -p /new/data && cp -a /old/data/. /new/data/ && chown -R 2000:2000 /new'
   docker run --rm -v stalwart-migrated:/new alpine ls -la /new/data
   ```

   Пути внутри `config.json` и `export.json` перепишите на `/var/lib/stalwart`
   (`--patch-paths /opt/stalwart=/var/lib/stalwart`).

5. Поднимите восстановление на **копии**, а не на рабочем томе, и примените `export.json`:

   ```bash
   docker run --rm -d --name stalwart-recovery \
       -e STALWART_RECOVERY_MODE=1 \
       -e STALWART_RECOVERY_ADMIN=admin:<пароль> \
       -p 127.0.0.1:9080:8080 \
       -v "${PROJECT}_stalwart-etc":/etc/stalwart \
       -v stalwart-migrated:/var/lib/stalwart \
       stalwartlabs/stalwart:v0.16.27
   ```

   `stalwart-cli apply` для `export.json` запускайте против этого контейнера
   (`http://127.0.0.1:9080`).

6. Проверьте импорт на копии: аккаунты, домены и письма в WebUI, отсутствие ошибок в
   `docker logs stalwart-recovery`. **Данные старого тома до этого момента не трогайте** -
   он остаётся откатом.

7. Подключите проверенный том напрямую, не перезаписывая старый: он остаётся откатом.
   Отметьте завершённую миграцию в томе данных и запустите compose с дополнительным
   файлом, который подменяет имя тома:

   ```bash
   docker rm -f stalwart-recovery
   docker run --rm -v stalwart-migrated:/data alpine sh -c 'touch /data/.migrated-v016'
   printf 'volumes:\n  stalwart-data:\n    name: stalwart-migrated\n' > docker-compose.migrate.yml
   docker compose -f docker-compose.production.yml -f docker-compose.migrate.yml \
       up -d --force-recreate stalwart
   ```

   Отметка `.migrated-v016` лежит в томе данных, и по ней `deploy.sh` отличает
   завершённую миграцию от немигрированного 0.15.

8. Пересчитайте квоты в WebUI: миграция их обнуляет. `deploy.sh` сам подхватывает
   `docker-compose.migrate.yml`, если тот лежит рядом, и передаёт его в каждый вызов
   compose; удалять этот файл нельзя - без него compose вернётся к старому тому с
   данными 0.15.

Всё, что конвертер не переносит (слушатели, маршрутизация, лимиты, антиспам, TLS
кроме перенесённых сертификатов), настройте заново или перенесите снимком с тестовой
0.16 через `stalwart-cli snapshot`.

## Бэкапы

`npm run backup` и `npm run restore` требуют `BACKUP_ENCRYPTION_KEY` (или
`SESSION_SECRET`) длиной не менее 32 символов и без него завершаются ошибкой.

Бэкапы, созданные сборкой с ключом-заглушкой `default-key-change-in-production`,
зашифрованы этим известным ключом: считайте их несекретными. Восстановить их можно,
явно задав `BACKUP_ENCRYPTION_KEY=default-key-change-in-production` (в нём ровно 32
символа, проверка длины пройдёт), но правильно - пересоздать бэкапы с настоящим
ключом и удалить старые файлы из каталога бэкапов.

То же касается своих ключей короче 32 символов: раньше они принимались, теперь
`backup` и `restore` на них падают. Такие бэкапы тоже пересоздайте с ключом
достаточной длины, а старые удалите.

Каждую нужную точку восстановления пересоздайте в новый архив с ключом не короче 32
символов и проверьте его, прежде чем удалять старый архив:

1. Восстановите старый архив прежней версией HomeMail (той, что его создала - текущая
   отвергает короткие ключи) в отдельный каталог, не поверх рабочих данных:

   ```bash
   BACKUP_DIR=/path/to/old-backups DATA_DIR=/tmp/restore-old npm run restore -- <файл>
   ```

2. Снимите с этого каталога новый бэкап текущей версией с нормальным ключом:

   ```bash
   BACKUP_DIR=/path/to/new-backups DATA_DIR=/tmp/restore-old \
       BACKUP_ENCRYPTION_KEY=<ключ не короче 32 символов> npm run backup
   ```

3. Восстановите новый архив в ещё один пустой каталог и убедитесь, что данные на месте:

   ```bash
   BACKUP_DIR=/path/to/new-backups DATA_DIR=/tmp/restore-new \
       BACKUP_ENCRYPTION_KEY=<тот же ключ> npm run restore -- <новый файл>
   ```

Только после этого удаляйте старый архив: удалённый до проверки бэкап восстановить уже
нечем.

## Локальная разработка

```bash
cp config/stalwart/config.toml.example config/stalwart/config.toml
docker compose up -d --build
```

Локальный `docker-compose.yml` остаётся на Stalwart 0.15 и читает TOML из
`config/stalwart/config.toml`; шаблон - `config/stalwart/config.toml.example`.
Прод на 0.16 этот файл не читает и использует `config/stalwart/config.json.example`:
это разные файлы для разных версий, не путайте их. Администратора локального
Stalwart заведите сами - в шаблоне секции с паролем нет намеренно.

## Ограничения хранения

Пользовательские коллекции (контакты, группы, метки, шаблоны) хранятся в JSON-файлах в `DATA_DIR`, а параллельные изменения сериализуются блокировочными файлами `<имя>.json.lock` в том же каталоге. Это рассчитано на один экземпляр HomeMail с одним общим томом `DATA_DIR`, внутри которого работает любое число процессов Next.js и cron-скриптов. Блокировка снимается завершившимся запросом; если процесс упал, оставшийся `.json.lock` удаляет оператор, предварительно убедившись, что владелец больше не работает. Автоматического снятия по возрасту или PID нет: живой процесс может задержаться на файловых операциях, а PID переиспользуется. Развертывание на нескольких хостах с независимыми каталогами данных не поддерживается: блокировки между такими хостами не согласуются.

