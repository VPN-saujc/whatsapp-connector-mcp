# Validación y alcance

## Confirmaciones tardías · 19 de diciembre de 2026

En Docker sin red pasaron 178 pruebas sintéticas, incluidas 80 del conector,
85 de MCP y cuentas, 10 de archivo y monitor y 3 de publicación. Se verificó
que un identificador tardío actualiza el borrador original sin repetir el envío,
incluso para multimedia y notas de voz en grupos. También se probaron el cierre
explícito, la protección de 15 minutos y la separación de avisos por cuenta.

Con una base sintética de la versión anterior se comprobó la migración, la
lectura del MCP con el volumen de solo lectura y la persistencia al reiniciar.
El panel se probó con Chromium aislado a 1190 y 355 píxeles, con la excepción
de sandbox descrita en la [guía de Docker](DOCKER.md). La prueba cubrió la
aparición automática, cancelación, cierre y marcado de avisos como vistos.
No se vincularon cuentas reales ni se comprobó un cliente alojado en vivo.

## Validación anterior

11 de diciembre de 2026, Guatemala (UTC-6).

El repositorio público usa AGPL-3.0-only y dispone de controles de colaboración,
publicación y CI. Esta revisión corresponde a una rama aislada: no despliega código,
no cambia servicios y no accede a sesiones, credenciales ni mensajes de WhatsApp reales.

## Preparación para ChatGPT y Claude

- Presentación del proyecto, requisitos, ejemplos y guías separadas para ambos clientes.
- Perfil OAuth explícito: ChatGPT por defecto; Claude alojado requiere activación.
- Identidad propietaria verificada, consentimiento, PKCE S256 y rotación de refresh tokens.
- Respuestas de consultas acotadas y páginas de adjuntos con cursor que conserva los
  elementos pendientes. Fragmentos binarios MCP de 48 KiB, sin reducir el tamaño
  máximo del original; el endpoint interno conserva su valor anterior por defecto.
- Sin dependencias nuevas ni cambios en los lockfiles.

## Pruebas sintéticas

Linux/WSL, Node 22.24.0 y Python 3.12.3, con HOME/estado independiente y transportes
ficticios. El ejecutor es `python scripts/test.py`; requiere ffmpeg con libopus.

| Conjunto | Resultado |
|---|---:|
| Controles de publicación | 3 aprobadas |
| Conector Node | 75 aprobadas |
| Archivo y monitor Python | 10 aprobadas |
| MCP, OAuth y separación de cuentas | 85 aprobadas |
| Total | 173 aprobadas |

Los contratos OAuth se ejercitan mediante los handlers HTTP reales en memoria:
discovery, registro dinámico, página de consentimiento, intercambio de código,
renovación, inicialización MCP, catálogo y consulta sintética. Se comprueban callback
ajeno, cliente/verificador/redirect incorrectos, reutilización de código o refresh
token, propietario no autorizado y envío sin autorización. Google se sustituye por
una identidad ficticia: esto no certifica un inicio de sesión dentro de Claude.

Se verifican respuestas MCP serializadas por debajo de 150.000 caracteres en los
casos grandes de consultas, listados y fragmentos binarios; texto Unicode y caracteres
escapados; listado completo de 100 adjuntos sin duplicados ni omisiones; reconstrucción
binaria exacta con límites antiguos y nuevos. También pasan las pruebas existentes
de PDF, grupos, audio sintético a Opus, revocación, idempotencia y resultados inciertos.

## Privacidad y dependencias

La lista explícita de publicación excluye estado, sesiones, QR, bases de datos,
adjuntos, logs, credenciales y respaldos. El control revisa los bytes preparados
para commit; Gitleaks complementa la revisión. Los ejemplos usan dominios reservados.

`npm audit` y `pip-audit` sobre los lockfiles no reportaron vulnerabilidades conocidas
en esta revisión. Estos resultados reflejan los avisos consultados, no garantizan
ausencia de vulnerabilidades. CI repite los controles sobre cada contribución.

## Pendientes y reversión

Falta la aceptación dentro de Claude con una instalación de prueba propia: HTTPS,
OAuth real, renovación tras expirar y reconexión. Si requiere WhatsApp real, debe
usar un número de prueba nuevo y destinatarios explícitamente autorizados. No se
validaron Claude Code, el protocolo beta nativo de transferencia de archivos ni el
worker opcional de transcripción. Ver [CLAUDE.md](CLAUDE.md).

La reversión consiste en descartar la rama o revertir su commit. En una instalación
de prueba, cambiar el perfil a `chatgpt` bloquea nuevos registros Claude, pero no
revoca tokens ya emitidos. Nunca se borran perfiles de WhatsApp para revertir esta
preparación. Una contribución aceptada en GitHub no despliega código en producción.
