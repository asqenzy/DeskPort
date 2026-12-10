#requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'Эта диагностика предназначена для Windows.'
}

Write-Output 'DeskPort — диагностика Windows'
try {
    $systemInfo = Get-CimInstance -ClassName Win32_OperatingSystem
    Write-Output ("Система: {0}, {1}, сборка {2}" -f $systemInfo.Caption, $systemInfo.OSArchitecture, $systemInfo.BuildNumber)
    foreach ($board in Get-CimInstance -ClassName Win32_BaseBoard) {
        Write-Output ("Плата: {0} {1}" -f $board.Manufacturer, $board.Product)
    }
    foreach ($cpu in Get-CimInstance -ClassName Win32_Processor) {
        Write-Output ("Процессор: {0}" -f $cpu.Name.Trim())
    }
    foreach ($gpu in Get-CimInstance -ClassName Win32_VideoController) {
        Write-Output ("Видеоадаптер: {0}" -f $gpu.Name)
    }
    $bytes = (Get-CimInstance -ClassName Win32_ComputerSystem).TotalPhysicalMemory
    Write-Output ("ОЗУ, доступная системе: {0:N1} ГиБ" -f ($bytes / 1GB))
} catch {
    Write-Output 'Часть сведений об оборудовании недоступна через CIM.'
}

try {
    $wired = @(Get-NetAdapter -Physical | Where-Object {
        [string]$_.PhysicalMediaType -eq '802.3' -or [string]$_.MediaType -eq '802.3'
    })
    Write-Output ("Обнаружено физических Ethernet-адаптеров: {0}" -f $wired.Count)
    $wakeArmed = @(& powercfg.exe /devicequery wake_armed 2>$null)
    $canReadWakeList = $LASTEXITCODE -eq 0
    $number = 0
    foreach ($adapter in $wired) {
        $number++
        Write-Output ("Ethernet {0}: {1}, скорость {2}" -f $number, $adapter.Status, $adapter.LinkSpeed)
        if ($canReadWakeList) {
            # powercfg uses friendly device names; alternate/numbered driver names may differ.
            if ($wakeArmed -contains $adapter.InterfaceDescription) {
                Write-Output '  Список wake_armed: найдено совпадение с этим адаптером.'
            } else {
                Write-Output '  Список wake_armed: точного совпадения имени драйвера нет.'
            }
        } else {
            Write-Output '  Список wake_armed недоступен.'
        }
        try {
            $properties = Get-NetAdapterAdvancedProperty -Name ([WildcardPattern]::Escape($adapter.Name)) -AllProperties
            $magic = $properties | Where-Object { $_.RegistryKeyword -eq '*WakeOnMagicPacket' } | Select-Object -First 1
            switch ([string]$magic.RegistryValue) {
                '1' { Write-Output '  Wake on Magic Packet в драйвере: включено.' }
                '0' { Write-Output '  Wake on Magic Packet в драйвере: выключено.' }
                default { Write-Output '  Драйвер не сообщил стандартный флаг Wake on Magic Packet.' }
            }
        } catch {
            Write-Output '  Расширенные свойства драйвера недоступны.'
        }
    }
} catch {
    Write-Output 'Windows не предоставила сведения о физических сетевых адаптерах.'
}

try {
    $modes = @(& powercfg.exe /a 2>$null)
    if ($LASTEXITCODE -eq 0) {
        Write-Output 'Режимы сна по данным powercfg /a:'
        $modes | ForEach-Object { Write-Output $_ }
    } else {
        Write-Output 'Список режимов сна недоступен.'
    }
} catch {
    Write-Output 'Список режимов сна недоступен.'
}

try {
    $listeners = @(Get-NetTCPConnection -State Listen)
    foreach ($portNumber in @(5900, 8787)) {
        $portSockets = @($listeners | Where-Object { $_.LocalPort -eq $portNumber })
        if (-not $portSockets.Count) {
            Write-Output ("TCP {0}: нет слушателя." -f $portNumber)
            continue
        }
        $outside = @($portSockets | Where-Object {
            $ip = [System.Net.IPAddress]::Parse($_.LocalAddress)
            if ($ip.IsIPv4MappedToIPv6) { $ip = $ip.MapToIPv4() }
            -not [System.Net.IPAddress]::IsLoopback($ip)
        })
        if ($outside.Count) {
            Write-Output ("TCP {0}: есть привязка вне loopback. Проверьте ограничения входящего доступа." -f $portNumber)
        } else {
            Write-Output ("TCP {0}: слушатель только на loopback." -f $portNumber)
        }
    }
} catch {
    Write-Output 'Windows не предоставила список слушающих TCP-портов.'
}

try {
    $udpPort = 5900
    $udpSockets = @(Get-NetUDPEndpoint | Where-Object { $_.LocalPort -eq $udpPort })
    if (!$udpSockets.Count) {
        Write-Output "UDP ${udpPort}: нет привязки."
    }
    foreach ($socket in $udpSockets) {
        $ip = [System.Net.IPAddress]::Parse($socket.LocalAddress)
        if ($ip.IsIPv4MappedToIPv6) { $ip = $ip.MapToIPv4() }
        $owner = Get-Process -Id $socket.OwningProcess -ErrorAction SilentlyContinue
        $scope = if ([System.Net.IPAddress]::IsLoopback($ip)) { 'loopback' } else { 'вне loopback' }
        $component = if ($owner -and $owner.ProcessName -eq 'winvnc') { 'winvnc.exe' } else { 'другой или неизвестный процесс' }
        Write-Output ("UDP {0}: {1}; владелец: {2} (PID {3})." -f $udpPort, $scope, $component, $socket.OwningProcess)
    }
} catch {
    Write-Output 'Windows не предоставила сведения об UDP-порте 5900.'
}
