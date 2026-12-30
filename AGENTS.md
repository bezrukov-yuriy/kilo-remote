# AGENTS.md

Ориентир для агентов и людей, которые работают с проектом.

## 1. Что это

«Kilo Remote» — мост между телефоном в локальной сети и HTTP-серверами `kilo serve` расширения Kilo Code (VS Code, проверено на 7.11.3), которые запускаются в extension host каждого окна VS Code (один сервер на каталог workspace). С телефона: видеть статус сессий и переписку, создавать сессию с первым промптом, отправлять промпты, отвечать на разрешения и вопросы агента, получать уведомления о завершении хода и вопросах агента. Мост ничего не патчит в VS Code/Kilo: он второй клиент того же API, которым пользуется вебвью расширения.

Две формы одного моста: **расширение VS Code** (основная — сервер запускается из VS Code, ставится из `kilo-remote-<версия>.vsix`, без консоли) и **CLI** (`npm start`, альтернатива — терминал/systemd). Запуск моста общий — `startBridge` в `src/bridge.ts`.

## 2. Структура

```
kilo-remote/
├── package.json              манифест расширения (main, engines.vscode, commands, configuration) и команды npm; все команды — из корня
├── tsconfig.json             strict, noUncheckedIndexedAccess, verbatimModuleSyntax, erasableSyntaxOnly; types: node, vscode
├── .vscodeignore             в VSIX входят только dist/, public/, package.json, README.md
├── README.md                 документация для пользователей
├── AGENTS.md                 этот файл
├── kilo-remote.service       systemd USER unit (шаблон, только для CLI)
├── src/
│   ├── bridge.ts             запуск моста целиком (хранилище, PIN, реестр, подписки, сервер) → { ok | error }; общий для CLI и расширения
│   ├── main.ts               CLI: аргументы, баннер с PIN, обработчики процесса (SIGINT, uncaught)
│   ├── extension.ts          расширение: команды, статус-бар, панель, автозапуск, несколько окон, OutputChannel
│   ├── panel.ts              HTML панели — чистая функция без vscode: CSP с nonce, без innerHTML, разбор сообщений вебвью
│   ├── pin.ts                PIN крупно (баннер CLI и панель)
│   ├── config.ts             порт, хост, каталог состояния (~/.config/kilo-remote), аргументы, LAN-адреса
│   ├── discover.ts           обнаружение `kilo serve` через /proc: cmdline, exe, environ, fd/*, /proc/net/tcp{,6}
│   ├── kiloClient.ts         клиент API Kilo: fetch с Basic-авторизацией, SSE-парсер, переподключение
│   ├── events.ts             event hub: upstream на экземпляр, раздача телефонам, bridge.ready/reconnected
│   ├── auth.ts               PIN → cookie, лимит попыток, сессионные токены (sha256-хэш), Cookie-хелперы
│   ├── server.ts             HTTP-сервер моста: маршруты /api/*, статика, CSP, CSRF-защита
│   └── probe.ts              read-only зонд живого сервера: `probeAll(seconds, log)`; CLI-вход — под guard argv[1]
├── dist/                     сборка расширения (в .gitignore): extension.js — ESM-бандл esbuild + sourcemap
├── scripts/                  smoke-проверка бандла под Node: vscode-mock.mjs, vscode-mock-loader.mjs, smoke-extension.mjs
├── public/                мобильная страница: ванильный ES-модуль, без innerHTML
│   ├── index.html         оболочка; CSP сервера запрещает инлайн-скрипты и style-атрибуты
│   ├── app.js             PIN, список (`#/`), сессия (`#/s?dir=&id=`), новая сессия (`#/new`); EventSource
│   ├── notify.js          уведомления: тост, aria-live, Notification API, трекер переходов статусов
│   ├── style.css          тёмная/светлая тема через prefers-color-scheme
│   ├── manifest.webmanifest, icon.svg
└── test/
    ├── discover.test.ts      фикстуры /proc в tmpfs: parseCmdline, isKiloServe, parseEnviron, socketInode, listenPorts
    ├── auth.test.ts          PIN, verifyPin, rate limiter, session store, cookies
    ├── config.test.ts        аргументы, LAN-адреса, каталог состояния
    ├── kiloClient.test.ts    фейковый сервер node:http: parseSessions, parseStatuses, parsePending, buildSessionRows, SSE-парсер
    ├── notify.test.ts        трекер переходов статусов (`createStatusTracker`, `projectOf` из public/notify.js)
    ├── server.test.ts        фейковый сервер fakeKilo.ts: маршруты, авторизация, ошибки, SSE-раздача, два экземпляра
    ├── bridge.test.ts        startBridge целиком: порт, PIN, сессии переживают перезапуск, EADDRINUSE, сброс, остановка
    ├── panel.test.ts         HTML панели: CSP/nonce, экранирование, кнопки по статусу, parsePanelMessage
    ├── pin.test.ts           bigPin
    └── fakeKilo.ts           фейковый `kilo serve`: HTTP + SSE на loopback, произвольные ответы
