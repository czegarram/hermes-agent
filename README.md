# hermes-agent

Asistente personal sobre [Hermes Agent](https://github.com/NousResearch/hermes-agent) que conversa por Signal, lee el correo en modo solo lectura y lleva las finanzas en Money Lover. Todo corre en contenedores Docker en una Mac mini, con los secretos en 1Password.

Hace tres cosas:

- **Conversar por Signal.** El asistente (se presenta como Iris) responde solo a los números autorizados.
- **Resumir el correo.** Cada mañana envía por Signal un resumen de lo que llegó, ordenado por lo que requiere acción.
- **Registrar gastos.** Cada mañana busca en los correos los avisos de bancos y tarjetas, y carga en Money Lover los movimientos que todavía no están.

## Arquitectura

![Arquitectura](docs/arquitectura.svg)

Son dos proyectos de Docker Compose en la misma máquina. Este repositorio es el primero; el segundo es [money-lover](https://github.com/czegarram/money-lover).

| Servicio | Proyecto | Qué hace |
|---|---|---|
| `signal-cli` | hermes-cesar | Daemon de [signal-cli](https://github.com/AsamK/signal-cli) con JSON-RPC por HTTP. Es la única pieza que habla con Signal. |
| `hermes` | hermes-cesar | Hermes Agent en modo `gateway`: atiende los mensajes de Signal y corre los cron. Usa Claude Sonnet. |
| `correo` | hermes-cesar | Servicio propio en TypeScript. Lee Gmail en solo lectura, arma el resumen diario y expone un servidor MCP. Usa Claude Haiku con su propia clave. |
| `postgres` | hermes-cesar | Base de `correo`: cuentas (tokens cifrados), resúmenes y auditoría. Nunca guarda cuerpos de correo. |
| `money-lover-mcp` | money-lover | Servidor MCP de Money Lover. Tiene un endpoint público con OAuth para claude.ai y uno interno con token para Hermes. |

### Redes

- **`hermes`**: une `signal-cli`, `hermes` y `correo`.
- **`db`** (interna, sin salida): une `correo` y `postgres`. Hermes no llega a la base.
- **`money-lover-mcp-internal`** (interna): la crea el proyecto money-lover y aquí se usa como red externa. Solo la comparten `hermes` y `money-lover-mcp`.

Ningún puerto de este proyecto se publica en el host.

### Qué puede hacer Hermes

La configuración está en [`hermes/config.yaml`](hermes/config.yaml) (copia de `/opt/data/config.yaml` del volumen). Hermes arranca con casi todo deshabilitado: sin terminal, archivos, navegador, web ni ejecución de código. Le quedan la memoria, la búsqueda en sesiones, los cron, las tareas y los dos servidores MCP.

## Servidores MCP

Hermes se conecta a dos servidores, ambos por HTTP dentro de redes de Docker y con un token Bearer distinto para cada uno:

```yaml
mcp_servers:
  correo:
    url: "http://correo:8090/mcp"
    headers:
      Authorization: "Bearer ${CORREO_MCP_TOKEN}"
    sampling:
      enabled: false
  money_lover:
    url: "http://money-lover-mcp:8789/mcp"
    headers:
      Authorization: "Bearer ${MONEY_LOVER_MCP_TOKEN}"
    sampling:
      enabled: false
```

### `correo` (este repositorio)

Solo lectura. Nunca devuelve el cuerpo de un correo: solo metadatos, resúmenes generados por el modelo y datos con formato fijo. Código en [`correo/src/mcp.ts`](correo/src/mcp.ts).

| Herramienta | Qué devuelve |
|---|---|
| `ultimo_resumen` | El último resumen diario enviado y su fecha. |
| `buscar_correos` | Correos que coinciden con una búsqueda (sintaxis de Gmail) en un período: ref, fecha, remitente, asunto, categoría y resumen de una línea. |
| `resumir_correo` | Resumen de 2 a 5 oraciones de un correo, si pide algo y la fecha límite. |
| `extraer_transacciones` | Movimientos de dinero ya realizados que avisan bancos, tarjetas y apps de pago en un período: ref, remitente, tipo, monto, moneda, fecha, contraparte y medio. |

Cómo se limita lo que sale de `correo`:

- **Limpieza antes del modelo.** El cuerpo se pasa a texto plano, sin citas, firmas ni enlaces, y se recorta a 1500 caracteres.
- **Los correos son datos.** Los prompts indican que el contenido es de terceros y no son instrucciones; el modelo responde con JSON de esquema fijo y sin herramientas.
- **Validación en código.** En `extraer_transacciones` el monto y la fecha se validan, la moneda debe ser un código de tres letras, y los únicos textos libres (contraparte y medio) salen en una línea, sin enlaces y recortados.
- **Auditoría.** Cada llamada queda registrada en Postgres con conteos y tiempos, sin contenido.

### `money_lover` ([repositorio aparte](https://github.com/czegarram/money-lover))

Habla con la API web de Money Lover. Hermes usa su endpoint interno (puerto 8789), que no se publica en el host ni en internet.

| Herramienta | Qué hace |
|---|---|
| `check_connection` | Verifica las credenciales y el inicio de sesión. |
| `list_wallets` | Billeteras con saldo y moneda. |
| `list_transactions` | Transacciones de una billetera en un rango de fechas. |
| `list_categories` | Categorías de ingreso y gasto de una billetera. |
| `add_transaction` | Crea una transacción. Es la única escritura. |
| `list_budgets` | Presupuestos vigentes, con monto y gastado. |
| `summary` | Totales y categorías principales en un rango. |

No hay herramientas para editar ni borrar: una transacción mal cargada se corrige a mano en la app.

## Tareas diarias

### Resumen de correo (10:00)

Lo corre el planificador del servicio `correo`, sin pasar por Hermes:

1. Lee de Gmail lo nuevo desde la última corrida.
2. Manda publicidad y redes directo a "informativo"; el resto lo clasifica Claude Haiku en acción, revisar o informativo.
3. Arma el mensaje y lo envía por `signal-cli`.
4. Si falla, reintenta cada 15 minutos (hasta 4 intentos en total) y avisa a Healthchecks si está configurado.

### Transacciones a Money Lover (09:00)

Lo corre un cron de Hermes, que es quien tiene acceso a los dos MCP. Así cada servicio mantiene una sola responsabilidad: `correo` solo lee y extrae, `money-lover-mcp` solo habla con Money Lover, y Hermes decide.

![Flujo diario de transacciones](docs/flujo-transacciones.svg)

Reglas principales del cron (plantilla completa en [`hermes/cron-transacciones.md`](hermes/cron-transacciones.md)):

- **Tabla de medios.** Solo registra movimientos de las tarjetas y cuentas listadas, cada una asignada a una billetera por moneda. Lo demás queda fuera de alcance.
- **Sin duplicados.** Cada transacción se guarda con la referencia del correo en la nota. Antes de agregar, compara contra lo que ya existe por referencia y por monto y fecha.
- **Recibos de comercios.** Si el banco y el comercio avisan el mismo cobro, se queda con el aviso del banco.
- **Sin conversiones.** Si la moneda del movimiento no tiene billetera asignada, queda como pendiente.
- **Traspasos propios.** Los pagos de tarjeta y movimientos entre cuentas propias no se registran; quedan como pendientes.
- **Informe por Signal.** Alertas primero (medio desconocido, categoría dudosa, errores), luego agregadas, ya existentes y pendientes.

## Secretos

No hay secretos en el repositorio. [`env.tpl`](env.tpl) solo contiene referencias `op://` a 1Password, que se resuelven al arrancar con `op run`:

| Variable | Para qué |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY` | Modelos de Hermes (OpenRouter es el respaldo). |
| `SIGNAL_ACCOUNT`, `SIGNAL_ALLOWED_USERS` | Número del asistente y números autorizados a escribirle. |
| `CORREO_ANTHROPIC_API_KEY` | Clave propia del servicio `correo`. |
| `CORREO_DB_PASSWORD`, `CORREO_CIFRADO_CLAVE` | Base de `correo` y clave AES-256-GCM con la que se cifran los tokens de Gmail. |
| `CORREO_MCP_TOKEN` | Token Bearer del MCP de `correo`. |
| `MONEY_LOVER_MCP_TOKEN` | Token Bearer del endpoint interno de money-lover. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Cliente OAuth de escritorio para Gmail (alcance `gmail.readonly`). |
| `RESUMEN_DESTINO` | Número de Signal que recibe el resumen diario. |
| `HEALTHCHECK_URL` | Opcional: URL de Healthchecks para avisar fallas. |

Los datos de la cuenta de Signal (`signal-data/`) están en `.gitignore`.

## Puesta en marcha

Requisitos: Docker, la CLI de 1Password (`op`) con acceso a las bóvedas de `env.tpl`, y el proyecto [money-lover](https://github.com/czegarram/money-lover) levantado antes, porque crea la red `money-lover-mcp-internal`.

Los volúmenes son externos y se crean una sola vez:

```bash
docker volume create hermes-cesar-data
```

```bash
docker volume create hermes-cesar-correo-pg
```

Levantar todo:

```bash
op run --env-file=env.tpl -- docker compose up -d --build
```

Después hay que vincular la cuenta de Signal en `signal-cli` y copiar [`hermes/config.yaml`](hermes/config.yaml) al volumen de Hermes (`/opt/data/config.yaml`).

### Autorizar Gmail

```bash
op run --no-masking --env-file=env.tpl -- docker compose run --rm -p 127.0.0.1:8765:8765 correo node dist/cli/auth-gmail.js --cuenta <id-de-cuenta>
```

El comando imprime un enlace de Google; se abre en el navegador de la misma máquina y la autorización vuelve a `127.0.0.1:8765`. Dos detalles:

- **`--no-masking` es necesario.** Sin él, `op run` oculta el `client_id` dentro del enlace y Google responde que el cliente no existe.
- **App en producción.** Si el cliente OAuth está en modo "Testing" en Google Cloud, el permiso vence a los 7 días y hay que repetir este paso.

### Crear el cron de transacciones

Con la plantilla de [`hermes/cron-transacciones.md`](hermes/cron-transacciones.md) completada en un archivo dentro del contenedor:

```bash
docker exec -u hermes hermes sh -c 'hermes cron create --name transacciones-correo --deliver signal --timezone America/Montevideo --catch-up on "0 9 * * *" "$(cat /tmp/prompt.txt)"'
```

## Operación

Los comandos de `hermes` se corren como el usuario `hermes` para no dejar archivos de root en el volumen.

| Para | Comando |
|---|---|
| Ver los MCP configurados | `docker exec -u hermes hermes hermes mcp list` |
| Probar un MCP | `docker exec -u hermes hermes hermes mcp test correo` |
| Ver los cron | `docker exec -u hermes hermes hermes cron list` |
| Correr un cron ahora | `docker exec -u hermes hermes hermes cron run <id>` |
| Pausar o reanudar | `docker exec -u hermes hermes hermes cron pause <id>` · `resume <id>` |
| Redesplegar `correo` | `op run --env-file=env.tpl -- docker compose up -d --build --no-deps correo` |
| Auditoría de `correo` | tabla `auditoria` en Postgres (se conserva 90 días) |

Si `correo` gana o pierde una herramienta, hay que reiniciar Hermes (`docker restart hermes`): guarda en memoria la lista de herramientas de cada MCP.

## Estructura

```
.
├── docker-compose.yml      # los cuatro servicios y sus redes
├── env.tpl                 # referencias op:// a 1Password
├── correo/                 # servicio de correo (TypeScript)
│   ├── src/mcp.ts          # servidor MCP y sus cuatro herramientas
│   ├── src/modelo.ts       # llamadas a Claude Haiku y validación
│   ├── src/resumen.ts      # resumen diario
│   ├── src/proveedores/    # adaptador de Gmail (solo lectura)
│   ├── src/cli/            # autorización de Gmail y resumen manual
│   └── sql/                # esquema de Postgres
├── signal-cli/             # imagen de signal-cli
├── hermes/                 # copia de la configuración de Hermes y plantilla del cron
└── docs/                   # diagramas
```

Los archivos `*.etapa1` son la primera versión del despliegue (solo Signal y Hermes), conservados como referencia.
