@echo off
cd /d "%~dp0"
if not exist config.json copy config.example.json config.json >nul && echo config.json angelegt - bitte Server-IP und Token eintragen, dann erneut starten. && notepad config.json && exit /b
if not exist node_modules call npm install
call npm start
