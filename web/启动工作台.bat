@echo off
chcp 65001 >nul
title 跨境侵权排查工作台 (LinkFox SIF)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo ============================================================
  echo   未检测到 Node.js，请先安装后再运行本工具！
  echo   官方下载地址：https://nodejs.org/
  echo   安装完成后重新双击本文件即可。
  echo ============================================================
  pause
  exit /b 1
)

echo 正在启动本地侵权排查工作台（网页版）...
echo 启动成功后请保持本窗口开启（关闭窗口即停止服务）。
start "" "http://127.0.0.1:3456"
node workbench\server.js
pause
