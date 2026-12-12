# Changelog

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
