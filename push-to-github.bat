@echo off
title Push Barangay Pagawan System to GitHub
cd /d "%~dp0"

echo ============================================================
echo   Barangay Pagawan Budget System - Push to GitHub
echo ============================================================
echo.
echo Make sure you already created an empty repository on GitHub:
echo   https://github.com/new
echo.
for /f "delims=" %%i in ('git remote get-url origin 2^>nul') do set CURRENT_ORIGIN=%%i

if not "%CURRENT_ORIGIN%"=="" (
    echo Current configured remote: %CURRENT_ORIGIN%
    set /p REPO_URL=Press Enter to use this URL, or paste a new GitHub URL: 
) else (
    set /p REPO_URL=Paste your GitHub Repository URL (e.g. https://github.com/username/repo.git): 
)

if "%REPO_URL%"=="" set REPO_URL=%CURRENT_ORIGIN%

if "%REPO_URL%"=="" (
    echo.
    echo No URL entered. Cancelled.
    pause
    exit /b 1
)

git branch -M main
git remote remove origin >nul 2>&1
git remote add origin "%REPO_URL%"

echo.
echo Staging any latest changes...
git add .
git diff --cached --quiet || git commit -m "Update Barangay Pagawan Budget Allocation and Monitoring System"

echo.
echo Pushing to GitHub (sign in via browser popup if asked)...
git push -u origin main

if %errorlevel% equ 0 (
    echo.
    echo ============================================================
    echo   SUCCESS! Your project is now on GitHub!
    echo   %REPO_URL%
    echo ============================================================
) else (
    echo.
    echo Push failed. Make sure the repository URL is correct and you signed in to GitHub.
)
echo.
pause