```

## 3. Команды

| Команда | Что делает |
|---------|-----------|
| `npm start` | CLI: запустить мост (`node src/main.ts`); PIN печатается крупно в терминал |
| `npm start -- --reset` | Удалить все сессионные токены телефонов и выйти |
| `npm start -- --port 4190` | Другой порт (или переменная PORT, по умолчанию 4180) |
| `npm start -- --host 0.0.0.0` | Адрес привязки (или HOST, по умолчанию 0.0.0.0) |
| `npm run probe` | Read-only зонд живого сервера (формы ответов, 10 сек событий) |
| `npm run probe -- 3` | Слушать события 3 секунды |
| `npm test` | `node --test test/*.test.ts` |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` (devDependencies: `typescript` ≥ 5.8, `@types/node`, `@types/vscode`) |
| `npm run build` | esbuild: `src/extension.ts` → `dist/extension.js` (ESM, `external:vscode`, target node20) |
| `npm run smoke` | Собранный бандл под Node с моком `vscode` (`scripts/`): активация, автозапуск, страница, панель, старт/стоп, deactivate |
| `npm run vsix` | `build` + `vsce package` → `kilo-remote-<версия>.vsix`; установка: `code --install-extension <файл>` или «Install from VSIX…» |

Зависимости — только devDependencies (сборка расширения, проверка типов, упаковка); рантайм — без зависимостей: в VSIX `node_modules` не попадает, esbuild втягивает весь TypeScript в один файл. Перед выдачей VSIX: `npm run typecheck && npm test && npm run build && npm run smoke && npm run vsix` (последовательно, не параллельно).

## 4. Правила кода

- **erasable TypeScript only**: без `enum`, без parameter properties, без namespaces.
- **imports**: `import type` для типов; расширения `.ts` во всех импортах.
- **стиль**: 2 пробела, точки с запятой, одинарные кавычки.
- **запрещено**: `any`, `!`, `@ts-ignore`.
- **strict mode**: `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
- **документация**: doc-комментарии на русском у экспортируемых сущностей.
- **обработка ошибок**: сервисы возвращают `{ ok: false, error }`, а не бросают исключения.
- **`/proc` parsing**: чистые функции, проверяются на фикстурах в `test/`.
- **новые маршруты сервера**: начинать с теста в `test/server.test.ts` используя `test/fakeKilo.ts`.
- **формы запросов к Kilo** (`src/kiloClient.ts`, `src/server.ts`) сверены с бандлом расширения и живым сервером: промпт `{ parts: [{ type: "text", text }] }`; ответ на разрешение — всегда `/permission/{id}/reply` с `{ reply, interactive: true, message? }` (включая `reject`); ответ на вопрос — `/question/{id}/reply` с `answers: string[][]` (массив массивов — по одному на вопрос). Не менять на «очевидные» формы без проверки: сервер отвергает строки вместо массивов.
- **долгие ходы агента**: `POST /session/{id}/message` отвечает только после всего хода; мост ждёт `PROMPT_WAIT_MS` (20 с) и отвечает `202 { pending: true }`, ход продолжается в фоне. Таймер ожидания очищается (`clearTimeout`), иначе он держит event loop лишние 20 секунд.
- **статика**: в `public/` ни один файл не использует `innerHTML`.
- **несколько окон VS Code**: экземпляр = процесс `kilo serve` (pid:port), ключ для API — каталог. Серверу ходят только в его собственный (`byDirectory`), события экземпляра несут его `dir`. Смена набора upstream'ов — событие `bridge.removed`/`bridge.ready`, страница перечитывает список экземпляров.
- **уведомления о завершении** — на странице, в `public/notify.js`: оба экрана после каждого перечитывания вызывают `trackSessions(dir, rows)`; трекер сравнивает статусы и уведомляет о `→ idle` и `→ waiting` (первое наблюдение — базовая линия). Состояние одно на страницу, DOM внутри функций — модуль импортируется в `test/notify.test.ts` под Node (для этого `allowJs`; типы — JSDoc). Устаревшие ответы (перекрытые новым запросом) в экраны не попадают — иначе завершение показывается дважды.
- **секреты**: `KILO_SERVER_PASSWORD`, PIN и токены никогда не логируются (PIN показывается в баннере, панели, статус-баре и уведомлении, но не в OutputChannel).
- **расширение (`src/extension.ts`)**: сервер работает в extension host — обработчики `process.on` здесь не регистрируются, ошибки запуска приходят `{ ok: false, error }` из `startBridge` (код `EADDRINUSE` → статус «порт занят», не ошибка). Один сервер на компьютер: окно, занявшее порт, его держит; остальные при `autoStart` проверяют порт каждые 10 с и подхватывают сервер после исчезновения владельца; явная остановка командой пишет `~/.config/kilo-remote/stopped.json` (свежая метка запрещает автозапуск в других окнах), `deactivate` метку не ставит. Изменение `port`/`host` — перезапуск на лету.
- **панель (`src/panel.ts`)** — чистая функция без импорта `vscode` (проверяется под Node): инлайн-скрипт и стили только с nonce, без `innerHTML`, все тексты через `escapeHtml`; в `PanelState` нет пароля и pid экземпляров. Из вебвью принимаются только команды из `PANEL_COMMANDS`, а адреса и PIN сверяются с показанными — `openExternal`/буфер обмена по чужому тексту не вызываются.
- **бандл**: ESM (`"type": "module"`, esbuild `--format=esm --external:vscode`), поэтому VS Code ≥ 1.94; `engines.vscode` — не ниже версии `@types/vscode` и требования Kilo Code; `extensionKind: ["workspace"]` — расширение работает на той же стороне, что и `kilo serve` (в Remote-окне — на удалённой). Статика — `context.asAbsolutePath('public')`, `public/` и `dist/` — единственное, что входит в VSIX (`.vscodeignore`). `src/probe.ts` импортируется расширением: CLI-вход — под guard `process.argv[1] === fileURLToPath(import.meta.url)`, логика — `probeAll(seconds, log)`.
- **после обновления Kilo**: запустить `npm run probe` (или команду «Kilo Remote: Зонд живого сервера Kilo») и при расхождении поправить типы в `src/kiloClient.ts`.

## 5. Вне рамок

API сервера внутренний, зависит от версии Kilo. Сессия, созданная с телефона, может не открыться вкладкой в панели VS Code. Пока сессия `busy`, поле ввода заблокирована. Дельты токенов (`*.delta`) мост не передаёт. Только живые экземпляры — история закрытых окон вне рамок. Два окна с одним и тем же каталогом не различаются (используется первый сервер). Системные уведомления телефона — только по HTTPS (Notification API не работает на `http://<IP>`); по HTTP — тосты на странице. Нет выбора модели/агента, вложений, диффов, нескольких пользователей, HTTPS. Расширение: только Linux (`/proc`), без marketplace-публикации (VSIX ставится локально), без QR-кода и выбора окна-владельца.
