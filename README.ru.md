# ![LabStock](public/img/labstock.png) LabStock

**Система учёта лабораторного инвентаря для самостоятельного размещения.**

[![Build](https://github.com/neightgar/labstock/actions/workflows/docker.yml/badge.svg)](https://github.com/neightgar/labstock/actions/workflows/docker.yml)
[![Image](https://ghcr.io/neightgar/labstock:latest)](https://github.com/neightgar/labstock/pkgs/container/labstock)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## Возможности

- **Реактивы, расходники, оборудование** — полноценный учёт с фильтрами, пагинацией, импортом/экспортом XLSX
- **Мягкое удаление и корзина** — записи никогда не теряются, пока вы не решите
- **Протоколы (SOP)** — богатый текстовый редактор Quill с историей версий
- **Список заказов** — статусы «Актуальный/Получен», номер счёта с прикреплёнными PDF (общий файл — одна копия), поиск и выгрузка в Excel
- **Рабочие пространства (Workspace)** — изоляция данных между группами; администратор видит всё, пользователи — своё пространство
- **Роли** — администратор и обычный пользователь
- **Полнотекстовый поиск** — глобальный FTS5 поиск по всем сущностям
- **QR-коды** — генерация и скачивание QR-кодов для карточек оборудования
- **Telegram-бот** — команды `/low`, `/expiring`, `/search`, `/orders`, ежедневные push-уведомления
- **REST API** — полноценный CRUD API со Swagger UI по адресу `/api/v1/docs`
- **Двуязычный интерфейс** — русский и английский, переключается для каждого пользователя
- **Автоматическое резервное копирование** — ежедневные WAL-безопасные снимки SQLite с проверкой изменений и ротацией за 7 дней

---

## Стек технологий

| Уровень | Технология |
|---------|------------|
| Среда выполнения | Node.js 20+ (в Docker-образе Node.js 22) |
| Web-фреймворк | Express |
| База данных | SQLite (WAL mode) |
| ORM | Prisma |
| Шаблоны | EJS |
| Редактор | Quill |
| Аутентификация | bcrypt + express-session |
| Excel | exceljs |
| Планировщик | node-cron |
| Контейнеризация | Docker (мультиарх: amd64 / arm64) |

---

## Структура проекта

```
src/
├── app.js            Express-приложение: цепочка middleware, роуты, обработчик ошибок
├── server.js         запуск: cron-задачи, FTS5, Telegram-бот, graceful shutdown
├── i18n.js           переводы RU/EN на основе cookie
├── jobs/             бэкапы, уведомления по запасам, проверка обновлений
├── middleware/       сессионная и API-key аутентификация, аудит, locals, CSRF
├── routes/           страницы + REST API v1
├── services/         бизнес-логика (CRUD, поиск, импорт/экспорт, Telegram)
├── utils/            Prisma-клиент, FTS5, обёртка роутера, загрузки
└── locales/          ru.json / en.json

views/                EJS-шаблоны: layouts, partials, страницы сущностей
public/               CSS, клиентский JS, изображения
prisma/               schema.prisma + SQL-миграции
```

---

## Быстрая установка

```bash
curl -fsSL https://raw.githubusercontent.com/neightgar/labstock/main/install.sh | bash
```

Поддерживает Linux (Ubuntu/Debian) и Synology NAS.
Автоматически определяет платформу и выбирает Docker или bare metal установку.

---

## Установка

### Вариант А — Docker (рекомендуется)

**Шаг 1 — Создать директории**

```bash
# Обычный сервер
mkdir -p /opt/labstock/{data,uploads,backups}
cd /opt/labstock

# Synology NAS
mkdir -p /volume1/docker/labstock/{data,uploads,backups}
cd /volume1/docker/labstock
```

**Шаг 2 — Создать `docker-compose.yml`**

```yaml
services:
  labstock:
    image: ghcr.io/neightgar/labstock:latest
    container_name: labstock

    restart: unless-stopped

    ports:
      - "3120:3000"

    volumes:
      - /volume1/docker/labstock/data:/app/data
      - /volume1/docker/labstock/uploads:/app/uploads
      - /volume1/docker/labstock/backups:/app/backups

    environment:
      NODE_ENV: production
      PORT: 3000

      DATABASE_URL: file:/app/data/labstock.db

      UPLOAD_DIR: /app/uploads
      BACKUP_DIR: /app/backups

      SESSION_SECRET: change-this-to-a-long-random-value
      SESSION_COOKIE_SECURE: "false"
      SESSION_COOKIE_SAMESITE: lax

      TRUST_PROXY: "true"

      PUID: 1000
      PGID: 1000

    healthcheck:
      test: ["CMD", "wget", "--spider", "-q", "http://localhost:3000/health"]
      interval: 30s
      timeout: 10s
      retries: 5
      start_period: 40s
```

Для обычного Linux-сервера замените `/volume1/docker/labstock/...` на `/opt/labstock/...` или локальные относительные пути вроде `./data`.

Не добавляйте свой `command` для миграций или прав доступа. EntryPoint Docker-образа сам создаёт директории с правами на запись и выполняет `prisma migrate deploy` при каждом запуске.

**Шаг 3 — Запустить**

```bash
docker compose up -d
```

**Шаг 4 — Открыть** `http://localhost:3120`

При первом запуске откроется Setup Wizard для создания учётной записи администратора.

#### Synology NAS (Container Manager)

1. Открыть **Container Manager → Projects → Create**
2. Загрузить или вставить `docker-compose.yml`
3. Запустить проект

Обновление образа:

```bash
docker compose pull && docker compose up -d
```

---

### Вариант Б — Ручная установка

**Требования:** Node.js 20+ (Docker-образ собирается на Node.js 22), Git

```bash
# 1. Клонировать репозиторий
git clone https://github.com/neightgar/labstock.git
cd labstock

# 2. Установить зависимости
npm install

# При смене мажорной версии Node.js один раз пересоберите нативные модули:
# npm rebuild better-sqlite3

# 3. Настроить окружение
cp .env.example .env
# Отредактировать .env — как минимум задать SESSION_SECRET

# 4. Применить миграции БД
npm run db:migrate

# 5а. Режим разработки (авторестарт)
npm run dev

# 5б. Production через PM2
npm install -g pm2
pm2 start src/server.js --name labstock
pm2 save && pm2 startup
```

Открыть `http://localhost:3000`

---

## Конфигурация

Все настройки задаются через переменные окружения (`.env`):

| Переменная | Описание | Пример |
|------------|----------|--------|
| `NODE_ENV` | Окружение | `production` |
| `DATABASE_URL` | Путь к файлу SQLite | `file:/app/data/labstock.db` |
| `SESSION_SECRET` | Секрет подписи сессии (обязательно) | случайная строка 32 символа |
| `PORT` | Порт сервера (опционально) | `3000` |
| `BACKUP_DIR` | Директория бэкапов (опционально) | `./backups` |
| `UPLOAD_DIR` | Директория загрузок (опционально) | `./uploads` |
| `SESSION_COOKIE_SECURE` | Secure cookies: `false` для прямого HTTP, `auto`/`true` за HTTPS reverse proxy | `false` |
| `SESSION_COOKIE_SAMESITE` | SameSite-политика cookie сессии | `lax` |
| `TRUST_PROXY` | Доверять заголовкам reverse proxy | `true` |
| `SESSION_DB_PATH` | Файл хранилища сессий (опционально, по умолчанию рядом с БД) | `/app/data/sessions.db` |
| `CSRF_PROTECT` | Проверка Origin/Referer для изменяющих запросов; `false` отключает | `true` |
| `DOCKER_IMAGE` / `DOCKER_TAG` | Образ, который отслеживает ежедневная проверка обновлений | `ghcr.io/neightgar/labstock` / `latest` |
| `UPDATE_CHECK_INTERVAL` | Cron-выражение проверки обновлений | `0 6 * * *` |
| `PUID` / `PGID` | UID/GID для владельца файлов в bind mounts | `1000` |

> **Telegram Bot** настраивается через панель администратора `/admin` — переменные окружения не нужны.

---

## Резервное копирование

- Каждый день в 02:00 (время сервера) в `BACKUP_DIR` создаётся согласованный снимок через online backup API SQLite, поэтому данные из `-wal`-файла тоже попадают в копию.
- Файлы называются `labstock-ГГГГ-ММ-ДД.db`; новая копия создаётся только при реальном изменении содержимого БД.
- Хранятся 7 последних бэкапов, более старые удаляются автоматически.
- Восстановление: остановить контейнер, скопировать нужный `labstock-*.db` поверх `data/labstock.db`, удалить `labstock.db-wal` и `labstock.db-shm`, запустить контейнер снова.

---

## Обновления

- Раз в сутки (`UPDATE_CHECK_INTERVAL`, по умолчанию `0 6 * * *`) и один раз при старте приложение сравнивает дайджест опубликованного образа в GHCR с последним известным и проверяет наличие более нового релизного тега репозитория.
- Результат виден в **/admin → Обновления**: версия приложения, `образ:тег`, последний релиз, дайджест образа, время последней проверки и кнопка **«Проверить сейчас»**. Изменения также пишутся в лог контейнера.
- Чтобы обновить образ: `docker compose pull && docker compose up -d` (либо Container Manager → проект → Обновить). Можно включить Watchtower, раскомментировав блок в `docker-compose.yml`.
- Контейнер не обновляет сам себя: он работает под непривилегированным пользователем без доступа к Docker-сокету.
- Сравнение версий использует `version` из `package.json` и git-теги вида `v1.2.0`, поэтому при выпуске релиза поднимайте версию.
- Проверка на GitHub идёт через анонимный API (60 запросов в час на IP). Если в статусе появилась ошибка 403, задайте `GITHUB_TOKEN` (токен только на чтение), чтобы поднять лимит.

---

## Первый запуск

1. Открыть `http://your-host:3120`
2. **Setup Wizard** — создать учётную запись администратора
3. Перейти в `/admin` → создать рабочие пространства и пользователей
4. Перейти в `/admin` → настроить Telegram Bot (опционально)

---

## REST API

- **Swagger UI:** `http://your-host/api/v1/docs` (`/api/docs` перенаправляет туда)
- **Аутентификация:** заголовок `X-API-Key`
- **API Key:** сгенерировать в профиле `/profile`

Все эндпоинты поддерживают фильтрацию, сортировку и пагинацию. Полная схема — в Swagger.

---

## Telegram Bot

1. Создать бота через [@BotFather](https://t.me/BotFather) и скопировать токен
2. Вставить токен в `/admin` → раздел Telegram Bot, включить бота и сохранить
3. Там же задать расписание ежедневных уведомлений (cron, по умолчанию `0 9 * * *`)
4. Каждый пользователь привязывает аккаунт безопасно: **/profile → «Уведомления Telegram» → «Получить код привязки»**, затем отправляет боту `/link КОД` (код одноразовый, действует 15 минут). Отвязать — `/unlink` или в админке

В той же карточке профиля настраиваются персональные уведомления (запасы ниже минимума, истекающие сроки, просроченные поставки) и тихие часы. В админке видны привязанные аккаунты, есть тестовое сообщение и перезапуск бота.

Если задан `APP_URL`, ответы бота и ежедневные дайджесты содержат прямые ссылки на карточки в Web UI.

**Команды:**

| Команда | Описание |
|---------|----------|
| `/link <код>` | Привязать аккаунт по одноразовому коду из профиля |
| `/unlink` | Отвязать Telegram от аккаунта |
| `/low` | Позиции ниже минимального запаса |
| `/expiring` | Истекающие в течение 30 дней |
| `/search <запрос>` | Полнотекстовый поиск |
| `/find <запрос>` | Поиск по поставщику, кат. номеру, счёту или модели |
| `/orders` | Актуальные заказы с количеством и поставщиком |
| `/stats` | Сводка по складу |
| `/edit` | Изменить количество реактива или расходника |
| `/help` | Список команд |

---

## Лицензия

[MIT](LICENSE)
