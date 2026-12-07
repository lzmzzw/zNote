$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$destination = Join-Path $root 'resources/licenses'
[System.IO.Directory]::CreateDirectory($destination) | Out-Null
Push-Location $root
try {
  $appVersion = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  if (-not $appVersion) { throw '无法从 package.json 读取版本号' }

  $npmPackages = [System.Collections.Generic.List[object]]::new()
  $npmJson = & pnpm licenses list --prod --json 2>$null
  if ($LASTEXITCODE -eq 0 -and $npmJson) {
    $npmData = ($npmJson -join "`n") | ConvertFrom-Json
    foreach ($license in $npmData.PSObject.Properties) {
      foreach ($p in $license.Value) {
        $npmPackages.Add([pscustomobject]@{kind='npm';name=$p.name;version=$p.version;license=$license.Name;directory=$p.path;repository=$p.repository})
      }
    }
  } else {
    # pnpm 全局 store 索引缺失时，直接按 pnpm-lock.yaml 的非 dev:true 条目读取已安装的 node_modules/.pnpm。
    $nodeScript = @'
const fs = require('node:fs');
const path = require('node:path');
const lines = fs.readFileSync('pnpm-lock.yaml', 'utf8').split(/\r?\n/);
const startIdx = lines.findIndex((line) => line === 'packages:');
if (startIdx < 0) throw new Error('Missing packages section in pnpm-lock.yaml');

const entries = [];
let current = null;
for (let i = startIdx + 1; i < lines.length; i++) {
  const line = lines[i];
  if (line && !line.startsWith(' ')) break;
  const header = /^  '?\/((?:@[^/\s']+\/)?[^@\s']+)@([^(\s':]+)(?:\([^']*\))?'?:$/.exec(line);
  if (header) {
    current = { name: header[1], version: header[2], devOnly: false, optional: false };
    entries.push(current);
  } else if (current) {
    if (/^    dev:\s*true\b/.test(line)) current.devOnly = true;
    if (/^    optional:\s*true\b/.test(line)) current.optional = true;
  }
}

const pnpmRoot = path.join('node_modules', '.pnpm');
const pnpmDirs = fs.readdirSync(pnpmRoot);
const seen = new Map();
for (const entry of entries) {
  if (entry.devOnly) continue;
  const key = `${entry.name}@${entry.version}`;
  if (seen.has(key)) continue;
  const dirKey = `${entry.name.replace('/', '+')}@${entry.version}`;
  const matchDir = pnpmDirs.find((d) => d === dirKey || d.startsWith(`${dirKey}_`));
  if (!matchDir) {
    if (entry.optional) continue;
    throw new Error(`Missing installed package directory for ${key}`);
  }
  const pkgDir = path.resolve(pnpmRoot, matchDir, 'node_modules', ...entry.name.split('/'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const license = typeof pkgJson.license === 'string'
    ? pkgJson.license
    : (pkgJson.license && pkgJson.license.type) || (Array.isArray(pkgJson.licenses) ? pkgJson.licenses.map((l) => l.type || l).join(' OR ') : 'Unknown');
  const repo = typeof pkgJson.repository === 'string'
    ? pkgJson.repository
    : (pkgJson.repository && pkgJson.repository.url) || '';
  seen.set(key, { kind: 'npm', name: entry.name, version: entry.version, license, directory: pkgDir, repository: repo });
}
process.stdout.write(JSON.stringify([...seen.values()]));
'@
    $fallbackJson = $nodeScript | & node -
    if ($LASTEXITCODE -ne 0) { throw 'npm license collection failed' }
    foreach ($p in (($fallbackJson -join "`n") | ConvertFrom-Json)) {
      $npmPackages.Add($p)
    }
  }

  $cargoJson = & cargo metadata --locked --format-version 1 --manifest-path src-tauri/Cargo.toml
  if ($LASTEXITCODE -ne 0) { throw 'cargo metadata failed' }
  $cargoData = ($cargoJson -join "`n") | ConvertFrom-Json

  # 清理历史遗留许可文件，仅保留 README.txt，防止旧版本依赖许可滞留安装包。
  Get-ChildItem -LiteralPath $destination -File | Where-Object { $_.Name -ne 'README.txt' } | Remove-Item -Force
  $notices = [System.Collections.Generic.List[string]]::new()
  $notices.Add("zNote $appVersion — 第三方依赖声明`n`n本文件由 scripts/collect-licenses.ps1 根据已安装的锁定依赖生成。许可原文在 licenses 目录。Rust 列表含构建和目标平台依赖；并非每项均进入当前目标二进制。`n")
  $packages = [System.Collections.Generic.List[object]]::new()
  foreach ($p in $npmPackages) { $packages.Add($p) }
  foreach ($p in $cargoData.packages) {
    if ($p.name -eq 'znote') { continue }
    $packages.Add([pscustomobject]@{kind='cargo';name=$p.name;version=$p.version;license=$p.license;directory=(Split-Path $p.manifest_path);repository=$p.repository})
  }
  $copied = 0
  foreach ($p in ($packages | Sort-Object kind,name,version -Unique)) {
    $slug = "$($p.kind)-$($p.name)-$($p.version)" -replace '[^a-zA-Z0-9._-]', '_'
    $notices.Add("$($p.kind) $($p.name) $($p.version) | $($p.license) | $($p.repository)".TrimEnd())
    if (-not $p.directory -or -not (Test-Path -LiteralPath $p.directory)) { throw "Missing package directory: $slug" }
    $files = Get-ChildItem -LiteralPath $p.directory -File | Where-Object {
      $_.Name -match '^(LICENSE|LICENCE|COPYING|NOTICE|UNLICENSE)(?:$|[._-])' -and $_.Extension -notin @('.js', '.mjs', '.cjs')
    }
    foreach ($file in $files) {
      Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $destination "$slug-$($file.Name)") -Force
      $copied++
    }
    if (-not $files) { $notices.Add('  该发布包根目录未包含单独许可文件，请参见上游仓库与包元数据。') }
  }
  Copy-Item -LiteralPath (Join-Path $root 'src/assets/NotoSansSC-OFL.txt') -Destination (Join-Path $destination 'font-NotoSansSC-OFL.txt') -Force
  $notices.Add('font Noto Sans SC | OFL-1.1 | https://github.com/google/fonts/tree/main/ofl/notosanssc')
  [System.IO.File]::WriteAllLines((Join-Path $root 'THIRD_PARTY_NOTICES.txt'), $notices, [System.Text.UTF8Encoding]::new($false))
  Write-Output "Collected $copied license files for $($packages.Count) dependency records."
} finally { Pop-Location }
