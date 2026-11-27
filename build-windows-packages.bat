@echo off
chcp 65001 >nul
title ساخت پکیج‌های جداگانه سرور و کلاینت آرکا (Electron + Tauri + PostgreSQL)
color 0B
cls

echo ==============================================================================
echo   ساخت پکیج‌های ویندوز آرکا:
echo   1) نسخه سرور (با نصب خودکار PostgreSQL + شیر شبکه محلی)
echo   2) نسخه کلاینت (سبک - بدون دیتابیس و بدون PostgreSQL)
echo ==============================================================================
echo.

echo [1/5] دریافت و آماده‌سازی فایل‌های اجرایی PostgreSQL ویندوز جهت نصب آفلاین در پکیج سرور...
call node scripts/prepare-postgres-win.mjs
if %errorlevel% neq 0 (
    echo [!] هشدار: دانلود باینری آفلاین PostgreSQL انجام نشد؛ هنگام نصب روی سرور، setup-postgres.ps1 به صورت خودکار آن را دریافت و نصب می‌کند.
)

echo.
echo [2/5] ساخت نسخه وب و فرانت‌اند (npm run build)...
call npm run build
if %errorlevel% neq 0 (
    color 0C
    echo [خطا] ساخت فرانت‌اند ناموفق بود.
    pause
    exit /b 1
)

echo.
echo [3/5] ساخت نسخه سرور الکترون (Electron Server + PostgreSQL)...
call npm run build:electron-server

echo.
echo [4/5] ساخت نسخه کلاینت الکترون (Electron Client بدون PostgreSQL)...
call npm run build:electron-client

echo.
echo [5/5] بررسی ابزار Rust برای ساخت نسخه‌های سرور و کلاینت تائوری (Tauri)...
where cargo >nul 2>nul
if %errorlevel% equ 0 (
    echo [*] ساخت Tauri Server (PostgreSQL + LAN Share)...
    call npm run build:tauri-server
    echo [*] ساخت Tauri Client (سبک)...
    call npm run build:tauri-client
) else (
    echo [i] ابزار Rust/Cargo نصب نیست؛ پکیج سرور پرتابل ویندوز (dist-windows-server) ساخته می‌شود...
    call npm run build:server-win
)

echo.
echo ==============================================================================
echo [✔] خروجی‌ها در مسیرهای زیر آماده شد:
echo     - Electron Server (با PostgreSQL): dist-electron-server\
echo     - Electron Client (بدون دیتابیس): dist-electron-client\
echo     - Tauri Server / Client (در صورت وجود Rust): src-tauri\target\release\bundle\nsis\
echo ==============================================================================
pause
