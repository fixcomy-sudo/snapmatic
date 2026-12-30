# Snapmatic

Snapmatic — соцсеть без серверов: профили, публикации, лайки и комментарии — события Nostr, фото — в самих событиях, видео — в WebTorrent.

В этом публичном репозитории — только собранный сайт приложения и публичные данные для него:

- `docs/` — сайт для GitHub Pages: https://fixcomy-sudo.github.io/snapmatic/
- Зеркало сайта для сетей, где GitHub Pages недоступен (например, в России): https://cdn.jsdelivr.net/gh/fixcomy-sudo/snapmatic@main/docs/pulse-shell.svg — откройте ссылку, Service Worker зеркала отдаст приложение как обычный сайт (файлы зеркала обновляются после публикации автоматически).
- `docs/updates.json` — публичный манифест обновлений Snapmatic (версия и ссылки на APK/IPA/сайт)
- `docs/downloads/` — файлы обновлений: APK, неподписанный IPA и `SHA256SUMS.txt`
- `verified.json` — публичные списки ключей: оранжевые галочки Snapmatic, отдельные помидоры и глобальный список банов

Исходный код приложения приватный и в этом репозитории не публикуется.

## Правовые документы

- Политика конфиденциальности: https://fixcomy-sudo.github.io/snapmatic/privacy.html
- Условия использования: https://fixcomy-sudo.github.io/snapmatic/terms.html
- Правила сообщества: https://fixcomy-sudo.github.io/snapmatic/terms.html#rules
- Защита детей (CSAE): https://fixcomy-sudo.github.io/snapmatic/child-safety.html
- Удаление аккаунта и данных: https://fixcomy-sudo.github.io/snapmatic/delete-account.html
- Поддержка: https://github.com/fixcomy-sudo/snapmatic/issues

## Безопасность

В репозитории нет секретов и приватных ключей: `docs/vaults.json` содержит только зашифрованные паролем строки `ncryptsec` (NIP-49), `verified.json` — публичные ключи. APK в `docs/downloads/` подписан ключом release-сборки Snapmatic; IPA в `docs/downloads/` не подписан (для установки на iPhone его нужно подписать сертификатом Apple).
