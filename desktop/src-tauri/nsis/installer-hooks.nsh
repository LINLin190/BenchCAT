; The plug-in that draws the installer pages, built by packaging/build-bridge.ps1.
!define INSTALLER_UI_DIR "${__FILEDIR__}\..\..\..\installer-ui\target\i686-pc-windows-msvc\release"
!define INSTALLER_UI_ICON "${__FILEDIR__}\..\icons\window-icon.png"
!define NETHELPER_KEY "SYSTEM\CurrentControlSet\Services\BenchCATNetworkHelper"

!macro NSIS_HOOK_POSTINSTALL
  ; Add an XML verb without changing the user's default XML application.
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.xml\shell\BenchCAT.EepromFlash" "" "烧录EEPROM"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.xml\shell\BenchCAT.EepromFlash" "Icon" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0'
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.xml\shell\BenchCAT.EepromFlash" "MultiSelectModel" "Single"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.xml\shell\BenchCAT.EepromFlash\command" "" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --quick-flash $\"%1$\"'
  ${If} $UpdateMode = 1
  ${OrIf} $OldVersion != ""
    ; Recreate the default desktop shortcut so an in-place update refreshes its icon.
    IfFileExists "$DESKTOP\${PRODUCTNAME}.lnk" 0 refresh_desktop_done
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    refresh_desktop_done:

    ; Refresh the default Start Menu shortcut when it exists.
    IfFileExists "$SMPROGRAMS\${PRODUCTNAME}.lnk" 0 refresh_start_menu_done
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    refresh_start_menu_done:

  ${EndIf}
  ; Notify Explorer after registering the verb and refreshing shortcuts.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ClearErrors
    ReadRegStr $0 HKLM "${NETHELPER_KEY}" "ImagePath"
    IfErrors nethelper_uninstall_done
      IfFileExists "$INSTDIR\bridge\benchcat-nethelper.exe" 0 nethelper_uninstall_failed
      ; The helper cannot be removed while BenchCAT holds the adapter, so close it before the UAC prompt.
      benchcat_ui::Fail "原因" "${PRODUCTNAME} 没有关闭" "请关闭 ${PRODUCTNAME} 后重新卸载"
      !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      ; Run the packaged copy so the service executable can be deleted after it exits.
      SetDetailsPrint textonly
      DetailPrint "正在卸载网卡隔离服务"
      ClearErrors
      ExecShellWait "runas" "$INSTDIR\bridge\benchcat-nethelper.exe" "uninstall" SW_HIDE
      IfErrors nethelper_uninstall_failed
      ClearErrors
      ReadRegStr $0 HKLM "${NETHELPER_KEY}" "ImagePath"
      IfErrors nethelper_uninstall_done
    nethelper_uninstall_failed:
      benchcat_ui::Fail "网卡隔离" "后台服务没有卸载，BenchCAT 已保留" "请重新卸载，并在管理员授权窗口点“是”。"
      Abort "后台服务没有卸载，BenchCAT 已保留"
    nethelper_uninstall_done:
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; The bridge keeps its logs and the ESI index here, whatever the install location is.
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RMDir /r "$LOCALAPPDATA\BenchCAT\logs"
    RMDir /r "$LOCALAPPDATA\BenchCAT\cache"
    RMDir "$LOCALAPPDATA\BenchCAT"
    ${If} ${FileExists} "$LOCALAPPDATA\BenchCAT\logs\*.*"
    ${OrIf} ${FileExists} "$LOCALAPPDATA\BenchCAT\cache\*.*"
      StrCpy $RemainingLogs "%LOCALAPPDATA%\BenchCAT"
    ${EndIf}
  ${EndIf}
  ${If} $UpdateMode <> 1
    DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.xml\shell\BenchCAT.EepromFlash"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
!macroend
