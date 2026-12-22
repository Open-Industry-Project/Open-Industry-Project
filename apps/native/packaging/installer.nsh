; The Windows installer's additions to electron-builder's one-click NSIS template (builder.cjs `nsis.include`):
; the `openindustry://` link scheme and an install for all users of the computer.
;
; electron-builder's `protocols` setting has no NSIS part, so the link's keys are written here. SHELL_CONTEXT is
; the hive of the install mode, where the uninstall entry goes too. An update runs the old uninstaller first.
; The guard below keeps the link through that.
;
; `Setup.exe /S /allusers`, run as an administrator, installs under Program Files for all users. That is for
; software management. The one-click template has no such mode, so OIP_ALL_USERS sets what the template reads at
; run time: $installMode, the shell context and $INSTDIR. The template writes `/allusers` into the uninstall
; command itself.

!define OIP_LINK_KEY "Software\Classes\openindustry"
; apps/native/src/update.rs reads this file: a copy installed for all users does not update itself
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
