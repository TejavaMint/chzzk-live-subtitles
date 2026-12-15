@echo off
setlocal
cd /d "%~dp0"
set "MANIFEST_PATH=%~dp0native_host_manifest.json"
set "HOST_BAT=%~dp0native_host.bat"
set "HOST_BAT_JSON=%HOST_BAT:\=\\%"
set "HOST_NAME=com.chzzk.live_subtitles"

> "%MANIFEST_PATH%" echo {
>> "%MANIFEST_PATH%" echo   "name": "%HOST_NAME%",
>> "%MANIFEST_PATH%" echo   "description": "Chzzk Live Subtitles Local Server Launcher",
>> "%MANIFEST_PATH%" echo   "path": "%HOST_BAT_JSON%",
>> "%MANIFEST_PATH%" echo   "type": "stdio",
>> "%MANIFEST_PATH%" echo   "allowed_origins": [
>> "%MANIFEST_PATH%" echo     "chrome-extension://dfdjadcmbjllnhealejifeoikikncnih/"
>> "%MANIFEST_PATH%" echo   ]
>> "%MANIFEST_PATH%" echo }

echo Registering Native Messaging Host for Chrome / Edge / Brave...
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%MANIFEST_PATH%" /f
reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%MANIFEST_PATH%" /f
reg add "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%MANIFEST_PATH%" /f

echo.
echo Done! Auto-start host registered at:
echo %MANIFEST_PATH%
if /i "%~1" NEQ "--silent" pause
