# APFK

Клиент-оболочка для работы с прокси- и VPN-серверами на базе открытого ядра [Xray-core](https://github.com/XTLS/Xray-core). Тёмный интерфейс, профили, подписки, системный прокси Windows, статистика сессии и трей.

> Версия 1.1.0 · Windows 10/11 x64 · Electron

[![Release](https://img.shields.io/github/v/release/bogigri/APFK?style=flat&label=release&color=brightgreen)](https://github.com/bogigri/APFK/releases) [![Downloads](https://img.shields.io/github/downloads/bogigri/APFK/total?style=flat&label=downloads&color=brightgreen)](https://github.com/bogigri/APFK/releases) [![Stars](https://img.shields.io/github/stars/bogigri/APFK?style=flat&label=Stars&logo=github)](https://github.com/bogigri/APFK/stargazers) [![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?style=flat&logo=windows&logoColor=white)](#) [![Electron](https://img.shields.io/badge/Electron-33-47848F?style=flat&logo=electron&logoColor=white)](#) [![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?style=flat&logo=javascript&logoColor=black)](#) [![License](https://img.shields.io/badge/license-MIT-green?style=flat)](#лицензия)

## Возможности

- Профили **VLESS, VMess, Trojan, Shadowsocks, SOCKS5, HTTP**.
- Импорт одиночных ссылок и подписок (plain-список или base64).
- Reality / TLS, WebSocket, gRPC, HTTP/2, HTTPUpgrade, XHTTP, mKCP, QUIC.
- Автоматическая генерация конфигурации Xray и запуск ядра как дочернего процесса.
- Системный прокси Windows (WinINET) с резервным сохранением прежних настроек.
- Задержка серверов (TCP) и проверка задержки через активный туннель.
- Статистика трафика сессии через Stats API Xray.
- Скачивание ядра Xray прямо из приложения или выбор своего `xray.exe`.
- Трей, автозапуск, автоподключение, сворачивание в трей.
- Восемь тем: ночь, осень, зима, Новый год, Хэллоуин, весна, лето и 14 февраля.
  Сезонные анимации фона: листья, снег, искры, лепестки, светлячки и сердца.
- Шесть акцентных цветов и отдельный выключатель анимации.
- Лог ядра с копированием и очисткой.

## Скриншоты

<img src="docs/screenshots/home.png" alt="Главный экран APFK" width="820">

| Серверы | Настройки |
| --- | --- |
| ![Серверы](docs/screenshots/servers.png) | ![Настройки](docs/screenshots/settings.png) |

| Оформление | Зимняя тема |
| --- | --- |
| ![Темы](docs/screenshots/themes.png) | ![Зимняя тема](docs/screenshots/winter-home.png) |

## Быстрый старт

Требуется [Node.js](https://nodejs.org/) 18+.

```bat
npm install
npm start
```

Или запустите `start.bat` — он сам установит зависимости при первом запуске.

Дальше:

1. Откройте **Настройки → Ядро Xray → Скачать ядро**. Приложение возьмёт последний релиз `Xray-windows-64.zip` с GitHub. Можно указать и свой `xray.exe`.
2. Откройте **Серверы → Добавить** и вставьте ссылку вида `vless://...`, `trojan://...`, `ss://...` или импортируйте подписку.
3. Нажмите большую кнопку питания на главной.

При подключении APFK поднимает локальные SOCKS5/HTTP порты и, если включена опция, ставит системный прокси Windows на HTTP-порт (по умолчанию `127.0.0.1:10809`). Права администратора не нужны.

## Сборка portable-версии

```bat
npm run pack
```

Результат: `dist\APFK-win32-x64\APFK.exe`. Рядом с exe лежит папка `resources`, её нельзя удалять. Ядро Xray в сборку не входит — скачайте его в настройках.

## Подпись exe

Неподписанная сборка запускается, но SmartScreen может показать предупреждение.
Что нужно и как подписать — в [docs/SIGNING.md](docs/SIGNING.md). Готовый
хелпер: `scripts/sign.ps1 -Thumbprint <отпечаток сертификата>`.

## Где хранятся данные

| Что | Путь |
| --- | --- |
| Профили, подписки, настройки | `%APPDATA%\APFK\apfk.json` |
| Ядро Xray | `%APPDATA%\APFK\core\xray.exe` |
| Рабочий конфиг ядра | `%APPDATA%\APFK\runtime\config.json` |
| Резервная копия прокси Windows | `%LOCALAPPDATA%\APFK\proxy-backup.json` |

Резервная копия создаётся перед включением системного прокси и удаляется после восстановления. Если приложение было завершено аварийно, при следующем запуске настройки прокси восстанавливаются автоматически.

## Поддерживаемые ссылки

```
vless://uuid@host:443?type=tcp&security=reality&pbk=...&sni=...&flow=xtls-rprx-vision#Имя
trojan://password@host:443?security=tls&sni=host#Имя
ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ=@host:8388#Имя
vmess://base64-json
socks://user:pass@host:1080#Имя
http://user:pass@host:8080#Имя
```

Для подписок подходит обычный список ссылок (по одной в строке) либо base64 от него. Clash/YAML-подписки не поддерживаются.

## Как это работает

```
Приложение (Electron)
  └─ Xray-core (дочерний процесс)
       ├─ SOCKS5  127.0.0.1:10808
       ├─ HTTP    127.0.0.1:10809  ← системный прокси Windows
       └─ API     127.0.0.1:10085  ← статистика трафика
```

Маршрутизация по умолчанию: весь TCP/UDP-трафик идёт через выбранный сервер, локальные сети — напрямую. Приватные диапазоны перечислены явными CIDR, поэтому `geoip.dat` не требуется.

## Ограничения текущей версии

- **Нет TUN-режима.** Туннелируются приложения, соблюдающие системный прокси
  Windows (браузеры, большинство клиентов). Что нужно для полноценного
  VPN-режима — в [docs/TUN.md](docs/TUN.md).
- Нет плагинов Shadowsocks (`obfs-local`, `v2ray-plugin`).
- Нет Clash/YAML-подписок и провайдерских API.
- Только Windows x64.
- Ядро Xray обновляется вручную кнопкой «Скачать ядро».
- Exe не подписан: SmartScreen может показать предупреждение. Как подписать —
  в [docs/SIGNING.md](docs/SIGNING.md).

## Структура проекта

```
main.js              главный процесс: IPC, Xray, прокси, подписки
preload.js           безопасный мост renderer ↔ main
src/index.html       разметка интерфейса
src/styles.css       оформление
src/app.js           логика интерфейса
scripts/proxy.ps1    включение/восстановление системного прокси
scripts/make-icon.js генератор иконок (PNG/ICO) без зависимостей
assets/              иконка приложения
docs/                подпись exe и требования TUN/VPN
core/                сюда можно положить xray.exe вручную
```

## Безопасность

- Ссылки на серверы хранятся в открытом виде в `apfk.json` — это локальный файл пользователя.
- Ядро скачивается с официальных релизов `XTLS/Xray-core` по HTTPS.
- Приложение не запрашивает права администратора.
- Системный прокси затрагивает только WinINET-приложения. Программы, которые ходят в сеть напрямую, мимо прокси, туннелироваться не будут.

## Лицензия

MIT. Xray-core распространяется отдельно под Mozilla Public License 2.0.
