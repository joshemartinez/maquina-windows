; Maquina's installer, in the colours of the app: black with white text. Tauri includes this file before the pages are
; inserted, and MUI2 reads these settings when it inserts them, so the welcome and finish pages, the header of the other
; pages and the progress log all take them. (The sidebar and header pictures are in this folder too.)

!define MUI_BGCOLOR 000000
!define MUI_TEXTCOLOR FFFFFF
!define MUI_INSTFILESPAGE_COLORS "FFFFFF 000000"

BrandingText "Maquina"
