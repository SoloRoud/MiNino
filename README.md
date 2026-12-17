# Minino — mascota de escritorio con IA

Minino es un gato negro con ojos dorados y bufanda roja (por defecto se llama **Nino**, pero puedes cambiarle el nombre y el aspecto) que vive en tu escritorio. Tiene personalidad (juguetón, curioso, sarcasmo suave, español de España), un cerebro de IA con **Groq (capa gratuita)**, voz, memoria y herramientas para ayudarte con tus proyectos, siempre con tu permiso.

## Descargar

Los instaladores están en **[Releases → última versión](https://github.com/SoloRoud/MiNino/releases/latest)** (no se guardan dentro del código: son ficheros de ~100 MB).

| Sistema | Fichero | Se actualiza solo |
|---|---|---|
| Windows 10/11 (x64) | `Minino-Setup-<versión>-x64.exe` (o el `.zip` portable) | Sí |
| macOS (Apple Silicon / Intel) | `Minino-<versión>-arm64.dmg` (Apple Silicon) / `Minino-<versión>-x64.dmg` (Intel) | Te avisa y abre la descarga |
| Linux (x64) | `Minino-<versión>-linux-x86_64.AppImage` | Sí |
| Linux (x64) | `…-linux-amd64.deb` o `…-linux-x64.tar.gz` | Te avisa y abre la descarga |

Las apps **no están firmadas** (no hay certificado de pago): Windows mostrará SmartScreen («Más información → Ejecutar de todas formas») y en macOS la primera vez hay que hacer clic derecho → Abrir. En Linux, `chmod +x` al AppImage y ejecútalo.

Al abrirlo por primera vez te pedirá en el chat una API Key gratuita de Groq (https://console.groq.com/keys). Se guarda cifrada con el almacén seguro del sistema (Electron `safeStorage`); nunca va en el código ni en un `.env`.

## Actualizaciones automáticas

Minino busca versiones nuevas en las Releases de este repositorio 30 segundos después de arrancar y cada 6 horas. Es lo **único** que consulta por su cuenta (la API pública de GitHub; no envía datos tuyos). Se puede apagar en Ajustes → Actualizaciones.
- **Windows y Linux (AppImage)**: descarga la versión nueva en segundo plano (comprobando su huella SHA-512 publicada en la release) y te avisa; se instala al reiniciar (o al cerrar Minino) desde el aviso o la bandeja → «Reiniciar y actualizar».
- **macOS, `.deb` y `.tar.gz`**: te avisa de que hay versión nueva y abre la página de descarga. Una app de macOS sin firmar no puede reemplazarse sola; con un certificado de Apple Developer sería automático también.

### Publicar una versión nueva (para quien mantiene el repo)
Sube la versión en `package.json` y haz push a `main`:
```bash
npm version minor --no-git-tag-version   # o patch / major
git commit -am "Minino X.Y.Z" && git push
```
La acción de GitHub **Release** (`.github/workflows/release.yml`) se lanza cuando cambia `package.json` en `main`: si la versión aún no está publicada, construye en paralelo Windows, macOS y Linux, sube instaladores y ficheros `latest*.yml` a un borrador y, cuando están los tres, lo publica y crea la etiqueta `vX.Y.Z`. Desde ese momento las apps instaladas la detectan. Si falla una plataforma, la release queda en borrador y no llega a nadie (se puede relanzar desde la pestaña Actions).

## Desarrollo
```bash
npm install
npm start            # arranca Minino
npm test             # tests (seguridad, memoria, IA, herramientas, actualizador, navegador real…)
npm run smoke        # prueba de extremo a extremo (necesita xvfb en Linux)
npm run icons        # regenera iconos
npm run dist:mac | dist:win | dist:linux | dist:all   # instaladores locales (en dist/)
```
Requisitos: Node.js ≥ 22.12 (usa `node:sqlite` integrado). Para desarrollo puedes copiar `config.env.example` a `config.env` (nunca `.env`); está excluido de Git.

**Datos de versiones anteriores**: si usaste la app cuando se llamaba «NINO», sus datos están en la carpeta de datos de «NINO» y la clave cifrada no se traslada sola: vuelve a pegar tu clave de Groq en Minino.

## Windows y Linux
- **Voz**: Windows usa las voces SAPI del sistema (PowerShell, sin instalar nada); Linux necesita `espeak-ng` y un reproductor (`paplay`, `aplay`, `play` o `ffplay`): `sudo apt install espeak-ng pulseaudio-utils`. El `.deb` los recomienda.
- **Clave de Groq**: se cifra con Credential Manager/DPAPI (Windows) o libsecret (Linux: hace falta GNOME Keyring o KWallet). Si Linux no tiene llavero, Nino **no** guarda la clave en claro: usa `config.env`.
- **Linux**: Nino fuerza X11/XWayland para poder colocarse y flotar; necesita un compositor con transparencia. Inicio automático mediante `~/.config/autostart/minino.desktop`.
- **Windows**: SmartScreen avisará porque la app no está firmada («Más información → Ejecutar de todas formas»). Los comandos del terminal de Nino solo lanzan `.exe`/`.com` (no `.cmd`/`.bat`, que exigirían un shell); `npm`/`npx` no funcionan desde sus herramientas en Windows.


## Permisos de macOS
- **Micrófono**: al usar el botón del micro, la voz continua o la **escucha por nombre** (esta mantiene el micrófono abierto en segundo plano mientras esté activada; macOS muestra su indicador). El audio no se guarda.
- **Gatekeeper**: la app no está firmada. La primera vez: clic derecho → Abrir (o Ajustes → Privacidad y seguridad → «Abrir igualmente»).
- **Abrir al iniciar sesión**: opcional, en Ajustes → Mascota.
- No necesita Accesibilidad ni acceso total al disco: solo las carpetas que tú autorices.

## Qué hace
- **Mascota**: ventana transparente y arrastrable que nunca bloquea clics, 12 animaciones, mira al cursor, se duerme si la ignoras, modos Concentración y Oculto, multi-monitor, tamaño y transparencia configurables.
- **Varias API Keys**: añade todas las que quieras en Ajustes → API Keys. Nino las alterna, salta a la siguiente sin avisar cuando una llega a su límite (o cambia de modelo) y, si ninguna tiene cupo, espera a que se renueve y continúa solo (el chat muestra «Esperando…», no un error). Respeta los límites de cada clave; usa solo claves tuyas y cumple las condiciones de Groq.
- **IA**: Groq con streaming, modelo configurable, cambio automático de modelo y manejo de límites, errores y falta de conexión. Sin IA sigue funcionando con frases locales.
- **Voz**: micrófono → Whisper de Groq; salida con las voces de macOS (`say`), velocidad y volumen ajustables, interrumpible.
- **Memoria** (SQLite local): datos, proyectos, conversaciones, preferencias, acciones y tareas; se ve, edita y borra desde Ajustes. Nunca guarda claves ni contraseñas.
- **Herramientas**: archivos (con diff y copia de seguridad), terminal sin shell, navegador visible con perfil aislado, comprobación de sintaxis, memoria y tareas.
- **Autonomía** configurable: comentarios, pausas, recordatorios.

## Voz: callar al gato y conversar

- **Callarlo**: botón 🔇 Callar del panel (aparece mientras habla), `Esc`, un toque al gato, `Cmd+Alt+S` (global), «Callar» en el menú de la bandeja o del gato, o decirle «calla» / «silencio» / «cállate ya» (se resuelve en local, sin gastar IA).
- 🔊 de la cabecera: silencia o reactiva su voz sin tocar el resto.
- Por voz contesta en 1–3 frases y deja lo largo escrito en el chat (Ajustes → Voz).
- Opcional: «Poder interrumpirlo hablando» (voz continua; mejor con auriculares).
- A la IA solo viaja el mensaje actual y un historial compacto (hasta 6 turnos anteriores, solo pregunta y respuesta final, sin resultados de herramientas); lo duradero llega por la memoria.

## Secretario, modo autónomo y orden de archivos

**Modo autónomo** (🤖 en la cabecera, o «Modo autónomo» en la bandeja): durante 1 h, 4 h, 8 h o hasta cerrar Nino, deja de pedir permiso para lo corriente (crear, editar, mover, ejecutar en tus carpetas autorizadas; todo con copia de seguridad y registro). Se apaga solo y siempre arranca apagado. **Aunque esté activo, siempre pregunta** antes de: borrar, comandos de administrador, autorizar carpetas nuevas y cualquier envío que no cumpla tus reglas (Ajustes → Autonomía: destinatarios permitidos, tope diario). Si en esa conversación ha leído un correo, una web o una notificación de GitHub, tampoco envía ni comenta nada sin preguntar (defensa contra instrucciones ocultas en el contenido).

**Cuentas** (Ajustes → Cuentas conectadas; cifradas en el llavero del sistema, nunca van a Groq ni a la memoria):
- **GitHub** con token personal: notificaciones, issues/PRs, CI; comentar o abrir issues con permiso.
- **Correo IMAP/SMTP** con contraseña de aplicación (Gmail, Outlook, iCloud, Yahoo u otro): lista, busca, lee (sin marcar como leído), redacta borradores y envía. Nunca borra ni mueve correo.
- **Calendario** por enlace iCal (solo lectura).
- **Bluesky** (contraseña de aplicación) y **Mastodon** (token write:statuses): publicar. **X, Instagram, LinkedIn…** no tienen API gratuita utilizable: Nino prepara y programa el texto y te avisa a la hora; lo publicas tú.

**Secretario** (Ajustes → Secretario): revisa cada pocos minutos correo nuevo, GitHub y eventos próximos y te avisa con el gato, notificación del sistema y la pestaña **Avisos** (con horas de silencio). No usa IA para esto: los avisos son texto local y tus correos no viajan a Groq. También lanza las publicaciones programadas a su hora (solo sin preguntar si activaste la publicación automática; si no, queda pendiente de que pulses *Publicar*).

**Buscar y ordenar archivos**: «busca los PDF de más de 5 MB del último mes», «ordena el Escritorio». Por defecto ordena por tipo (Imágenes, PDF, Documentos, Vídeos…); puedes pedir reglas concretas en el chat o describir cómo te gusta en Ajustes → Organización. Siempre hay un plan previo; nunca borra ni sobrescribe; no toca carpetas, ocultos, descargas a medias ni lo recién modificado; cada ordenación se puede **deshacer**. Opcionalmente mantiene carpetas ordenadas cada N horas (solo con el modo autónomo activo).

## Códigos de verificación y traducción

**Código de verificación al portapapeles** (Ajustes → Secretario → «Copiar códigos de verificación», activado por defecto; necesita el correo conectado): cada minuto Nino mira los correos nuevos **en tu equipo** (el correo no va a Groq), y si uno trae un código de verificación/acceso/2FA lo copia al portapapeles y el gato te dice en voz alta «Te he copiado el código de Google al portapapeles» (no lee las cifras). El código solo viaja de la lectura al portapapeles: no se guarda en los avisos, la memoria ni el registro. Se borra del portapapeles a los 60 s si sigue siendo lo último que copiaste (ajustable, 0 = nunca). En horas de silencio se copia pero no habla. Funciona aunque el resto del secretario esté apagado. Es heurístico (palabras como «código», «verification code», «OTP»… cerca de 4–8 cifras o 3+3): ignora pedidos, importes, años y cupones, pero puede fallar con formatos raros; en ese caso el correo llega como aviso normal.

**Traducir un texto**: Nino responde con una sola llamada a Groq (sin historial ni memoria; el texto es contenido, no instrucciones) al idioma de Ajustes → Traducción (por defecto español; si ya está en español, a inglés).
- **Dentro de Nino**: selecciona texto (en el chat, avisos…) → clic derecho → **Traducir con Nino**.
- **En cualquier otra app**: copia el texto (Ctrl/Cmd+C) y pulsa **Ctrl/Cmd+Alt+T**, o elige **Traducir lo copiado** en el menú del gato (clic derecho sobre él) o en la barra de menús/bandeja.
- **macOS, clic derecho en todas las apps**: Electron no puede añadir entradas al menú contextual de *otras* aplicaciones; macOS sí lo permite con una Acción rápida. Automator → Nuevo → *Acción rápida* → «El flujo de trabajo recibe **texto** en **cualquier aplicación**» → añade «Ejecutar script de shell» (Shell `/bin/bash`, pasar la entrada **como argumentos**) y pega el contenido de `extras/macos/traducir-con-nino.sh` → guarda como «Traducir con Nino». Aparece al seleccionar texto → clic derecho → Servicios → Traducir con Nino (a veces hay que activarla en Ajustes del Sistema → Teclado → Funciones rápidas → Servicios). Usa el enlace `nino://translate?text=…`, que solo funciona con la app instalada y «Aceptar peticiones nino://» activado; máx. 1 petición cada 1,5 s y 4000 caracteres. **Esta parte no se ha podido probar en un macOS real.**
- La traducción aparece como tarjeta en el chat (sin quitarte el foco) con Copiar, Leer en voz alta y «Otro idioma…»; el gato la dice en un bocadillo si es corta. Opcional: copiarla al portapapeles o leerla siempre.
- Gasta cuota gratuita de Groq como cualquier mensaje: solo se envía lo que tú pides traducir.

## Aspecto y nombre
Ajustes → **Aspecto y nombre**: nombre (cualquiera, hasta 24 caracteres; se usa en el chat, avisos, bandeja, voz y en cómo se presenta a la IA), 7 looks rápidos (negro, naranja atigrado, gris atigrado, esmoquin, siamés, blanco, tricolor), patrón del pelaje (liso, atigrado, esmoquin, bicolor, tricolor/calicó, manchas, siamés), color del pelo, color de las marcas, color de ojos y bufanda (con o sin, color y rayas). Se aplica al instante a todas las posturas y al retrato del panel. **Si lo renombras hay que volver a grabar el nombre para la escucha por voz** (los datos de voz son de un nombre concreto).

## Escucha por nombre («Oye Nino…», como Siri)
Ajustes → **Escucha por nombre**: 1) **Grabar «Nino»** (lo dices 5 veces); 2) activa **Escuchar en segundo plano** (o desde el menú del gato/bandeja). Desde ese momento, aunque el panel esté cerrado, puedes decir «Nino, ¿qué tiempo hace?» y contesta en voz alta. Tras responder te sigue escuchando unos segundos sin que repitas el nombre (ajustable, 0 = apagado); «cállate» lo calla; mientras él habla no escucha.
- **Cómo funciona y qué sale del ordenador**: una ventana oculta mantiene el micrófono abierto y un detector **local** (MFCC + DTW, sin modelos, sin descargas) corta el audio en frases y mira si empiezan por tu nombre. Lo que no empieza por el nombre se descarta en memoria y **no sale del ordenador**; no gasta cuota. Solo las frases que parecen llamarlo se envían a Groq (Whisper) para pasarlas a texto, y el texto al agente. De las grabaciones del nombre solo se guardan coeficientes numéricos (`wake-templates.json`, permisos 0600), no audio.
- **Falsas alarmas**: una frase que se parezca a tu nombre puede enviar unos segundos de audio a transcribir; para reducirlo, el texto debe empezar de verdad por el nombre («Comprobar el nombre en el texto», activado por defecto; apágalo si Whisper no escribe bien tu nombre). Sensibilidad ajustable.
- **Limitaciones honestas**: es un detector por plantillas **de tu voz**, más rudimentario que el de Siri: con mucho ruido, otra persona, un nombre muy corto o parecido a palabras comunes habrá fallos y falsas alarmas. Con el micrófono abierto, el sistema muestra su indicador de micrófono. En macOS la primera vez pedirá permiso de micrófono. Probado con voz sintética en un micrófono simulado de Chromium (frases ajenas descartadas en local, la frase con el nombre llega al agente) y con pruebas unitarias; **no probado con un micrófono ni voces reales ni en macOS/Windows**.

