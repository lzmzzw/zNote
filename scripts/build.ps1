param(
    [switch]$Local
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'msvc-environment.ps1')
Push-Location (Join-Path $PSScriptRoot '..')
$tempConfig = $null
try {
    if (-not $Local -and -not $env:TAURI_SIGNING_PRIVATE_KEY) {
        throw '正式发布构建需要设置 TAURI_SIGNING_PRIVATE_KEY；本地安装构建请加 -Local 参数。'
    }
    & pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw '依赖安装失败' }
    $buildArgs = @('tauri', 'build', '--bundles', 'nsis')
    if ($Local) {
        $tempConfig = Join-Path ([System.IO.Path]::GetTempPath()) ("znote-local-build-{0}.json" -f [guid]::NewGuid().ToString('N'))
        [System.IO.File]::WriteAllText($tempConfig, '{"bundle":{"createUpdaterArtifacts":false}}', [System.Text.UTF8Encoding]::new($false))
        $buildArgs += @('--config', $tempConfig)
    }
    & pnpm @buildArgs
    if ($LASTEXITCODE -ne 0) { throw '安装包构建失败' }
} finally {
    if ($tempConfig -and (Test-Path -LiteralPath $tempConfig)) {
        Remove-Item -LiteralPath $tempConfig -Force -ErrorAction SilentlyContinue
    }
    Pop-Location
}
