# Закреплённая версия harness

Зависимость `devcontour-harness` — точная версия из npm registry; она не
вкладывается в архив DevContour. `package-lock.json` фиксирует resolved и
integrity опубликованных байтов; при закреплении integrity сверена с
проверенным архивом. Смена версии — новый выпуск DevContour:
`node scripts/pin-harness.mjs <версия> --commit <SHA> --archive <архив>`.

**Ветка `feat/harness-a82`:** 0.1.0-alpha.82 ещё нет в npm, зависимость —
локальный архив (`file:../devcontour/.private/devcontour-harness-0.1.0-alpha.82.tgz`).
Integrity ниже — байты этого архива; после публикации закрепление
повторяет `scripts/pin-harness.mjs` с тем же архивом, и тест S3.1
(`tests/boundaries.test.ts`) снова проходит.

| Версия         | Integrity опубликованного пакета                                                                  | Исходный commit harness                    |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 0.1.0-alpha.82 | `sha512-erSHhc1d2p4MlfU1ZhrPlfZ597xD4cMh5lmioPJaWGXGGuIQAYx1pbVxFgDZyHiaYRonX++6SKr69ZOEFJgysQ==` | `15dad2de2442a70cba21454e042806c768c1e278` |
