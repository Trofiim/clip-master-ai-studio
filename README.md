# ClipMaster AI Studio — Supadata transcript integration

В этой версии обработчик YouTube обновлён:

- Сначала проверяются InnerTube-клиенты iOS, Android и WEB (по очереди), а не только HTML-страница YouTube.
- Если InnerTube не вернул дорожки, выполняется резервная проверка страницы просмотра и embed-страницы.
- Выбирается русская дорожка, если она есть; иначе английская, дорожка по умолчанию или первая доступная. Поддерживаются и автоматически созданные субтитры.
- Загрузка текста пробуется в форматах JSON3, SRV3 и исходном формате.
- Из субтитров сохраняются реальные временные отметки. AI получает текст с таймкодами и предлагает интервалы клипов на их основе.
- Ошибки отличают отсутствие дорожки от случая, когда YouTube видит дорожку, но не отдаёт её текст.
- Для API-функции задан предел выполнения 60 секунд.
- Добавлен Supadata как основной провайдер получения транскрипта: он отдаёт сегменты с временными отметками и не зависит от прямого запроса к YouTube с IP-адреса Vercel.

## Установка

1. Распакуйте архив.
2. В GitHub откройте репозиторий `clip-master-ai-studio`.
3. Через **Add file → Upload files** загрузите содержимое архива в корень репозитория и подтвердите замену совпадающих файлов.
4. Нажмите **Commit changes**. Vercel запустит новую сборку.
5. В Vercel → Settings → Environment Variables добавьте `SUPADATA_API_KEY` со значением API-ключа Supadata для Production (и Preview, если используете preview-деплои). Существующий `OPENAI_API_KEY` оставьте без изменений.
6. Сохраните переменную и выполните Redeploy последнего Production-деплоя.

## Важно о доступе YouTube

Предпочтительный способ получения транскрипта — сторонний API Supadata по ключу `SUPADATA_API_KEY`. По документации Supadata поддерживает готовые субтитры с сегментами и таймкодами. По умолчанию используется `mode=native`, чтобы не запускать платную AI-расшифровку автоматически. При необходимости можно установить `SUPADATA_MODE=auto`; в этом режиме поставщик может создавать транскрипт и взимать дополнительные кредиты. Переменная `SUPADATA_API_KEY` обязательна: без неё API возвращает понятную ошибку конфигурации. В коде сохранены старые прямые методы YouTube как резервные функции для диагностики, но рабочий маршрут анализа требует Supadata. Доступ к закрытым, возрастным или географически ограниченным видео не обходится.

## Что реализовано и что пока нет

- Реализован анализ текста доступных субтитров с временными отметками.
- Таймкоды предложенных клипов опираются на временные отметки дорожки, но их всё равно стоит проверить перед монтажом.
- Скачивание самого видеопотока, монтаж/кодирование клипов, автоматическое кадрирование 9:16, встраивание субтитров в изображение и автопубликация пока не реализованы.
- `OPENAI_API_KEY` храните только в Vercel Environment Variables. Не публикуйте его в GitHub и не отправляйте в чаты.

## Переменные окружения

- `OPENAI_API_KEY` — обязательный секрет OpenAI.
- `SUPADATA_API_KEY` — обязательный секрет Supadata для получения субтитров. Бесплатный тариф поставщика включает 100 запросов в месяц по опубликованной документации; лимиты и цены могут меняться.
- `SUPADATA_MODE` — необязательный режим `native` (по умолчанию, только готовые субтитры) или `auto` (поставщик может создавать расшифровку, если дорожки нет; это расходует дополнительные кредиты).
- `OPENAI_MODEL` — необязательная модель, по умолчанию `gpt-4o-mini`.
- `YT_ANDROID_CLIENT_VERSION`, `YT_IOS_CLIENT_VERSION`, `YT_WEB_CLIENT_VERSION` — необязательные версии клиентов для InnerTube; значения по умолчанию указаны в API route и могут устареть.


## Cloud workflow implementation

See [CLOUD_PIPELINE.md](./CLOUD_PIPELINE.md) for the architecture, current implementation status, required environment variables, and the next media-processing and publishing stages. The current website saves analyzed YouTube timestamp selections to each signed-in user's Supabase account. MP4 rendering and automatic publication are not yet implemented.


## Free AI analysis queue

Clip selection uses the AI Horde public text-generation queue by default; no OpenAI API key is required. The anonymous queue is shared, so jobs may wait or be rejected when it is busy. An optional private AI Horde key can be supplied as `AI_HORDE_API_KEY` in Vercel Environment Variables.