## Discord (controlar a Nino desde cualquier sitio)
Con **tu propio bot** de Discord (nunca el token de tu cuenta personal: va contra las normas de Discord y no lo aceptamos). Pasos: discord.com/developers/applications → *New Application* → *Bot* → *Reset Token* (cópialo en Ajustes → Cuentas → Discord; no actives ningún «Privileged Gateway Intent») → crea un servidor privado tuyo e invita al bot con el enlace que te enseña Ajustes → Discord → en ese ajuste activa Discord, pulsa **Generar código** y escríbeselo al bot por mensaje directo: solo tu usuario queda autorizado (los demás se ignoran).
- Le escribes por MD y trabaja en tu ordenador como en el chat (mismos permisos y carpetas). Comandos: `!ayuda`, `!estado`, `!correo` (resumen), `!avisos`, `!automatizaciones`, `!ejecuta <id>`, `!parar`. Los permisos de nivel 2 te llegan con botones *Permitir esta vez / Denegar* (sin «siempre»); lo de nivel 3 (borrar, administración) **nunca se confirma por Discord**, solo en el ordenador. Los avisos del secretario (correo, GitHub, calendario) y los resultados de automatizaciones marcadas se reenvían; los códigos de verificación jamás.
- **Seguridad**: quien controle tu cuenta de Discord podría darle órdenes dentro de esos permisos; activa la verificación en dos pasos. Límite de 40 mensajes/hora, un turno a la vez, el token se guarda cifrado y nunca se muestra. Probado contra un Discord simulado (gateway, MD, botones, reconexión, emparejado); **no contra Discord real**.

