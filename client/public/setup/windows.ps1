# Sets this Windows PC up as a server of the deck. The deck runs in WSL's Ubuntu, where Claude's sessions have the PC's GPU. In PowerShell:
#   $env:DECK_HUB='https://your-hub'; irm https://your-hub/setup/windows.ps1 | iex
# It can be run again at any time. It needs no administrator.
& {
  $ErrorActionPreference = 'Stop'
  if (-not $env:DECK_HUB) { throw 'Which hub? Copy the whole command from Add a server in the deck: it begins with $env:DECK_HUB=' }
  $hub = $env:DECK_HUB.TrimEnd('/')
  $env:WSL_UTF8 = '1'

  function Say([string]$t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }

  # Adds a key to a section of a file like .wslconfig. What is there already stays as it is.
  function Add-IniKey([string[]]$lines, [string]$section, [string]$key, [string]$value) {
    $out = [System.Collections.Generic.List[string]]::new()
    $at = -1; $in = $false
    foreach ($l in $lines) {
      if ($l -match '^\s*\[(.+?)\]\s*$') { $in = ($Matches[1] -eq $section); $out.Add($l); if ($in -and $at -lt 0) { $at = $out.Count }; continue }
      if ($in -and $l -match ('^\s*' + [regex]::Escape($key) + '\s*=')) { return , $lines }
      $out.Add($l)
    }
    if ($at -ge 0) { $out.Insert($at, "$key=$value") }
    else { if ($out.Count -and $out[$out.Count - 1].Trim()) { $out.Add('') }; $out.Add("[$section]"); $out.Add("$key=$value") }
    return , $out.ToArray()
  }

  Say 'Ubuntu in WSL'
  $names = @()
  try { $names = @(wsl.exe --list --quiet 2>$null | ForEach-Object { "$_".Replace([string][char]0, '').Trim() } | Where-Object { $_ }) } catch { }
  $distro = if ($env:DECK_DISTRO) { $env:DECK_DISTRO } else { $names | Where-Object { $_ -like 'Ubuntu*' } | Select-Object -First 1 }
  if (-not $distro -or $names -notcontains $distro) {
    Write-Host 'There is no Ubuntu yet. Run this, restart Windows if it asks for it, open Ubuntu once and make your user there. Then run this setup again:'
    Write-Host '  wsl --install -d Ubuntu' -ForegroundColor Yellow
    return
  }
  Write-Host "using $distro"

  Say 'WSL stays on'
  # WSL ends a distribution that nothing on Windows uses, and what runs in it as a service does not count.
  $file = Join-Path $env:USERPROFILE '.wslconfig'
  $before = @(if (Test-Path -LiteralPath $file) { [System.IO.File]::ReadAllLines($file) }) # as UTF-8, which Get-Content in 5.1 does not do
  $after = Add-IniKey $before 'wsl2' 'vmIdleTimeout' '-1'
  $after = Add-IniKey $after 'general' 'instanceIdleTimeout' '-1'
  if (($before -join "`n") -ne ($after -join "`n")) {
    if ((Test-Path -LiteralPath $file) -and -not (Test-Path -LiteralPath "$file.before-deck")) { Copy-Item -LiteralPath $file -Destination "$file.before-deck" }
    [System.IO.File]::WriteAllLines($file, [string[]]$after)
    Write-Host "written: $file"
    $a = Read-Host 'WSL has to be restarted for that, which ends what runs in it now. Do it? [Y/n]'
    if ($a -notmatch '^\s*[nN]') { wsl.exe --shutdown; Start-Sleep -Seconds 2 } else { Write-Host 'Later then: wsl --shutdown' }
  } else { Write-Host 'set already' }

  # And it is started with Windows, when you sign in: a process that does nothing holds it.
  $holdArgs = "--headless wsl.exe -d $distro --exec /bin/sleep infinity"
  Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'Deck' -Value "conhost.exe $holdArgs"
  $held = Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*-d $distro --exec /bin/sleep infinity*" }
  if (-not $held) { Start-Process -FilePath 'conhost.exe' -ArgumentList $holdArgs -WindowStyle Hidden }
  Write-Host 'starts when you sign in to Windows (Run key: Deck)'

  $s = Read-Host 'A PC that sleeps is gone from the deck. Never sleep while plugged in? [y/N]'
  if ($s -match '^\s*[yY]') { powercfg.exe /change standby-timeout-ac 0; Write-Host 'done' }

  Say 'The deck, in Ubuntu'
  $sh = "$(Invoke-RestMethod -UseBasicParsing "$hub/setup/wsl.sh")".Replace("`r", '')
  if (-not $sh.StartsWith('#!')) { throw "$hub/setup/wsl.sh is not the script" }
  $tmp = Join-Path $env:LOCALAPPDATA 'deck-wsl.sh'
  [System.IO.File]::WriteAllText($tmp, $sh)
  wsl.exe -d $distro --cd $env:LOCALAPPDATA -- bash deck-wsl.sh $hub "$env:DECK_CODE" # WSL finds the folder itself, whatever letters are in its name
  if ($LASTEXITCODE -ne 0) { Write-Host ''; Write-Host 'Not finished. What to do is above; then run this setup again.' -ForegroundColor Yellow }
  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
}
