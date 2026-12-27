; Based on the installer template of @tauri-apps/cli 2.11.4 (crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi).
; Changed: the wizard pages are BenchCAT's own (see "Pages"), drawn by the installer-ui plug-in,
; and an existing installation is updated in place. Compare with upstream when updating the CLI.
Unicode true
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include LogicLib.nsh
!include WinMessages.nsh
!include nsDialogs.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "utils.nsh"
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define INSTALLERICON "{{installer_icon}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"

Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var WixMode
Var OldMainBinaryName
Var OldVersion ; version that is already installed, empty for a first install
Var Action ; 安装, 更新 or 重新安装, used in the page titles
Var DesktopShortcut
Var Finished

Name "${PRODUCTNAME}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"
!addplugindir /x86-unicode "${INSTALLER_UI_DIR}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION RestorePreviousInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

Icon "${INSTALLERICON}"
UninstallIcon "${INSTALLERICON}"
XPStyle on
; A skipped file would leave a broken installation that looks finished.
AllowSkipFiles off
ShowInstDetails nevershow
ShowUninstDetails nevershow
; No page names in the taskbar title
SubCaption 3 " "
SubCaption 4 " "
UninstallSubCaption 1 " "
UninstallSubCaption 2 " "

; Pages
;
; The controls are ordinary nsDialogs controls, so the installer still works if the plug-in fails to load.
; Positions are in pixels at 96 DPI; the plug-in scales them.

; Adds a text line to the page. ROLE: key, value, note, warn, hint
!macro UiText ROLE X Y W TEXT
  ${NSD_CreateLabel} ${X} ${Y} ${W} 20 "${TEXT}"
  Pop $0
  benchcat_ui::Place $0 ${ROLE} ${X} ${Y} ${W} 20
!macroend
!macro UiRow Y KEY VALUE
  !insertmacro UiText key 28 ${Y} 64 "${KEY}"
  !insertmacro UiText value 92 ${Y} 400 "${VALUE}"
!macroend

Page custom PageStart PageStartLeave
Page instfiles "" PageProgressShow
Page custom PageFinish PageFinishLeave
UninstPage custom un.PageStart un.PageStartLeave
UninstPage instfiles "" un.PageProgressShow
UninstPage custom un.PageFinish

!macro InitWindow
  InitPluginsDir
  File "/oname=$PLUGINSDIR\icon.png" "${INSTALLER_UI_ICON}"
  benchcat_ui::Window "$PLUGINSDIR\icon.png"
!macroend
Function .onGUIInit
  !insertmacro InitWindow
FunctionEnd
Function un.onGUIInit
  !insertmacro InitWindow
FunctionEnd