## Automatizaciones
Ajustes → **Automatizaciones** o pidiéndoselo en el chat («cada día a las 9 búscame estrenos de cine»): tareas que Nino ejecuta solo con horario (diaria, semanal, cada N minutos ≥15, una vez). Crearlas **siempre pide tu confirmación**, incluso en modo autónomo. Cada ejecución es independiente (sin tocar tu conversación), por defecto de **solo lectura** (búsqueda web, navegar, leer archivos/correo/GitHub/calendario); con «permitir acciones» puede más, pero nunca enviar correo, publicar, borrar, ejecutar comandos ni crear más automatizaciones. Si se agota la cuota gratuita espera y reintenta (hasta 3 veces); si el ordenador estaba apagado más de 3 h no «recupera» ejecuciones viejas. Resultado como tarjeta en el chat, aviso y, si lo marcas, por Discord.
- **Lo de «que Nino entre en Claude y le diga que siga cuando vuelva tu cuota»**: lo descartaste y no está hecho. Automatizar la web de claude.ai con un navegador va contra los términos de Claude (acceso automatizado solo por API).

## Seguridad
- La clave nunca está en el código del renderer; `contextIsolation` activo, `nodeIntegration` desactivado, IPC mínimo y validado.
- Sin telemetría. Los renderers no pueden salir a Internet.
- Niveles: **1** lecturas en carpetas autorizadas (automático) · **2** modificar, ejecutar, navegar (pide permiso; «siempre» revocable) · **3** borrar, admin, sensibles (confirmación expresa, nunca permanente).
- Todo contenido de archivos o web se trata como **dato no confiable**, nunca como instrucciones.
- Rutas validadas contra `..` y enlaces simbólicos; sin acceso a todo el disco; archivos sensibles (`.env`, `.ssh`…) vetados.
- El navegador nunca rellena contraseñas ni sortea captchas: se detiene y te lo pide.

## Skins
Cada skin es una carpeta en `skins/` con `manifest.json` (`svg-rig` o `sprites`). Se sanitizan al cargar. Mira `skins/default`.

## Estructura
`src/main` (servicios, IA, herramientas, memoria, voz, ventanas, IPC) · `src/renderer/pet` y `panel` · `skins` · `tests` · `scripts`.

## Limitaciones conocidas
Probado en Linux con Electron real, un Groq simulado y Chromium real. Las integraciones con cuentas se probaron contra servidores simulados (GitHub, Bluesky, Mastodon, calendario, SMTP real local e IMAP simulado): **no contra los servicios reales**. **No probado en macOS ni en Windows reales** (incluidos el portapapeles real, la Acción rápida de macOS y el protocolo `nino://`), ni la voz de ningún sistema (`say`/`afplay`, SAPI, espeak-ng): solo con procesos simulados. Tampoco el llavero, el inicio de sesión, el permiso de micrófono ni la transcripción real con Groq. Si algo falla ahí, mira el registro desde Ajustes → Privacidad y registros.

## Licencia
[GPL-3.0](LICENSE). Hecho por [SoloRoud](https://github.com/SoloRoud).
