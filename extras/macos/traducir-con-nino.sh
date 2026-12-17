#!/bin/bash
# Acción rápida de macOS: «Traducir con Nino».
# Úsala en Automator → Acción rápida → «Ejecutar script de shell» (Shell: /bin/bash, Pasar la entrada: «como argumentos»)
# con «El flujo de trabajo recibe: texto» en «cualquier aplicación». Así aparece al hacer clic derecho sobre un texto
# seleccionado → Servicios → Traducir con Nino.
#
# El texto no sale del Mac hasta que Nino lo envía a Groq para traducirlo. Nino debe estar abierto y tener activado
# Ajustes → Traducción → «Aceptar peticiones nino://».
text="$*"
[ -z "$text" ] && text="$(cat)"
[ -z "$text" ] && exit 0
# Máximo 4000 caracteres (Nino recorta igualmente) y codificación para la URL.
encoded="$(printf '%s' "${text:0:4000}" | /usr/bin/python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read(), safe=""))')"
/usr/bin/open "nino://translate?text=${encoded}"
