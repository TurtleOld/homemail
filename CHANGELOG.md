# Changelog

## [0.11.1](https://github.com/TurtleOld/homemail/compare/v0.11.0...v0.11.1) (2026-12-27)


### Bug Fixes

* **jmap:** запрашивать заголовки Email/get в raw-форме по RFC 8621 ([#266](https://github.com/TurtleOld/homemail/issues/266)) ([44b8461](https://github.com/TurtleOld/homemail/commit/44b8461684fe22e5c0a1e189f60601d45832cf82))

## [0.11.0](https://github.com/TurtleOld/homemail/compare/v0.10.0...v0.11.0) (2026-12-27)


### Features

* **push:** добавить FCM push-релей для мобильного клиента ([#265](https://github.com/TurtleOld/homemail/issues/265)) ([5b11ffe](https://github.com/TurtleOld/homemail/commit/5b11ffeda9fee14516a491ba5d142a4ddf94531c))

## [0.10.0](https://github.com/TurtleOld/homemail/compare/v0.9.1...v0.10.0) (2026-12-19)


### Features

* **compose:** добавить встроенные изображения в письма ([#237](https://github.com/TurtleOld/homemail/issues/237)) ([cc63ccc](https://github.com/TurtleOld/homemail/commit/cc63ccc53cc92d39eb20d19228e32d878780e3c5))
* **jmap:** обновить транспорт и подписки на события ([#238](https://github.com/TurtleOld/homemail/issues/238)) ([12158b6](https://github.com/TurtleOld/homemail/commit/12158b6e676cf0064f9c5e06335f9e16c456c17c))
* **mail:** добавить квоту, дерево папок и действие «Не спам» ([#240](https://github.com/TurtleOld/homemail/issues/240)) ([8656c78](https://github.com/TurtleOld/homemail/commit/8656c788249bdd6dace95add011c3d8b2f816c12))
* **mail:** перевести метки на нативные JMAP keywords ([#243](https://github.com/TurtleOld/homemail/issues/243)) ([54dea3b](https://github.com/TurtleOld/homemail/commit/54dea3bf15c81c0f04ab44d282979f0ea0b73474))
* **mail:** перевести отложенную отправку и Undo Send на JMAP ([#242](https://github.com/TurtleOld/homemail/issues/242)) ([460436c](https://github.com/TurtleOld/homemail/commit/460436c7bc2ab1b36dbd09e3541b7ec4c7a3e043))
* **mail:** подключить нативный автоответчик и пересылку через Sieve ([#241](https://github.com/TurtleOld/homemail/issues/241)) ([1e13c9e](https://github.com/TurtleOld/homemail/commit/1e13c9eb69fe9131d2fb130963d7328d741aad15))
* **storage:** перевести локальное хранилище на SQLite WAL ([#239](https://github.com/TurtleOld/homemail/issues/239)) ([e928e9d](https://github.com/TurtleOld/homemail/commit/e928e9d29168070478b490b8eae7c4744cf47283))
* **translate:** добавить локальный перевод писем ([#235](https://github.com/TurtleOld/homemail/issues/235)) ([9d2529c](https://github.com/TurtleOld/homemail/commit/9d2529c249a4a35984e0411ad3d87da00c9b9ed8))


### Bug Fixes

* **compose:** исправить баги Compose, Undo Send, отложенных писем, inline-картинок и настроек ([#255](https://github.com/TurtleOld/homemail/issues/255)) ([5d0c170](https://github.com/TurtleOld/homemail/commit/5d0c17012de0dc5068e756ebcaf22545bb30f83b))
* **infra:** исправить деплой, Dockerfile, Nginx, CI и синхронизировать документацию ([#256](https://github.com/TurtleOld/homemail/issues/256)) ([9b98495](https://github.com/TurtleOld/homemail/commit/9b984952b16d8b31b29ade61833c24fdaad347f5))
* **jmap:** исправить проверку Email/set, 401 на blob, отмену, Compose/поиск и Stalwart 1.x ([#260](https://github.com/TurtleOld/homemail/issues/260)) ([5189d2b](https://github.com/TurtleOld/homemail/commit/5189d2b7ad4cd9f1081c723b8017b8bc7bd2ece3))
* **jmap:** исправить протокол, транспорт, MIME, SSE, OAuthDiscovery и FCM ([#253](https://github.com/TurtleOld/homemail/issues/253)) ([9bc58b5](https://github.com/TurtleOld/homemail/commit/9bc58b5f86b8392d11789ead750447b5749b4778))
* **jmap:** исправить чтение и обработку писем ([#229](https://github.com/TurtleOld/homemail/issues/229)) ([bd25797](https://github.com/TurtleOld/homemail/commit/bd25797f6b6fe7ada90f9b62777389d53888dfc6))
* **mail:** исправить discoveryUrls, кавычки inline-images, реактивацию managed, PDF head и лимит backup ([#262](https://github.com/TurtleOld/homemail/issues/262)) ([4c29359](https://github.com/TurtleOld/homemail/commit/4c29359ffe60618acc69a129cf9271be85f2e067))
* **mail:** исправить алиасы, черновики и обмен данными ([#228](https://github.com/TurtleOld/homemail/issues/228)) ([7b617e1](https://github.com/TurtleOld/homemail/commit/7b617e121709ed68eceb0515c1e8cd0e6ad6b18e))
* **mail:** исправить поиск и обработку почты ([#230](https://github.com/TurtleOld/homemail/issues/230)) ([9a1c514](https://github.com/TurtleOld/homemail/commit/9a1c514cce3e5e0f4975a992bad63c6d70294d80))
* **mail:** ограничить HTTP-запросы и восстановить работу после OAuth ([#226](https://github.com/TurtleOld/homemail/issues/226)) ([1e2fee1](https://github.com/TurtleOld/homemail/commit/1e2fee1b0d0c4dbeaf729f1c458527387d9406b1))
* **security:** закрыть пробелы безопасности API, rate-limit, inline-images и лимиты тел ([#252](https://github.com/TurtleOld/homemail/issues/252)) ([b660a24](https://github.com/TurtleOld/homemail/commit/b660a24e3837fa1c0c64aa225e6dbd1de4bccedc))
* **security:** защитить печать писем и исправить перевод ([#220](https://github.com/TurtleOld/homemail/issues/220)) ([4dfa505](https://github.com/TurtleOld/homemail/commit/4dfa505fc3746b4de806b9d5596ef7e506777268))
* **security:** исправить CSP, CSRF и кэш при выходе ([#221](https://github.com/TurtleOld/homemail/issues/221)) ([fbcd4c3](https://github.com/TurtleOld/homemail/commit/fbcd4c34e4b295afe5c555f992d073d1c1ce61e4))
* **security:** исправить uniqueLabelKeyword, OAuth introspection, парсер inline-images и лимиты ([#259](https://github.com/TurtleOld/homemail/issues/259)) ([5182eec](https://github.com/TurtleOld/homemail/commit/5182eec8eabcdf86cc1632343cc502d5009fec55))
* **security:** ограничить автосортировку и закрыть утечки ([#219](https://github.com/TurtleOld/homemail/issues/219)) ([c54c6e8](https://github.com/TurtleOld/homemail/commit/c54c6e8c45f2503fe4352ff7c7e8e9b3a33f0e9c))
* **security:** усилить лимиты API и защитить логи ([#222](https://github.com/TurtleOld/homemail/issues/222)) ([c3687a0](https://github.com/TurtleOld/homemail/commit/c3687a0abcc2da919fc29fad45709e14aad465fb))
* **storage:** исправить гонку старта SQLite, права WAL/SHM, restore OAuth и contacts_fts ([#250](https://github.com/TurtleOld/homemail/issues/250)) ([6d442be](https://github.com/TurtleOld/homemail/commit/6d442be58f358b1d5a9a2124223b2c1ff39d3c3e))
* **ui:** исправить баги UI, миграции меток, дерева папок, поиска, превью и PDF ([#254](https://github.com/TurtleOld/homemail/issues/254)) ([976e3e0](https://github.com/TurtleOld/homemail/commit/976e3e05dadc906df0e40a021ec6a915278e693d))
* **ui:** исправить настройки и работу с письмами ([#227](https://github.com/TurtleOld/homemail/issues/227)) ([f0f33bb](https://github.com/TurtleOld/homemail/commit/f0f33bb80ede48186258509c107a4e25e9707193))


### Performance Improvements

* **jmap:** сократить число запросов к почте ([#234](https://github.com/TurtleOld/homemail/issues/234)) ([ca6064a](https://github.com/TurtleOld/homemail/commit/ca6064aeebc5d34ea1b80953bb43e9be1568696f))


### Code Refactoring

* **mail:** удалить устаревшие функции почты ([#236](https://github.com/TurtleOld/homemail/issues/236)) ([7c4da96](https://github.com/TurtleOld/homemail/commit/7c4da96f5c49e88aa7b54bed9f4c08d06bd6f95d))


### Documentation

* **adr:** описать архитектурные решения и термины ([#231](https://github.com/TurtleOld/homemail/issues/231)) ([266a8fe](https://github.com/TurtleOld/homemail/commit/266a8fe61c1944fdf679b1be5d95c44643023d2c))
* **stalwart:** обновить инструкции для 0.16 и OAuth2 ([#232](https://github.com/TurtleOld/homemail/issues/232)) ([3623564](https://github.com/TurtleOld/homemail/commit/36235642012275cf2fe90495d70d83956ca90766))


### Tests

* **compose:** использовать динамическую будущую дату в compose-undo-send.test.tsx ([#251](https://github.com/TurtleOld/homemail/issues/251)) ([094e9f5](https://github.com/TurtleOld/homemail/commit/094e9f58249c1dc5dedc09a17594c8705c815747))

## [0.9.1](https://github.com/TurtleOld/homemail/compare/v0.9.0...v0.9.1) (2026-12-12)


### Bug Fixes

* **auth:** исправить блокировку oauth-state, discovery и гонку удаления токена ([#191](https://github.com/TurtleOld/homemail/issues/191)) ([#195](https://github.com/TurtleOld/homemail/issues/195)) ([abb0755](https://github.com/TurtleOld/homemail/commit/abb07556fdf33180c53048ed54bd6ed64b15e896))
* **auth:** усилить защиту входа и выхода ([#183](https://github.com/TurtleOld/homemail/issues/183)) ([3deaec9](https://github.com/TurtleOld/homemail/commit/3deaec9bda89f93acb5cb04b599e53fa24437b87))
* **deploy:** защитить запуск Stalwart и резервные копии ([#185](https://github.com/TurtleOld/homemail/issues/185)) ([8f7f793](https://github.com/TurtleOld/homemail/commit/8f7f793942c1542fd5e443e823501c118af1c9fb))
* **deploy:** исправить IP за Nginx и права файлов данных ([#194](https://github.com/TurtleOld/homemail/issues/194)) ([fbd3d57](https://github.com/TurtleOld/homemail/commit/fbd3d574d5a3a71168b850f9543747f624ee9432))
* **jmap:** исправить совместимость со Stalwart 0.16 ([#180](https://github.com/TurtleOld/homemail/issues/180)) ([edbbc36](https://github.com/TurtleOld/homemail/commit/edbbc364a9341ab1045d7a813dccecb3fd52d771))
* **mail:** исправить 401 JMAP, bulk delete, daemon автосортировки и фильтры ([#196](https://github.com/TurtleOld/homemail/issues/196)) ([a405fce](https://github.com/TurtleOld/homemail/commit/a405fceabccc6f3a527a9c18b77433c6a8990c30))
* **mail:** исправить автосортировку и отложенную отправку ([#187](https://github.com/TurtleOld/homemail/issues/187)) ([0d58a65](https://github.com/TurtleOld/homemail/commit/0d58a65873d38ad1c19afa673b083671fb21a74e))
* **mail:** исправить статистику, поиск с OR, валидацию и push-топики ([#189](https://github.com/TurtleOld/homemail/issues/189)) ([eb1cde6](https://github.com/TurtleOld/homemail/commit/eb1cde6c94182eebb5e58076335c673145894a6c))
* **mail:** ускорить треды, выборку и перевести вложения и экспорт на стриминг ([#188](https://github.com/TurtleOld/homemail/issues/188)) ([484e1fa](https://github.com/TurtleOld/homemail/commit/484e1fa1b1c9f61d4436ba13b02961a9e7b092ba))
* **mail:** устранить утечку SSE-соединений ([#179](https://github.com/TurtleOld/homemail/issues/179)) ([a50401f](https://github.com/TurtleOld/homemail/commit/a50401f676da1524e139387b0757c553bef22321))
* **security:** усилить защиту почты и контактов ([#184](https://github.com/TurtleOld/homemail/issues/184)) ([f79485a](https://github.com/TurtleOld/homemail/commit/f79485a511cf0dcaa3d6fdf1f39c2c63eb1509ea))
* **storage:** устранить гонки записи ([#182](https://github.com/TurtleOld/homemail/issues/182)) ([eedf958](https://github.com/TurtleOld/homemail/commit/eedf9586edc797f4c61b8c9be9bd55ff849cedc9))


### Code Refactoring

* **auth:** оставить только OAuth2/PKCE и обновить документацию ([#190](https://github.com/TurtleOld/homemail/issues/190)) ([78a37e6](https://github.com/TurtleOld/homemail/commit/78a37e6158fbaa2cd52655750df64bba4d88220a))
* **cleanup:** удалить устаревшие функции ([#186](https://github.com/TurtleOld/homemail/issues/186)) ([32d530c](https://github.com/TurtleOld/homemail/commit/32d530c6641b74a4dd9135ff415f1b5767685535))
