# Подпись APFK.exe

Неподписанный exe работает, но Windows SmartScreen показывает предупреждение
«Windows защитила ваш компьютер», а антивирусы и корпоративные политики могут
блокировать запуск. Подпись подтверждает издателя и снимает часть этих проблем.

## Что нужно купить или получить

1. **Сертификат подписи кода (code signing certificate).**
   - **OV (Organization Validation)** — примерно 200–400 USD в год. Проверяют
     организацию или ИП, домен, телефон. Репутация в SmartScreen набирается
     постепенно.
   - **EV (Extended Validation)** — примерно 300–700 USD в год. Более строгая
     проверка, часто даёт репутацию SmartScreen быстрее. Обычно требует
     юридическое лицо.
   - **Облачная подпись** — Azure Trusted Signing (около 10 USD в месяц,
     требуется организация с историей 3+ года и доступная страна), SSL.com
     eSigner, Certum Cloud, DigiCert KeyLocker. Удобно для CI.
   - **Self-signed** — только для тестов. Публично не доверяется, SmartScreen
     не обходит.

2. **Аппаратный ключ или облачный HSM.** С июня 2023 года CA/Browser Forum
   требует хранить закрытый ключ OV/EV-сертификата на FIPS 140-2 Level 2
   устройстве: USB-токен (SafeNet, YubiKey PIV и т.п.) или облачный HSM.
   Экспорт ключа в обычный PFX у публичных CA больше не выдаётся.

3. **Проверка личности.** Паспорт/реквизиты компании, подтверждение телефона и
   адреса, иногда D-U-N-S номер. Для ИП и физлиц набор зависит от CA.

4. **signtool.exe** из Windows SDK (или CLI облачного сервиса подписи).

5. **RFC 3161 timestamp-сервер.** Например, `http://timestamp.digicert.com`
   или `http://timestamp.sectigo.com`. Без метки времени подпись перестанет
   считаться действительной после истечения сертификата.

## Порядок действий

1. Собрать exe:

   ```bat
   npm run pack
   ```

   `scripts/build-portable.js` уже вшивает иконку и версию в `APFK.exe`.
   Подписывать нужно **после** этой операции: любое изменение файла ломает
   подпись.

2. Подписать сертификатом из хранилища (USB-токен):

   ```bat
   signtool sign /sha1 <THUMBPRINT> /s My /fd SHA256 ^
     /tr http://timestamp.digicert.com /td SHA256 ^
     dist\APFK-win32-x64\APFK.exe
   ```

   Где `<THUMBPRINT>` — отпечаток сертификата:

   ```powershell
   Get-ChildItem Cert:\CurrentUser\My | Format-Table Subject, Thumbprint
   ```

3. Проверить подпись:

   ```bat
   signtool verify /pa /v dist\APFK-win32-x64\APFK.exe
   ```

   Или в PowerShell:

   ```powershell
   Get-AuthenticodeSignature .\dist\APFK-win32-x64\APFK.exe | Format-List
   ```

4. Подписывать каждый релиз и все распространяемые exe/dll. Если будет
   установщик — подписать и его.

## Вариант с облачной подписью

Для Azure Trusted Signing используйте `trusted-signing-cli` или `signtool` с
dlib/metadata. Пример с CLI:

```bat
trusted-signing-cli -e https://weu.codesigning.azure.net ^
  -a <ACCOUNT> -c <CERT-PROFILE> -d APFK ^
  dist\APFK-win32-x64\APFK.exe
```

Точные параметры зависят от провайдера. Для CI храните учётные данные в
секретах, а не в репозитории.

## Важные детали

- **EV не гарантирует мгновенную репутацию навсегда.** SmartScreen учитывает
  возраст сертификата и статистику загрузок.
- **Не переподписывайте уже подписанный exe** без необходимости: каждая
  операция меняет файл.
- **Timestamp обязателен.** Без него подпись живёт ровно до окончания срока
  сертификата.
- **Проверяйте цепочку** на чистой машине: Windows 10/11 без установленных
  корпоративных корней.
- **Стоимость и условия меняются.** Перед покупкой сверьте требования CA и
  доступность Azure Trusted Signing для вашей страны.
- Для внутреннего тестирования можно сделать self-signed сертификат:

  ```powershell
  New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=APFK Test" `
    -CertStoreLocation Cert:\CurrentUser\My
  ```

  Такой exe будет доверять только машина, куда вручную импортирован корень.

## Что это даёт APFK

- Нормальное имя издателя в UAC и свойствах файла.
- Меньше ложных срабатываний SmartScreen и антивирусов.
- Возможность распространять сборку через сайт/магазин без «неизвестного
  издателя».
- TUN-хелпер и установщик в будущем тоже нужно подписывать.
