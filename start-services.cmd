@echo off
rem Idempotent start of the Remote Control Bridge single service (interactive / Startup use).
rem For agent-sandbox starts use the WMI pattern in SKILL.md (direct children die with the shell).
rem Set NODE_EXE to your standalone Node.js >= 20 binary, or rely on `node` from PATH.
set "NODE_EXE=%SystemDrive%\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
cd /d "%~dp0"
"%NODE_EXE%" node\manage-services-node.mjs start Server --data-dir "%~dp0node-data"
