; The Windows installer's additions (package.json `build.nsis.include`).
;
; Two things: the `openindustry://` link scheme, and an install for all users of the computer.
;
; The link scheme (deepLink.cjs) is what the browser's Help > Open in Desktop App fires. electron-builder's
; `protocols` setting covers macOS, AppX and the Linux packages but NOT NSIS (checked against app-builder-lib 26:
; no NSIS template reads it), so the keys are written here. SHELL_CONTEXT is the hive the install mode chose, the
; same place the app's own uninstall entry goes.
;
; An update runs the old version's uninstaller first, then installs; the guard keeps the link working throughout
; rather than removing and re-adding it.
;
; `Setup.exe /S /allusers`, run as an administrator, installs for all users: under Program Files, with the
; registry keys and shortcuts in the machine's own places. This is what a school's or a company's software
; management runs. A double click still installs for the current user with no questions. The one-click template
; has no all-users mode of its own (app-builder-lib 26 defines it only for `perMachine` or the assisted
; installer), so OIP_ALL_USERS sets what that mode sets: $installMode, the shell context and $INSTDIR. The
; template reads those three at run time everywhere else, and writes `/allusers` into the uninstall command
; itself, which is how the uninstaller comes back here. Gated by the Desktop workflow's "Install for all users"
; step, which installs, launches and uninstalls this way.

!define OIP_LINK_KEY "Software\Classes\openindustry"
; updater.cjs reads this file: a copy installed for all users does not update itself
!define OIP_ALL_USERS_FILE "all-users.txt"

!macro OIP_ALL_USERS
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/allusers" $R1
  ${IfNot} ${Errors}
    ${IfNot} ${UAC_IsAdmin}
      MessageBox MB_OK|MB_ICONSTOP "/allusers needs an administrator: run it from an elevated prompt." /SD IDOK
      SetErrorLevel 740 ; ERROR_ELEVATION_REQUIRED
      Quit
    ${EndIf}
    StrCpy $installMode all
    SetShellVarContext all
    ; an existing all-users install keeps its folder, then /D= may move it, as in the per-user mode
    ReadRegStr $R1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R1 != ""
      StrCpy $INSTDIR $R1
    ${Else}
      StrCpy $INSTDIR "$PROGRAMFILES64\${APP_FILENAME}"
    ${EndIf}
    !ifndef BUILD_UNINSTALLER
      !insertmacro GetDParameter $R1
      ${If} $R1 != ""
        StrCpy $INSTDIR $R1
      ${EndIf}
    !endif
  ${EndIf}
  ClearErrors
!macroend

!macro customInit
  !insertmacro OIP_ALL_USERS
!macroend

!macro customUnInit
  !insertmacro OIP_ALL_USERS
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${OIP_LINK_KEY}" "" "URL:Open Industry Project link"
  WriteRegStr SHELL_CONTEXT "${OIP_LINK_KEY}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${OIP_LINK_KEY}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "${OIP_LINK_KEY}\shell\open\command" "" '"$appExe" "%1"'
  ${If} $installMode == "all"
    FileOpen $R0 "$INSTDIR\${OIP_ALL_USERS_FILE}" w
    FileWrite $R0 "Installed for all users of this computer. This copy does not update itself: an administrator installs a new version by running its installer with /S /allusers.$\r$\n"
    FileClose $R0
  ${EndIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey SHELL_CONTEXT "${OIP_LINK_KEY}"
  ${endIf}
!macroend
