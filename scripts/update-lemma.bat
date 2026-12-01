@echo off
setlocal
cd /d "%~dp0.."

echo [1/4] Checking build-time Python dependency...
python -m pip install -r scripts\lemma-requirements.txt
if errorlevel 1 exit /b 1

echo [2/4] Verifying hash-locked data sources...
python scripts\update_lemma_sources.py %*
if errorlevel 1 exit /b 1

echo [3/4] Building, regressing and validating staged lemma tables...
python scripts\build_lemma_dict.py --publish
if errorlevel 1 exit /b 1

echo [4/4] Building the XPI and running TypeScript checks...
call npm run build
if errorlevel 1 exit /b 1

echo Lemma tables and XPI updated successfully.
endlocal
