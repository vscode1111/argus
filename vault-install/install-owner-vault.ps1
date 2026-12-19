param(
  [Parameter(Mandatory)][string]$Source,
  [Parameter(Mandatory)][string]$Destination,
  [Parameter(Mandatory)][string]$OwnerHome,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($owner.Value, 'S-1-5-18', 'S-1-5-32-544')
# Write data/attributes, delete (including children), change permissions, take ownership,
# and the two generic access bits that imply these rights.
$unsafe = 0x500D0156

function Assert-Protected($Item, [switch]$ReplacementOnly) {
  if ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Vault path contains a reparse point: $($Item.FullName)" }
  $acl = Get-Acl -LiteralPath $Item.FullName
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $descriptor.DiscretionaryAcl) { throw "Vault path has no discretionary ACL: $($Item.FullName)" }
  $owners = $trusted
  if ($ReplacementOnly) {
    # Windows servicing can own a system ancestor. It is outside the executable copy.
    $owners += 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
  }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $owners) {
    throw "Unexpected owner on vault path: $($Item.FullName)"
  }
  $mask = if ($ReplacementOnly) { 0x100D0040 } else { $unsafe }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $owners -and ($rule.FileSystemRights -band $mask)) {
      throw "Untrusted write or replacement rights on vault path: $($Item.FullName)"
    }
  }
}

$homePath = (Get-Item -LiteralPath $OwnerHome).FullName
function Assert-ProtectedTree([string]$Folder) {
  $prefix = $homePath.TrimEnd('\') + '\'
  if ($Folder -ne $homePath -and !$Folder.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Vault installer and destination must be inside the owner profile'
  }
  $aboveHome = $false
  for ($ancestor = Get-Item -LiteralPath $Folder; $ancestor; $ancestor = $ancestor.Parent) {
    Assert-Protected $ancestor -ReplacementOnly:$aboveHome
    if ($ancestor.FullName -eq $homePath) { $aboveHome = $true }
  }
}
$target = [IO.Path]::GetFullPath($Destination)
Assert-ProtectedTree ([IO.Path]::GetDirectoryName($target))
Assert-ProtectedTree $PSScriptRoot
$manifestPath = Join-Path $PSScriptRoot 'manifest.json'
Assert-Protected (Get-Item -LiteralPath $PSCommandPath)
Assert-Protected (Get-Item -LiteralPath $manifestPath)
$hashes = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
foreach ($row in (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json)) {
  if ($row.name -cnotmatch '^[a-z0-9_-]+\.(js|js\.map|d\.ts)$' -or $row.sha256 -cnotmatch '^[A-F0-9]{64}$') {
    throw 'Unexpected entry in the shipped Vault manifest'
  }
  $hashes.Add($row.name, $row.sha256)
}
if (!$hashes.ContainsKey('index.js')) { throw 'Vault entry index.js is missing from the shipped manifest' }
$sourceRoot = Get-Item -LiteralPath $Source
$files = @(Get-ChildItem -LiteralPath $sourceRoot.FullName -Force)
if (!$sourceRoot.PSIsContainer -or ($sourceRoot.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$files.Count) {
  throw 'Expected a flat Vault distribution'
}
if ($files.Count -ne $hashes.Count) { throw 'Vault source file set differs from the shipped manifest' }
foreach ($file in $files) {
  if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$hashes.ContainsKey($file.Name)) {
    throw 'Vault source file set differs from the shipped manifest'
  }
  if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -cne $hashes[$file.Name]) {
    throw "Vault source hash differs from the shipped manifest: $($file.Name)"
  }
}
# The approved distribution has flat CommonJS runtime files and only Node built-ins
# or relative sibling imports. Refuse unknown dependency shapes before copying.
$builtin = @('fs', 'path', 'crypto', 'child_process')
foreach ($file in $files | Where-Object Extension -eq '.js') {
  $code = [IO.File]::ReadAllText($file.FullName)
  $calls = [regex]::Matches($code, '\brequire\s*\(')
  $imports = [regex]::Matches($code, '\brequire\s*\(\s*["'']([^"'']+)["'']\s*\)')
  if ($calls.Count -ne $imports.Count -or $code -match '\bimport\s*\(') { throw 'Review changed Vault runtime dependency syntax' }
  foreach ($import in $imports) {
    $name = $import.Groups[1].Value
    if ($name -in $builtin) { continue }
    if ($name -notmatch '^\./[a-zA-Z0-9_-]+(?:\.js)?$') { throw 'Vault runtime dependency leaves the distribution' }
    $dependency = $name.Substring(2)
    if (!$dependency.EndsWith('.js')) { $dependency += '.js' }
    if (!$hashes.ContainsKey($dependency)) { throw 'Vault runtime dependency is missing' }
  }
}

if (!(Test-Path -LiteralPath $target)) {
  if ($VerifyOnly) { throw 'Owner Vault copy is missing' }
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetOwner($owner)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in $trusted) {
    $identity = [Security.Principal.SecurityIdentifier]::new($sid)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  [void][IO.Directory]::CreateDirectory($target, $acl)
}
$destinationItem = Get-Item -LiteralPath $target
Assert-Protected $destinationItem
if (!$destinationItem.PSIsContainer) { throw 'Owner Vault destination must be a folder' }
foreach ($file in Get-ChildItem -LiteralPath $target -Force) {
  Assert-Protected $file
  if ($file.PSIsContainer -or !$hashes.ContainsKey($file.Name)) { throw 'Unexpected entry in owner Vault copy' }
}
foreach ($file in $files) {
  $copy = Join-Path $target $file.Name
  if (!(Test-Path -LiteralPath $copy) -and !$VerifyOnly) { [IO.File]::Copy($file.FullName, $copy, $false) }
  Assert-Protected (Get-Item -LiteralPath $copy)
  if ((Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash -cne $hashes[$file.Name]) {
    throw "Owner Vault hash mismatch: $($file.Name)"
  }
}
'Owner Vault ACL and SHA-256 checks passed'
