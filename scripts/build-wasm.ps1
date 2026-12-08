[CmdletBinding()]
param(
    [string]$SdkRoot = (Join-Path $env:USERPROFILE '.dsh/toolchains/emsdk'),
    [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'
$env:EMSDK_QUIET = '1'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SdkRoot = [IO.Path]::GetFullPath($SdkRoot)
$Emcc = Join-Path $SdkRoot 'upstream/emscripten/emcc.exe'
if (-not (Test-Path -LiteralPath $Emcc)) { throw 'Run scripts/setup-web-toolchain.ps1 first.' }
. (Join-Path $SdkRoot 'emsdk_env.ps1') | Out-Null
if (-not $OutDir) { $OutDir = Join-Path $RepoRoot 'apps/web/public/wasm' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
$RepoPrefix = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if (-not $OutDir.StartsWith($RepoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'OutDir must be a child directory of this repository.'
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$CoreRoot = Join-Path $RepoRoot 'packages/core'
$CoreRelative = @(Get-Content -LiteralPath (Join-Path $CoreRoot 'sources.txt') -Encoding utf8)
if ($CoreRelative.Count -ne 23 -or @($CoreRelative | Select-Object -Unique).Count -ne 23) {
    throw 'Expected the shared 23-file C/AI source list.'
}
$Core = @($CoreRelative | ForEach-Object {
    if ($_ -notmatch '^(core|ai)/[A-Za-z0-9_]+\.c$') { throw "Invalid core source: $_" }
    Join-Path $CoreRoot $_
})
$Bridge = Join-Path $RepoRoot 'packages/wasm/demo_bridge.c'
$Output = Join-Path $OutDir 'demo-core.mjs'
$Arguments = @('-std=c11', '-O2', '-ffp-contract=off', '-Wall', '-Wextra', '--no-entry', '-I', (Join-Path $CoreRoot 'core'),
    '-I', (Join-Path $CoreRoot 'ai')) + $Core + @($Bridge, '-lm', '-o', $Output,
    '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sENVIRONMENT=web,node', '-sFILESYSTEM=0',
    '-sALLOW_MEMORY_GROWTH=1', '-sSTACK_SIZE=1048576', '-sINITIAL_MEMORY=16777216',
    '-sMAXIMUM_MEMORY=67108864',
    "-sEXPORTED_FUNCTIONS=['_demo_reset','_demo_reset_sized','_demo_step','_demo_step_aim','_demo_preview','_demo_preview_size','_demo_snapshot','_demo_snapshot_size','_demo_dispose','_demo_ext_version','_demo_ext_setup_clear','_demo_ext_setup_param','_demo_ext_setup_version','_demo_ext_setup_flags','_demo_ext_param_count','_demo_ext_param_key','_demo_ext_param_info','_demo_ext_model_buffer','_demo_ext_model_commit','_demo_ext_model_clear','_demo_ext_model_hash','_demo_ext_input','_demo_ext_step_ai','_demo_ext_last_input','_demo_ext_last_input_size','_demo_ext_state','_demo_ext_state_size','_demo_ext_setup_boss_tuning','_demo_ext_setup_boss_tuning_field','_demo_ext_boss_tuning_get','_demo_ext_boss_tuned','_demo_ext_boss_preset_count','_demo_ext_boss_preset_name']",
    "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']")
& $Emcc @Arguments
if ($LASTEXITCODE -ne 0) { throw 'Wasm core compilation failed.' }
if (-not (Test-Path -LiteralPath $Output) -or -not (Test-Path -LiteralPath (Join-Path $OutDir 'demo-core.wasm'))) {
    throw 'The expected mjs/wasm pair was not produced.'
}
& $Emcc --version
Write-Host "Built $Output (same core/ai sources as native)."
