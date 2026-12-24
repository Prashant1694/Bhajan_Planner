; The Bhajan Planner audio bridge as a normal Windows installer. Built by build_installer.py, which passes
; Payload, OutDir, AppVer and Origins. Per Windows user: no administrator rights.
; TestBuild: the same files, checks and uninstaller, but nothing in the registry or the Start menu.
#ifndef Payload
  #error Build this with: python scripts\bridge-installer\build_installer.py
#endif
#ifdef TestBuild
  #define Menu "{app}\menu"
#else
  #define Menu "{group}"
#endif

[Setup]
#ifdef TestBuild
AppId=BhajanPlannerAudioBridgeTest
CreateUninstallRegKey=no
OutputBaseFilename=BhajanPlannerBridgeTest
#else
AppId=BhajanPlannerAudioBridge
OutputBaseFilename=BhajanPlannerBridgeSetup
#endif
AppName=Bhajan Planner Audio Bridge
AppVersion={#AppVer}
VersionInfoVersion={#AppVer}
AppPublisher=Bhajan Planner
DefaultDirName={localappdata}\Programs\Bhajan Planner Audio Bridge
DefaultGroupName=Bhajan Planner
PrivilegesRequired=lowest
DisableDirPage=yes
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
MinVersion=10.0
OutputDir={#OutDir}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Tasks]
Name: autostart; Description: "Also start the bridge when I sign in to Windows"; Flags: unchecked

[InstallDelete]
; an update never leaves files of the previous version behind
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\scripts"

#ifndef TestBuild
[Dirs]
Name: "{localappdata}\BhajanPlanner\logs"; Flags: uninsneveruninstall
#endif

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
; the same entries as launcher.py makes for setup-bridge-launcher.cmd
Name: "{#Menu}\Start audio bridge"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\scripts\bridge_launcher.pyw"" start"; WorkingDir: "{app}"; Comment: "Start the Bhajan Planner audio bridge (does nothing if it is already running)"
Name: "{#Menu}\Stop audio bridge"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\scripts\bridge_launcher.pyw"" stop"; WorkingDir: "{app}"; Comment: "Stop the audio bridge (refused while it records)"
Name: "{#Menu}\Restart audio bridge"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\scripts\bridge_launcher.pyw"" restart"; WorkingDir: "{app}"; Comment: "Restart the audio bridge, e.g. after an update"
Name: "{#Menu}\Audio bridge status"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\scripts\bridge_launcher.pyw"" status"; WorkingDir: "{app}"; Comment: "Is the audio bridge running?"
Name: "{#Menu}\Audio bridge logs"; Filename: "{win}\explorer.exe"; Parameters: """{localappdata}\BhajanPlanner\logs"""; Comment: "The audio bridge's log files"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\scripts"

#ifndef TestBuild
[Run]
Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\scripts\bridge_launcher.pyw"" start"; Description: "Start the audio bridge now"; Flags: postinstall nowait skipifsilent
#endif

[Code]
function RunLauncher(Args: String): Integer;
var
  Code: Integer;
begin
  if Exec(ExpandConstant('{app}\runtime\pythonw.exe'),
    '"' + ExpandConstant('{app}\scripts\bridge_launcher.pyw') + '" ' + Args + ' --quiet',
    '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code
  else
    Result := -1;
end;

{ Windows refuses to open a program for writing while anything still runs from it }
function RuntimeInUse: Boolean;
var
  F: TFileStream;
begin
  Result := False;
  try
    F := TFileStream.Create(ExpandConstant('{app}\runtime\pythonw.exe'), fmOpenReadWrite or fmShareDenyNone);
    F.Free;
  except
    Result := True;
  end;
end;

{ '' when nothing runs from the installed bridge any more, else why not (the launcher exits with 3 while the bridge records) }
function StopBridge: String;
var
  Code, Tries: Integer;
begin
  Result := '';
  if not FileExists(ExpandConstant('{app}\runtime\pythonw.exe')) then
    exit;
  Code := RunLauncher('stop');
  if Code = 3 then
    Result := 'The audio bridge is recording. Stop the recording in the studio, then try again.'
  else if Code > 0 then
    Result := 'The audio bridge could not be stopped. Restart the computer, then try again.'
  else
  begin
    { it answers no more, but may still be letting go of the audio interface }
    Tries := 0;
    while RuntimeInUse and (Tries < 40) do
    begin
      Sleep(500);
      Tries := Tries + 1;
    end;
    if RuntimeInUse then
      Result := 'The audio bridge is still open. Close any Bhajan Planner audio bridge message on the screen, then try again.';
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := StopBridge;
end;

function InitializeUninstall: Boolean;
var
  Problem: String;
begin
  Problem := StopBridge;
  Result := Problem = '';
  if not Result then
    SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
end;

#ifndef TestBuild
procedure CurStepChanged(CurStep: TSetupStep);
var
  Args: String;
begin
  if CurStep = ssPostInstall then
  begin
    Args := 'install --no-shortcuts {#Origins}';
    if WizardIsTaskSelected('autostart') then
      Args := Args + ' --autostart';
    if RunLauncher(Args) <> 0 then
      SuppressibleMsgBox('The files were copied, but the Start bridge button could not be set up. Run this installer again.', mbError, MB_OK, IDOK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    RunLauncher('uninstall');
end;
#endif
