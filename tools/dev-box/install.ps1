# Keeps start.mjs running on this Dev Box while this user is signed in. Run it again after moving this folder. README.md says how to stop it.
$ErrorActionPreference = "Stop"
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$PSScriptRoot\start.mjs`"" -WorkingDirectory $PSScriptRoot
# It ends whenever Desk or its config changes, so it is started again every minute unless it still runs.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName dev-box-work -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName dev-box-work