; 1. Start page: first install, update, reinstall or downgrade
Var PathEdit
Var PathNote
Var ShortcutCheck
Function PageStart
  ; Uninstall previous WiX installation if exists.
  ;
  ; A WiX installer stores the installation info in registry
  ; using a UUID and so we have to loop through all keys under
  ; `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
  ; and check if `DisplayName` and `Publisher` keys match ${PRODUCTNAME} and ${MANUFACTURER}
  ;
  ; This has a potential issue that there maybe another installation that matches
  ; our ${PRODUCTNAME} and ${MANUFACTURER} but wasn't installed by our WiX installer,
  ; however, this should be fine since the user will have to confirm the uninstallation
  ; and they can chose to abort it if doesn't make sense.
  StrCpy $0 0
  wix_loop:
    EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" wix_loop_done ; Exit loop if there is no more keys to loop on
    IntOp $0 $0 + 1
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
    ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
    StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "UninstallString"
    ${StrCase} $R1 $R0 "L"
    ${StrLoc} $R0 $R1 "msiexec" ">"
    StrCmp $R0 0 0 wix_loop_done
    StrCpy $WixMode 1
    StrCpy $R6 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1"
    Goto wix_found
  wix_loop_done:

  ReadRegStr $OldVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  Goto versions_ready
  wix_found:
  ReadRegStr $OldVersion HKLM "$R6" "DisplayVersion"
  versions_ready:
  StrCpy $Action "安装"
  ${IfThen} $OldVersion != "" ${|} StrCpy $Action "更新" ${|}
  ${If} $PassiveMode = 1
    ${IfThen} $WixMode = 1 ${|} Call UninstallWix ${|}
    Abort
  ${EndIf}

  nsDialogs::Create 1018
  Pop $0
  ${If} $OldVersion == ""
    benchcat_ui::Header "安装 ${PRODUCTNAME}" "版本 ${VERSION}"
    benchcat_ui::Buttons "安装" "取消"
    !insertmacro UiText key 28 8 64 "安装位置"
    ${NSD_CreateText} 92 3 336 30 "$INSTDIR"
    Pop $PathEdit
    benchcat_ui::Place $PathEdit edit 92 3 336 30
    ${NSD_OnChange} $PathEdit UpdatePathNote
    ${NSD_CreateButton} 436 3 56 30 "更改"
    Pop $0
    benchcat_ui::Place $0 button 436 3 56 30
    ${NSD_OnClick} $0 ChoosePath
    ${NSD_CreateLabel} 92 40 400 18 ""
    Pop $PathNote
    ${NSD_CreateCheckbox} 92 68 400 20 "创建桌面快捷方式"
    Pop $ShortcutCheck
    ${NSD_Check} $ShortcutCheck
    benchcat_ui::Place $ShortcutCheck check 92 68 400 20
    Push ""
    Call UpdatePathNote
  ${Else}
    nsis_tauri_utils::SemverCompare "${VERSION}" $OldVersion
    Pop $R0
    ${If} $R0 = 0
      StrCpy $Action "重新安装"
      benchcat_ui::Header "重新安装 ${PRODUCTNAME}" "版本 ${VERSION} 已安装"
      benchcat_ui::Buttons "重新安装" "取消"
    ${ElseIf} $R0 = -1
      StrCpy $Action "安装"
      benchcat_ui::Header "安装旧版本" "$OldVersion → ${VERSION}"
      benchcat_ui::Buttons "安装旧版本" "取消"
      !insertmacro UiText warn 92 68 400 "已安装的 $OldVersion 比这个安装包新"
    ${Else}
      benchcat_ui::Header "更新 ${PRODUCTNAME}" "$OldVersion → ${VERSION}"
      benchcat_ui::Buttons "更新" "取消"
    ${EndIf}
    !insertmacro UiRow 8 "安装位置" "$INSTDIR"
    !insertmacro UiRow 38 "软件设置" "保留"
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function AppendProductName
  ${GetFileName} "$0" $1
  ${If} $1 != "${PRODUCTNAME}"
    StrCpy $1 $0 1 -1
    ${If} $1 == "\"
      StrCpy $0 $0 -1
    ${EndIf}
    StrCpy $0 "$0\${PRODUCTNAME}"
  ${EndIf}
FunctionEnd

Function ChoosePath
  Pop $0
  ${NSD_GetText} $PathEdit $0
  nsDialogs::SelectFolderDialog "选择安装位置" "$0"
  Pop $0
  ${If} $0 != error
    Call AppendProductName
    ${NSD_SetText} $PathEdit "$0"
  ${EndIf}
FunctionEnd

; Shows the needed and free space, and only lets the user continue when the path can be used.
Function UpdatePathNote
  Pop $0
  ${NSD_GetText} $PathEdit $0
  StrCpy $R1 warn
  StrCpy $1 $0 2 1
  ${If} $1 != ":\"
    StrCpy $R2 "请填写完整的路径，例如 C:\${PRODUCTNAME}"
  ${Else}
    StrCpy $2 ${ESTIMATEDSIZE}
    IntOp $2 $2 / 1024
    IntOp $2 $2 + 1
    StrCpy $1 $0 3
    ClearErrors
    ${DriveSpace} "$1" "/D=F /S=M" $3
    ${If} ${Errors}
      StrCpy $R2 "找不到磁盘 $1"
    ${Else}
      StrCpy $4 "$3 MB"
      ${If} $3 >= 1024
        IntOp $5 $3 / 1024
        IntOp $6 $3 % 1024
        IntOp $6 $6 * 10
        IntOp $6 $6 / 1024
        StrCpy $4 "$5.$6 GB"
      ${EndIf}
      StrCpy $R2 "需要 $2 MB，可用 $4"
      ${IfThen} $3 >= $2 ${|} StrCpy $R1 note ${|}
    ${EndIf}
  ${EndIf}
  ${NSD_SetText} $PathNote $R2
  benchcat_ui::Place $PathNote $R1 92 40 400 18
  GetDlgItem $1 $HWNDPARENT 1
  ${If} $R1 == note
    EnableWindow $1 1
  ${Else}
    EnableWindow $1 0
  ${EndIf}
FunctionEnd

Function PageStartLeave
  ${If} $OldVersion == ""
    ${NSD_GetText} $PathEdit $INSTDIR
    ${NSD_GetState} $ShortcutCheck $DesktopShortcut
    StrCpy $0 $INSTDIR
    Call AppendProductName
    ${If} $0 != $INSTDIR
    ${AndIf} ${FileExists} "$INSTDIR\*.*"
    ${AndIfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      System::Call 'shlwapi::PathIsDirectoryEmptyW(w "$INSTDIR") i.r1'
      ${If} $1 = 0
        ${NSD_SetText} $PathEdit "$0"
        ${NSD_SetText} $PathNote "这个文件夹里已有文件，请确认新的安装位置"
        benchcat_ui::Place $PathNote warn 92 40 400 18
        Abort
      ${EndIf}
    ${EndIf}
    ClearErrors
    CreateDirectory "$INSTDIR"
    GetTempFileName $0 "$INSTDIR"
    ${If} ${Errors}
      ${NSD_SetText} $PathNote "不能写入这个文件夹，请换一个位置"
      benchcat_ui::Place $PathNote warn 92 40 400 18
      Abort
    ${EndIf}
    Delete $0
  ${ElseIf} $WixMode = 1
    Call UninstallWix
  ${EndIf}
FunctionEnd

; Old MSI packages cannot be updated in place.
Function UninstallWix
  HideWindow
  ClearErrors
  ReadRegStr $R1 HKLM "$R6" "UninstallString"
  ExecWait '$R1' $0
  BringToFront
  ${IfThen} ${Errors} ${|} StrCpy $0 2 ${|} ; ExecWait failed, set fake exit code
  ${If} $0 <> 0
  ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ${If} $0 <> 1602 ; cancelled by the user
      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
    ${EndIf}
    Abort
  ${EndIf}
  StrCpy $DesktopShortcut 1 ; the MSI removed its own
FunctionEnd

; 2. Installation page
Function PageProgressShow
  ${If} $OldVersion == ""
  ${OrIf} $OldVersion == "${VERSION}"
    benchcat_ui::Header "正在$Action ${PRODUCTNAME}" "版本 ${VERSION}"
  ${Else}
    StrCpy $1 ""
    ${If} $PassiveMode = 1
      ${GetOptions} $CMDLINE "/R" $0
      ${IfNot} ${Errors}
        StrCpy $1 "，完成后自动打开软件"
      ${EndIf}
    ${EndIf}
    benchcat_ui::Header "正在$Action ${PRODUCTNAME}" "$OldVersion → ${VERSION}$1"
  ${EndIf}
  benchcat_ui::Progress "安装没有完成" "原因" "文件没有全部写入" "请重新运行安装程序"
FunctionEnd

; 3. Finish page
Function PageFinish
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  StrCpy $Finished 1
  nsDialogs::Create 1018
  Pop $0
  benchcat_ui::Header "$Action完成" "${PRODUCTNAME} ${VERSION}"
  !insertmacro UiRow 8 "安装位置" "$INSTDIR"
  ${If} $OldVersion == ""
    ${If} $DesktopShortcut = 1
      !insertmacro UiRow 38 "快捷方式" "桌面、开始菜单"
    ${Else}
      !insertmacro UiRow 38 "快捷方式" "开始菜单"
    ${EndIf}
  ${Else}
    !insertmacro UiRow 38 "软件设置" "已保留"
  ${EndIf}
  benchcat_ui::Buttons "打开 ${PRODUCTNAME}" "关闭"
  nsDialogs::Show
FunctionEnd
Function PageFinishLeave
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd
Function .onUserAbort
  ; Closing the finish page is not a cancelled installation.
  ${If} $Finished = 1
    SetErrorLevel 0
  ${EndIf}
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
Var RemainingSettings
Var RemainingLocalSettings
Var RemainingLogs
Function un.PageStart
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
  nsDialogs::Create 1018
  Pop $0
  benchcat_ui::Header "卸载 ${PRODUCTNAME}" "版本 ${VERSION}"
  benchcat_ui::Buttons "卸载" "取消"
  !insertmacro UiRow 8 "安装位置" "$INSTDIR"
  StrCpy $R1 38
  ClearErrors
  ReadRegStr $0 HKLM "${NETHELPER_KEY}" "ImagePath"
  ${IfNot} ${Errors}
    !insertmacro UiRow 38 "网卡隔离" "后台服务一起卸载，需要管理员授权"
    StrCpy $R1 68
  ${EndIf}
  ${NSD_CreateCheckbox} 92 $R1 400 20 "同时删除软件设置和日志"
  Pop $DeleteAppDataCheckbox
  benchcat_ui::Place $DeleteAppDataCheckbox check 92 $R1 400 20
  nsDialogs::Show
FunctionEnd
Function un.PageStartLeave
  ${NSD_GetState} $DeleteAppDataCheckbox $DeleteAppDataCheckboxState
FunctionEnd

; 2. Uninstalling Page
Function un.PageProgressShow
  benchcat_ui::Header "正在卸载 ${PRODUCTNAME}" "版本 ${VERSION}"
  benchcat_ui::Progress "卸载没有完成" "原因" "文件没有全部删除" "请重新卸载"
FunctionEnd

; 3. Uninstalled page
!macro RemainingPath PATH
  ${If} "${PATH}" != ""
    !insertmacro UiText warn 28 $R1 464 "${PATH}"
    IntOp $R1 $R1 + 30
  ${EndIf}
!macroend

Function un.PageFinish
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
  nsDialogs::Create 1018
  Pop $0
  ${If} "$RemainingSettings$RemainingLocalSettings$RemainingLogs" != ""
    benchcat_ui::Header "卸载完成" "软件设置或日志没有全部删除，剩余文件在以下位置"
    StrCpy $R1 8
    !insertmacro RemainingPath "$RemainingSettings"
    !insertmacro RemainingPath "$RemainingLocalSettings"
    !insertmacro RemainingPath "$RemainingLogs"
  ${Else}
    benchcat_ui::Header "卸载完成" "${PRODUCTNAME} ${VERSION}"
    ${If} $DeleteAppDataCheckboxState = 1
      !insertmacro UiRow 8 "软件设置" "已删除"
    ${Else}
      !insertmacro UiRow 8 "软件设置" "保留在这台电脑上"
    ${EndIf}
  ${EndIf}
  benchcat_ui::Buttons "关闭" ""
  nsDialogs::Show
FunctionEnd

;Languages
{{#each languages}}
LoadLanguageFile "${NSISDIR}\Contrib\Language files\\{{this}}.nlf"
SetFont /LANG=${LANG_{{this}}} "Microsoft YaHei UI" 9
{{/each}}
{{#each language_files}}
  !include "{{this}}"
{{/each}}

Function .onInit
  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  !insertmacro SetContext

  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}


  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT
  !endif
FunctionEnd


Section EarlyChecks
  ; Abort silent installer if downgrades is disabled
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
    ; If downgrading
    ${If} $R0 = -1
      System::Call 'kernel32::AttachConsole(i -1)i.r0'
      ${If} $0 <> 0
        System::Call 'kernel32::GetStdHandle(i -11)i.r0'
        System::call 'kernel32::SetConsoleTextAttribute(i r0, i 0x0004)' ; set red color
        FileWrite $0 "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif

SectionEnd

Section WebView2
  SetDetailsPrint textonly
  ; Check if Webview2 is already installed and skip this section
  ${If} ${RunningX64}
    ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $4 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
    ReadRegStr $4 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}

  ${If} $4 == ""
    ; Webview2 installation
    ;
    ; Skip if updating
    ${If} $UpdateMode <> 1
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        DetailPrint "$(webview2Downloading)"
        NSISdl::download_quiet "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Pop $0
        ${If} $0 == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          DetailPrint "$(webview2DownloadError)"
          benchcat_ui::Fail "WebView2" "$(webview2AbortError)" "$(webview2AbortHint)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        Goto install_webview2
      !endif

      Goto webview2_done

      install_webview2:
        DetailPrint "$(installingWebview2)"
        ; $6 holds the path to the webview2 installer
        ExecWait "$6 ${WEBVIEW2INSTALLERARGS} /install" $1
        ${If} $1 = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          benchcat_ui::Fail "WebView2" "$(webview2AbortError)" "$(webview2AbortHint)"
          Abort "$(webview2AbortError)"
        ${EndIf}
      webview2_done:
    ${EndIf}
  ${Else}
    !if "${MINIMUMWEBVIEW2VERSION}" != ""
      ${VersionCompare} "${MINIMUMWEBVIEW2VERSION}" "$4" $R0
      ${If} $R0 = 1
        update_webview:
          DetailPrint "$(installingWebview2)"
          ${If} ${RunningX64}
            ReadRegStr $R1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate" "path"
          ${Else}
            ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 == ""
            ReadRegStr $R1 HKCU "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 != ""
            ; Chromium updater docs: https://source.chromium.org/chromium/chromium/src/+/main:docs/updater/user_manual.md
            ; Modified from "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView\ModifyPath"
            ExecWait `"$R1" /install appguid=${WEBVIEW2APPGUID}&needsadmin=true` $1
            ${If} $1 = 0
              DetailPrint "$(webview2InstallSuccess)"
            ${Else}
              MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$(webview2InstallError)" IDIGNORE ignore IDRETRY update_webview
              Quit
              ignore:
            ${EndIf}
          ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
SectionEnd

Section Install
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  benchcat_ui::Fail "原因" "${PRODUCTNAME} 没有关闭" "请关闭 ${PRODUCTNAME} 后重新安装"
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  benchcat_ui::Fail "原因" "文件没有全部写入" "请重新运行安装程序"

  ; PyInstaller generates this folder; remove what the old version shipped and this one does not.
  ; The app also finds the user's XML folder here, so leave everything when there is one.
  ${If} $OldVersion != ""
  ${AndIfNot} ${FileExists} "$INSTDIR\bridge\_internal\xml列表\*.*"
    RMDir /r "$INSTDIR\bridge\_internal"
  ${EndIf}

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$INSTDIR\${MAINBINARYNAME}.exe,0" "Open with ${PRODUCTNAME}" "$INSTDIR\${MAINBINARYNAME}.exe $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $0 $1 $2
  IntOp $0 $0 + ${ESTIMATEDSIZE}
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create start menu shortcut
  Call CreateOrUpdateStartMenuShortcut

  ; Create desktop shortcut for silent and passive installers
  ; because the start page is skipped
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
  ${OrIf} $DesktopShortcut = 1
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; Continue to the finish page
  SetAutoClose true
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
      ${GetOptions} $CMDLINE "/ARGS" $R0
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
FunctionEnd

Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  benchcat_ui::Fail "原因" "${PRODUCTNAME} 没有关闭" "请关闭 ${PRODUCTNAME} 后重新卸载"
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  benchcat_ui::Fail "原因" "有文件正在使用，没有全部删除" "请关闭正在使用它们的程序后重新卸载"

  ClearErrors
  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}
  ; Keep the uninstaller and its entry in Windows settings, so the user can try again.
  ${If} ${Errors}
    Abort
  ${EndIf}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $R7 SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $R7 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Continue to the finish page
  SetAutoClose true
SectionEnd

Function RestorePreviousInstallLocation
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  StrCmp $4 "" +2 0
    StrCpy $INSTDIR $4
FunctionEnd

Function CreateOrUpdateStartMenuShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  StrCpy $R0 0

  !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  ${If} $R0 = 1
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
FunctionEnd

Function CreateOrUpdateDesktopShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd    ${If} ${FileExists} "$APPDATA\${BUNDLEID}\*.*"
      StrCpy $RemainingSettings "%APPDATA%\${BUNDLEID}"
    ${EndIf}
    ${If} ${FileExists} "$LOCALAPPDATA\${BUNDLEID}\*.*"
      StrCpy $RemainingLocalSettings "%LOCALAPPDATA%\${BUNDLEID}"
    ${EndIf}
