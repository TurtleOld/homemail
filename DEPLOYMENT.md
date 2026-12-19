# Развертывание HomeMail

## Production развертывание

### Использование готовых образов из GitHub Container Registry

> ⚠️ Это команда для новой установки. На существующей установке Stalwart 0.15
> сначала выполните раздел [«Переход с Stalwart 0.15 на 0.16»](#переход-с-stalwart-015-на-016):
> первый старт 0.16 поверх базы 0.15 безвозвратно удаляет данные. Обновление
> существующей установки — через `./deploy.sh production` и `docker-compose.migrate.yml`
> (см. раздел [«Обновление»](#обновление)).

```bash
mkdir -p data && sudo chown -R 1001:1001 data
docker compose -f docker-compose.production.yml up -d
```

### Образы

- `ghcr.io/turtleold/homemail:latest` - веб-клиент
- `libretranslate/libretranslate:v1.11.0` - локальный перевод писем (в compose закреплён по digest)
- `nginx:stable-alpine` - Nginx reverse proxy
- `stalwartlabs/stalwart:v0.16.27` - Stalwart Mail Server (официальный образ, в compose закреплён по digest)

Сервис `libretranslate` загружает только ru/en (`LT_LOAD_ONLY=ru,en`) и хранит
языковые модели в именованном томе `libretranslate-models` (внутри контейнера —
`/home/libretranslate/.local`), поэтому при пересоздании контейнера модели не
скачиваются заново. Первый старт занимает время на загрузку моделей, на это
рассчитан `start_period` его healthcheck. Суммарные лимиты памяти compose-стека с
LibreTranslate — около 5.25 GB (webmail 1 GB, Stalwart 2 GB, LibreTranslate
2 GB, Nginx 256 MB); рекомендуется не менее 6 GB RAM.

Настройки перевода по умолчанию лежат в `config/translate.env`:
`TRANSLATE_PROVIDER=libretranslate` и `TRANSLATE_API_URL=http://libretranslate:5000`.
`.env.production` подключается после него и может переопределить эти значения
(например, `TRANSLATE_PROVIDER=google` или `TRANSLATE_PROVIDER=disabled`).

### Настройка

1. Скопируйте `.env.production.example` в `.env.production` и заполните переменные.
2. Подготовьте каталог данных и запустите контейнеры:
   `mkdir -p data && sudo chown -R 1001:1001 data`, затем
   `docker compose -f docker-compose.production.yml up -d`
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

### OAuth-клиент для веб-клиента

Вход в HomeMail идёт только через OAuth 2.1 + PKCE: приложение не принимает пароль
ящика, authorize-роут уводит браузер на сервер авторизации Stalwart. Пока не заведён
OAuth-клиент и не заполнены три переменные ниже, вход невозможен: authorize-роут
отвечает `500 OAuth configuration error`, а callback возвращает на страницу входа с
`error_code=oauth_configuration_error`.

1. В WebUI Stalwart (`https://<домен>/admin`) создайте OAuth-клиент. У клиента в 0.16
   настраиваются только идентификатор, redirect URI, описание и секрет:
   - идентификатор клиента (`client_id`) - например `mailclient`;
   - redirect URI ровно `https://<домен>/api/auth/oauth/callback` - посимвольно тот же,
     что в `OAUTH_REDIRECT_URI`, иначе Stalwart отклонит авторизацию;
   - секрет оставьте пустым: HomeMail - публичный клиент с PKCE, в обмене кода секрет не
     отправляется.

   Области доступа на клиенте не хранятся: клиент запрашивает их при каждом входе.
   HomeMail просит `openid`, `offline_access` (даёт refresh-токен) и
   `urn:ietf:params:oauth:scope:mail` - отдельно их прописывать нигде не нужно.
2. Заполните `.env.production`:

   ```env
   STALWART_PUBLIC_URL=https://<домен>
   OAUTH_CLIENT_ID=mailclient
   OAUTH_REDIRECT_URI=https://<домен>/api/auth/oauth/callback
   NEXT_PUBLIC_APP_URL=https://<домен>
   ```

   `https://<домен>` - адрес, по которому HomeMail открывается в браузере, то есть
   тот, что ведёт на внешний HTTPS-прокси перед Nginx (порт `1080` опубликован только
   на loopback). В `NEXT_PUBLIC_APP_URL` и `OAUTH_REDIRECT_URI` не указывайте порт
   `3000`: браузер до контейнера `webmail` не доходит.

   `OAUTH_DISCOVERY_URL` нужен, только если discovery лежит не по адресу
   `<STALWART_PUBLIC_URL>/.well-known/oauth-authorization-server`.
3. Перенастройте `webmail` (`docker compose -f docker-compose.production.yml up -d`)
   и проверьте вход в браузере до того, как считать установку готовой.

### Переменные окружения

`.env.production` создаётся из `.env.production.example`. Ключевые переменные:

- `STALWART_BASE_URL` — адрес Stalwart для server-side запросов (в compose это
  `http://stalwart:8080`);
- `STALWART_PUBLIC_URL` — публичный адрес Stalwart для OAuth discovery;
- `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URI` — параметры OAuth-клиента;
- `OAUTH_DISCOVERY_URL` — необязателен, нужен только если discovery лежит не по
  адресу `<STALWART_PUBLIC_URL>/.well-known/oauth-authorization-server`;
- `NEXT_PUBLIC_APP_URL` — публичный адрес HomeMail;
- `SESSION_SECRET` — обязательный секрет не короче 32 символов;
- `BACKUP_ENCRYPTION_KEY` — ключ шифрования резервных копий не короче 32
  символов (если не задан, `npm run backup` и `npm run restore` используют
  `SESSION_SECRET`);
- `USE_HTTPS=true` — включает HSTS и `upgrade-insecure-requests` в CSP, а также
  Secure-флаг cookies;
- `TRUST_PROXY=true` — доверять заголовкам `X-Forwarded-*` от reverse proxy;
- `ALLOWED_ORIGIN_HOSTS` — дополнительные origin-хосты для проверки CSRF/Origin,
  через запятую;
- `STALWART_SMTP_HOST`, `STALWART_SMTP_PORT` — нужны только для TCP-проверки
  доступности SMTP в `/api/mail/status`; `STALWART_SMTP_SECURE` эта проверка не
  читает; отправка писем идёт через JMAP `EmailSubmission/set`;
- `ALLOWED_STALWART_ORIGINS` — необязательный список origin через запятую для URL
  из JMAP session (`apiUrl`, `downloadUrl`, `uploadUrl`, `eventSourceUrl`),
  которым разрешено получать bearer-токен HomeMail, например отдельного
  blob-хоста; origin `STALWART_BASE_URL` доверен всегда;
- `TRANSLATE_PROVIDER`, `TRANSLATE_API_URL`, `LIBRETRANSLATE_URL`,
  `LIBRETRANSLATE_API_KEY` — перевод писем. В Docker значения по умолчанию задаёт
  `config/translate.env` (локальный `libretranslate`); `TRANSLATE_PROVIDER=google`
  отправляет текст во внешний сервис, `disabled` выключает перевод;
- `HOMEMAIL_IMAGE_SIGNING_SECRET` — необязательный отдельный ключ подписи
  защищённых ссылок на изображения; без него выводится из `SESSION_SECRET`.

### Порты и маршруты

Внутренний Nginx использует конфигурацию `config/nginx/default.conf`
(подключается в `docker-compose.production.yml`). Внутренний Nginx и
административный порт Stalwart опубликованы только на loopback: снаружи к ним
обращается внешний HTTPS-прокси на том же хосте.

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
поэтому `STALWART_SMTP_HOST` и `STALWART_SMTP_PORT` нужны только для TCP-проверки
доступности SMTP в `/api/mail/status`; `STALWART_SMTP_SECURE` эта проверка не читает.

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

IP клиента Nginx берёт из `X-Forwarded-For` (модуль `realip`, `real_ip_recursive on`),
поэтому внешний прокси обязан перезаписывать оба заголовка, а не добавлять свои через
`$proxy_add_x_forwarded_for`:

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
```

Дописанная цепочка оставляет слева адрес, который клиент прислал сам. Пока клиент
приходит из публичной сети, он проигрывает правому адресу от доверенного прокси, но
для клиента из доверенной приватной подсети (`10/8`, `172.16/12`, `192.168/16`)
рекурсивный поиск пропустит и его, и выберет подложенный адрес - а вместе с ним и
чужую корзину rate limit.

Само приложение читает эти заголовки только при `TRUST_PROXY=true` (см.
`.env.production.example`); без него оно игнорирует и `X-Forwarded-Proto`, и
`X-Forwarded-For`.

### Обновление

```bash
# только после перехода на 0.16; для установки с 0.15 сначала выполните шаги ниже
COMPOSE="docker compose -f docker-compose.production.yml"
# Файл остаётся после завершённой миграции и подменяет имя тома данных.
[ -f docker-compose.migrate.yml ] && COMPOSE="$COMPOSE -f docker-compose.migrate.yml"
$COMPOSE pull webmail libretranslate
$COMPOSE up -d --no-deps webmail libretranslate
$COMPOSE restart nginx
```

`./deploy.sh production` делает то же самое, не останавливая Stalwart: проверяет,
что `./data` принадлежит `1001:1001` (`mkdir -p data && sudo chown -R 1001:1001 data`),
скачивает образы `webmail` и `libretranslate`, пересоздаёт только их и
перезапускает Nginx. В режиме `dev` скрипт проверяет `.env`, а не
`.env.production`.

> ⚠️ На существующей установке Stalwart 0.15 команда `pull && up -d` из этого блока
> данные уничтожит. При первом старте 0.16 поверх базы 0.15 безвозвратно удаляет
> directory-записи (аккаунты, группы, домены, OAuth-клиенты), все настройки, отчёты
> DMARC/TLS/ARF, очередь задач, телеметрию и счётчики квот. Сначала выполните
> "Переход с Stalwart 0.15 на 0.16".

### Переход с режима basic auth

Входа по паролю и хранения паролей в `credentials.enc` больше нет: приложение работает
только через OAuth 2.1 + PKCE. После обновления:

1. Заведите OAuth-клиент и заполните `STALWART_PUBLIC_URL`, `OAUTH_CLIENT_ID`,
   `OAUTH_REDIRECT_URI` (см. "OAuth-клиент для веб-клиента").
2. Войдите в HomeMail заново. Сессия, выданная при входе по паролю, почту не откроет:
   без OAuth-токена JMAP недоступен, `/api/auth/me` сбрасывает такую сессию и возвращает
   на страницу входа.
3. Убедившись, что вход и почта работают, удалите устаревший файл с паролями:
   `rm "$DATA_DIR/credentials.enc"` (в compose это `/app/data/credentials.enc`). Он
   больше не читается и не пишется, а в новые резервные копии не попадает.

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

В Docker-развёртывании контейнер запускается под `nextjs` и не меняет права тома
данных на старте, поэтому каталог `./data` на хосте должен принадлежать `uid 1001`
(`nextjs:nodejs`). Назначьте владельца один раз перед первым запуском:

```bash
mkdir -p data && sudo chown -R 1001:1001 data
```

`backup` и `restore` выполняются внутри контейнера от того же пользователя:

```bash
docker compose -f docker-compose.production.yml exec webmail npm run backup
docker compose -f docker-compose.production.yml exec webmail npm run restore -- <файл>
```

Бэкап, скопированный с другого хоста, должен принадлежать `uid 1001` (`nextjs:nodejs`)
и иметь права `0600` - иначе `restore` под `nextjs` его не прочитает:

```bash
sudo chown 1001:1001 data/backups/<файл>
sudo chmod 600 data/backups/<файл>
```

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
# Вход в HomeMail возможен только через OAuth 2.1 + PKCE, поэтому локальному
# Stalwart тоже нужен OAuth-клиент с redirect URI на localhost.
cat >> .env <<'EOF'
STALWART_BASE_URL=http://stalwart:8080
STALWART_SMTP_HOST=stalwart
STALWART_SMTP_PORT=465
STALWART_PUBLIC_URL=http://localhost:9080
OAUTH_CLIENT_ID=mailclient
OAUTH_REDIRECT_URI=http://localhost:1080/api/auth/oauth/callback
NEXT_PUBLIC_APP_URL=http://localhost:1080
TRUST_PROXY=true
EOF
printf 'SESSION_SECRET=%s\n' "$(openssl rand -base64 32)" >> .env

mkdir -p data && sudo chown -R 1001:1001 data
docker compose up -d --build
```

OAuth-клиент `mailclient` заведите в WebUI локального Stalwart с тем же redirect URI
(см. раздел "OAuth-клиент для веб-клиента"): без него вход заканчивается ошибкой
конфигурации, а не страницей авторизации. Браузер ходит в HomeMail через Nginx на
`http://localhost:1080` (порт `1080` публикуется в `docker-compose.yml`), поэтому и
`OAUTH_REDIRECT_URI`, и `NEXT_PUBLIC_APP_URL` указывают на него, а не на порт `3000`
внутри контейнера.

Локальный `docker-compose.yml`, как и прод, использует Stalwart 0.16 с томами
`stalwart-etc` и `stalwart-data`, сервис `libretranslate` с томом
`libretranslate-models` и подключает `config/translate.env`; шаблон конфигурации
хранилища - `config/stalwart/config.json.example`. Значения из `.env` больше не
перекрываются блоком `environment:` в dev-compose: `STALWART_*` и остальные
переменные задавайте в `.env`. Nginx опубликован только на `127.0.0.1:1080`
(мёртвый порт `1443` удалён). При первом старте Stalwart запускается в режиме
начальной настройки на `http://127.0.0.1:9080/admin`; временный пароль
администратора печатается в логах контейнера. Администратора локального Stalwart
заведите сами - готовой секции с паролем нет намеренно.

## Ограничения хранения

Структурированное локальное состояние (сессии, настройки, зашифрованные OAuth-токены и состояния, контакты, правила, подписки, хоткеи и метаданные меток) хранится в SQLite-базе `DATA_DIR/homemail.db` в режиме WAL. Параллельные изменения сериализуются транзакциями и `busy_timeout`, файловых блокировок нет. Назначения меток на письмах хранятся на сервере Stalwart в JMAP keywords `$label_*`, а локально лежат только их имена, цвета и порядок. Отложенная отправка и Undo Send используют нативный JMAP `EmailSubmission` (`FUTURERELEASE`/`HOLDFOR`), локальной очереди отправки нет. При первом старте существующие JSON-файлы автоматически импортируются в базу, после чего переносятся в `DATA_DIR/legacy-json-backup/` как откатная копия. Развертывание рассчитано на один экземпляр HomeMail с одним общим томом `DATA_DIR`, внутри которого работает любое число процессов Next.js и cron-скриптов; несколько хостов с независимыми каталогами данных не поддерживаются.

