@echo off
title Barangay Pagawan Budget System (Hotspot / Local Wi-Fi)
cd /d "%~dp0backend"
echo ============================================================
echo   Barangay Pagawan Budget Allocation ^& Monitoring System
echo   Starting Local / Mobile Hotspot Server (Port 5000)
echo ============================================================
echo.
node src/index.js
if %errorlevel% neq 0 (
    echo.
    echo Server stopped or encountered an error. Press any key to close...
    pause >nul
)
