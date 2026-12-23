# realapi

![realapi: настоящий API, а не тот, что помнит ИИ](docs/cover.svg)

**ИИ-ассистент помнит библиотеку такой, какой она была в обучающих данных. А в проекте стоит другая версия.**

[English version](README.md)

Как правильно: `z.string().email()` или `z.email()`? Зависит от того, что лежит в `node_modules`:

```console
$ realapi show zod ZodString.email
zod 4.6.7 (npm), read from its own types
folder: node_modules/zod

DEPRECATED
email(params?: string | core.$ZodCheckEmailParams): this
    v4/classic/schemas.d.cts:114

@deprecated Use `z.email()` instead.
```

А вот проект, где ещё zod 3, и код, который мог бы написать ассистент:

```console
$ realapi check app.ts
app.ts:1:17  axios does not export "isAxiosErorr" (installed: axios 1.21.1). Similar: isAxiosError, AxiosError, Axios
app.ts:4:33  "z" from zod has no "email" (installed: zod 3.25.76)
app.ts:5:33  "axios" from axios has no "fetch" (installed: axios 1.21.1). Similar: axios.patch
3 problems in 1 file; 6 names looked up.
```

realapi читает файлы установленных пакетов npm и Python: описания типов, стабы, а если типов нет, то исходный код. Пакеты никогда не импортируются и не запускаются, сеть не нужна, зависимостей нет.

## Подключить к ассистенту (MCP)

```bash
claude mcp add realapi -- npx -y github:cacawaca/realapi mcp
```

Для других клиентов: команда `npx`, аргументы `-y github:cacawaca/realapi mcp`, запуск из папки проекта (или добавьте `--dir <папка>`). Инструментов три, вместе они занимают около 460 токенов контекста (оценка: байты / 4):

| Инструмент | Что получает ассистент |
| :- | :- |
| `show_api` | точная сигнатура, перегрузки, документация, пометка «устарело», члены класса, файл и строка; либо NOT FOUND и похожие имена |
| `find_api` | экспорты и методы классов по словам или полный список экспортов |
| `check_imports` | имена в файле (или в ещё не сохранённом коде), которых нет в установленных пакетах |

## Из командной строки

```bash
npx github:cacawaca/realapi list zod                      # все экспорты
npx github:cacawaca/realapi show axios default.get        # можно Class.member и namespace.name
npx github:cacawaca/realapi search discord.js "slash command name"
npx github:cacawaca/realapi check src                     # код выхода 1, если что-то выдумано
npx github:cacawaca/realapi show py:requests Session.get  # Python; py: нужен, только если такое имя есть и в npm
```

| Параметр | Действие |
| :- | :- |
| `--dir <папка>` | искать пакеты от этой папки |
| `--lang js`, `--lang py` | только npm или только Python |
| `--python <exe>` | взять этот Python и его пакеты (по умолчанию `.venv`, `venv`, `VIRTUAL_ENV`, затем Python из PATH) |
| `--all` | `list`: сигнатуры для всего |
| `--verbose` | `check`: показать и то, что решить не удалось |
| `--json` | вывод для программ |

Коды выхода: 0 — всё в порядке, 1 — не найдено или есть проблемы, 2 — неверный вызов. Комментарий `realapi: ignore` отключает проверку строки. Из JavaScript: `import { list, show, search, checkSource } from 'realapi'`.

Нужен Node.js 20 или новее, для пакетов Python ещё и Python 3.9 или новее.

## Если не знает, так и говорит

Неверная сигнатура хуже, чем никакой. Сигнатуры копируются из файла, а не собираются заново. Если что-то проследить нельзя (пакет не установлен, `Pick<...>`, экспорты вычисляются при запуске, модуль Python скомпилирован), ответ будет UNKNOWN с причиной и файлом, а не NOT FOUND. `check` и `show` ищут имена одним и тем же кодом, и каждое имя, которое посчитал `check`, либо найдено, либо попало в отчёт, либо показано с `--verbose` как неопределённое.

## Ограничения

- `check` смотрит на импорты и на `имя.член` сразу после импортированного имени. Типы он не выводит, поэтому `z.string().emial()` или неверный аргумент пропустит. **Если проект на TypeScript, `tsc --noEmit` найдёт больше, для Python — pyright или mypy.** `check` пригодится для обычного JavaScript, Python без аннотаций, отдельных фрагментов и быстрых ответов.
- Если имя импорта объявлено в файле ещё раз, обращения к его членам не проверяются.
- Операторы над типами (`Pick`, `Omit`, отображаемые и условные типы) показываются как написаны, без вычисления.
- Код Python под `if sys.platform` и `if sys.version_info` оценивается для этого компьютера и для Python проекта. Имя под любым другим условием, например `if hasattr(os, "fork")`, получает ответ UNKNOWN, но сигнатура показывается.
- Пакет не проверяется, если в проекте есть код Python с таким же именем; `--verbose` перечисляет такие имена.
- Для JavaScript без типов видны только имена параметров. Атрибуты Python, созданные через `setattr`, не видны.
- Не поддерживаются Yarn Plug'n'Play, код внутри `.vue` и `.svelte`, пакеты Python в zip.

## Как проверено

При разработке результат сравнивался с компилятором TypeScript на 541 точке входа установленных пакетов (zod, hono, discord.js, lodash, React, SDK Azure и OpenTelemetry и другие). Из 26 251 экспортируемого имени найдено 26 013, остальные 238 относятся к спискам, которые realapi сам пометил как неполные. Имён, которых компилятор не знает, не было. Из 8639 классов и интерфейсов у 8161 состав совпал полностью, 460 помечены как неполные, а 18 отличались без предупреждения, в основном потому, что ключи там заданы значениями enum.

Ещё `check` запускался на опубликованном коде, где выдуманных имён быть не должно. Примерно в 5500 файлах JavaScript (22 500 имён) он не сообщает ни о чём, а 159 имён называет неопределёнными. В 12 пакетах Python (43 000 имён) неопределённых 3416, в основном из скомпилированных модулей, а сообщений 10, и каждого из этих имён действительно нет. Например, в reportlab до сих пор есть `from string import letters`, хотя Python 3 это имя убрал.

Сигнатуры Python сверяются с `inspect` только для стандартной библиотеки: для других пакетов такая проверка означала бы их запуск.

```bash
npm test
```

## Похожие инструменты

Полная проверка типов: `tsc`, pyright. Навигация по своему коду: MCP поверх языкового сервера, например [Serena](https://github.com/oraios/serena). Руководства и примеры, а не сигнатуры: серверы документации, например [Context7](https://github.com/upstash/context7). Пакеты, которые ещё не установлены: [pkg-api-mcp](https://github.com/Anicodeth/pkg-api-mcp) читает типы из CDN. Проверка вызовов Python с импортом пакета: [ghostcall](https://github.com/linosorice/ghostcall). Для .NET: HandMirror.

## Лицензия

<!-- family -->
## Другие инструменты

Маленькие, без зависимостей, каждый делает одно дело.

| | |
| :- | :- |
| **Экономия токенов** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Дизайн** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Безопасность** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Код и агенты** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [diffdesk](https://github.com/cacawaca/diffdesk) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Разработка ИИ-приложений** | [anytoken](https://github.com/cacawaca/anytoken) · [fakellm](https://github.com/cacawaca/fakellm) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Тексты и данные** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

MIT
