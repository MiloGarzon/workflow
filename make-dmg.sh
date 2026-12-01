#!/bin/zsh
# Packages build/FilmFlow Workflow.app into a drag-to-install DMG
set -e
cd "$(dirname "$0")"
VER=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "build/FilmFlow Workflow.app/Contents/Info.plist")
STAGE=build/dmg; rm -rf $STAGE; mkdir -p $STAGE
cp -R "build/FilmFlow Workflow.app" $STAGE/
ln -s /Applications $STAGE/Aplicaciones
ARCHS=$(lipo -archs "build/FilmFlow Workflow.app/Contents/MacOS/FilmFlowWorkflow")
if [[ " $ARCHS " == *" x86_64 "* ]]; then MACS='Funciona en Mac con Apple Silicon e Intel.'
else MACS='Funciona solo en Mac con Apple Silicon.'; fi
NOTARIZE=0
if [ -n "${DEVELOPER_ID:-}" ] && [ -n "${NOTARY_PROFILE:-}" ]; then NOTARIZE=1; fi
if [ $NOTARIZE = 1 ]; then
  STEP2='2. La primera vez, abre la app desde Aplicaciones (está firmada y notarizada por Apple).'
else
  STEP2='2. La primera vez, abre Aplicaciones, haz clic derecho sobre la app y elige "Abrir"
   (macOS pide confirmación porque la app no está publicada en la App Store).
   Si no aparece la opción: Ajustes del Sistema › Privacidad y seguridad › "Abrir igualmente".'
fi
cat > "$STAGE/LÉEME - Instalación.txt" <<TXT
FilmFlow Workflow $VER

1. Arrastra "FilmFlow Workflow" a la carpeta "Aplicaciones".
$STEP2
3. Inicia sesión con tu correo @filmflowtv.com; tus proyectos se guardan en tu Google Drive
   y también los tienes en la versión web (sin conexión sigues trabajando y se sincroniza después).
   Si tenías una copia en iCloud Drive, la app te ofrecerá traerla la primera vez.
   También puedes usar "Importar archivo…" con un .ffworkflow.

Requiere macOS 12 o superior. $MACS
TXT
OUT="build/FilmFlow Workflow $VER.dmg"
rm -f "$OUT"
hdiutil create -volname "FilmFlow Workflow" -srcfolder $STAGE -ov -format UDZO "$OUT" >/dev/null
if [ $NOTARIZE = 1 ]; then
  codesign --force --timestamp -s "$DEVELOPER_ID" "$OUT"
  xcrun notarytool submit "$OUT" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$OUT"
else
  if [ -n "${NOTARY_PROFILE:-}" ]; then echo "Aviso: NOTARY_PROFILE requiere también DEVELOPER_ID; se omite la notarización." >&2; fi
  codesign --force -s - "$OUT" 2>/dev/null || true
fi
rm -rf $STAGE
echo "$OUT"
