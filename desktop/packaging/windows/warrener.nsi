; Warrener for Windows: Warrener Desktop + the wrn agent (Windows service "Warrener") + wintun.dll.
; Built by desktop/scripts/build-windows.sh:
;   makensis -DVERSION=1.2.3 -DVERSION4=1.2.3.0 -DARCH=amd64 -DSRC=<staging dir> -DOUTFILE=<setup.exe> warrener.nsi
; Silent install/uninstall: /S. The state (%ProgramData%\Warrener: device key, session) is kept on uninstall.

Unicode true
ManifestDPIAware true
ManifestSupportedOS Win10

!macro Require name
  !ifndef ${name}
    !error "pass -D${name}=… (see the header)"
  !endif
!macroend
!insertmacro Require VERSION
!insertmacro Require VERSION4
!insertmacro Require ARCH
!insertmacro Require SRC
!insertmacro Require OUTFILE

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "FileFunc.nsh"
!include "WinMessages.nsh"

!define PRODUCT "Warrener"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Warrener"
!define ENV_KEY "SYSTEM\CurrentControlSet\Control\Session Manager\Environment"
!define WEBVIEW2_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "${PRODUCT}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\${PRODUCT}"
InstallDirRegKey HKLM "Software\${PRODUCT}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "${PRODUCT} ${VERSION} (${ARCH})"

VIProductVersion "${VERSION4}"
VIFileVersion "${VERSION4}"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${PRODUCT} Setup"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${PRODUCT}"
VIAddVersionKey "LegalCopyright" "Apache License 2.0"

!define MUI_ICON "${SRC}\warrener.ico"
!define MUI_UNICON "${SRC}\warrener.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Start Warrener"
!define MUI_FINISHPAGE_RUN_FUNCTION StartDesktop

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${SRC}\LICENSE.txt"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "German"

Function .onInit
  SetRegView 64
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "${PRODUCT} needs Windows 10 or newer." /SD IDOK
    Abort
  ${EndIf}
  ; Wintun is a kernel driver: the installer must match the machine's native architecture.
  !if "${ARCH}" == "arm64"
    ${IfNot} ${IsNativeARM64}
      MessageBox MB_ICONSTOP "This installer is for Windows on ARM64. Use the amd64 installer on this PC." /SD IDOK
      Abort
    ${EndIf}
  !else
    ${IfNot} ${IsNativeAMD64}
      MessageBox MB_ICONSTOP "This installer is for 64-bit x86 Windows (amd64). Use the arm64 installer on this PC." /SD IDOK
      Abort
    ${EndIf}
  !endif
FunctionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

; The finish page runs elevated; start the app through Explorer so it runs as the signed-in user.
Function StartDesktop
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\Warrener.exe"'
FunctionEnd

; In-app updates run the installer as `setup.exe /S /RUN`: start Warrener again when done.
Function .onInstSuccess
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/RUN" $R1
  ${IfNot} ${Errors}
    Call StartDesktop
  ${EndIf}
FunctionEnd

!macro StopAll
  ; Warrener Desktop (any user) and the service hold files open during an upgrade or uninstall.
  nsExec::ExecToLog 'taskkill.exe /F /IM Warrener.exe'
  Pop $0
  ${If} ${FileExists} "$INSTDIR\wrn.exe"
    nsExec::ExecToLog '"$INSTDIR\wrn.exe" service stop'
    Pop $0
  ${EndIf}
!macroend

Function EnsureWebView2
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_GUID}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_GUID}" "pv"
  ${EndIf}
  ${If} $0 != ""
  ${AndIf} $0 != "0.0.0.0"
    Return
  ${EndIf}
  DetailPrint "Installing the Microsoft Edge WebView2 Runtime…"
  nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$ErrorActionPreference='Stop'; $$f=Join-Path $$env:TEMP 'MicrosoftEdgeWebview2Setup.exe'; Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $$f; $$p=Start-Process -FilePath $$f -ArgumentList '/silent','/install' -Wait -PassThru; Remove-Item $$f; exit $$p.ExitCode"`
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "Warrener Desktop needs the Microsoft Edge WebView2 Runtime, which could not be installed automatically. Please install it from https://developer.microsoft.com/microsoft-edge/webview2/" /SD IDOK
  ${EndIf}
FunctionEnd

Section "Warrener" SecMain
  SectionIn RO
  SetShellVarContext all
  SetOutPath "$INSTDIR"
  !insertmacro StopAll

  File "${SRC}\Warrener.exe"
  File "${SRC}\wrn.exe"
  File "${SRC}\wintun.dll"
  File "${SRC}\LICENSE.txt"
  File "${SRC}\wintun-LICENSE.txt"
  File "${SRC}\warrener.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; The agent: registers (or updates) and starts the service "Warrener" running as LocalSystem.
  DetailPrint "Installing the Warrener service…"
  nsExec::ExecToLog '"$INSTDIR\wrn.exe" service install'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "The Warrener service could not be installed (exit code $0). See %ProgramData%\Warrener\wrn.log." /SD IDOK
  ${EndIf}

  ; `wrn` on the PATH for terminals opened from now on (REG_EXPAND_SZ kept as it is).
  nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d='$INSTDIR'; $$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('${ENV_KEY}',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if (-not (($$p -split ';') -contains $$d)) { $$k.SetValue('Path', ($$p.TrimEnd(';') + ';' + $$d), [Microsoft.Win32.RegistryValueKind]::ExpandString) }"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  CreateShortcut "$SMPROGRAMS\Warrener.lnk" "$INSTDIR\Warrener.exe" "" "$INSTDIR\Warrener.exe" 0

  WriteRegStr HKLM "Software\${PRODUCT}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "${PRODUCT}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\Warrener.exe"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegStr HKLM "${UNINST_KEY}" "URLInfoAbout" "https://github.com/devpatf/warrener"
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${UNINST_KEY}" "EstimatedSize" "$0"

  Call EnsureWebView2
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  !insertmacro StopAll
  ; Removes the service; the tunnel and its DNS rules go down with it.
  nsExec::ExecToLog '"$INSTDIR\wrn.exe" service uninstall'
  Pop $0

  nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d='$INSTDIR'; $$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('${ENV_KEY}',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$n=(($$p -split ';') | Where-Object { $$_ -and ($$_ -ne $$d) }) -join ';'; if ($$n -ne $$p) { $$k.SetValue('Path', $$n, [Microsoft.Win32.RegistryValueKind]::ExpandString) }"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  ; "Start at login" of the user running the uninstaller (other users' entries point to a missing file).
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "warrener-desktop"

  Delete "$SMPROGRAMS\Warrener.lnk"
  Delete "$INSTDIR\Warrener.exe"
  Delete "$INSTDIR\wrn.exe"
  Delete "$INSTDIR\wintun.dll"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\wintun-LICENSE.txt"
  Delete "$INSTDIR\warrener.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKLM "${UNINST_KEY}"
  DeleteRegKey HKLM "Software\${PRODUCT}"
SectionEnd
