# Закреплённая версия harness

Зависимость `devcontour-harness` — точная версия из npm registry; она не
вкладывается в архив DevContour. `package-lock.json` фиксирует resolved и
integrity опубликованных байтов; при закреплении integrity сверена с
проверенным архивом. Смена версии — новый выпуск DevContour:
`node scripts/pin-harness.mjs <версия> --commit <SHA> --archive <архив>`.

| Версия         | Integrity опубликованного пакета                                                                  | Исходный commit harness                    |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 0.1.0-alpha.88 | `sha512-YJcX9fn9trtBxy3wwdoORKSeJBBcFsjI11jTqPEHJVO7pHVnW3VinTe8JEMB5JtR9k1qDWht5HBksTjEuR1xiQ==` | `458d5546ebaa8968719150732339574090169692` |
