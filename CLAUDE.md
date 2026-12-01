# CLAUDE.md — Dynamic Query Executor API

## Visión General

API REST/JSON que recibe una `connection_id` (referencia a una conexión registrada) y una query SQL, la ejecuta contra el motor de base de datos correspondiente y devuelve el resultado en JSON.

Las credenciales de conexión se almacenan cifradas con AES-256-GCM en una base de datos de registro dedicada. El API nunca expone credenciales en sus respuestas.

---

## Stack

- **Runtime:** Node.js 20+
- **Framework:** Express.js
- **Cifrado:** AES-256-GCM (módulo nativo `crypto` de Node)
- **Drivers de BD:**
  - `mssql` — SQL Server
  - `pg` — PostgreSQL
  - `mysql2` — MySQL / MariaDB
- **BD de registro:** SQL Server o PostgreSQL (configurable por env)

---

## Estructura del Proyecto

```
/
├── server.js                  # Entrada principal — rutas HTTP y middleware
├── lib/
│   ├── registry-db.js         # Pool compartido de la BD de registro (init + helpers)
│   ├── connections.js         # Helpers de credenciales (getCredentials, decodeBase64, formatRow)
│   ├── traces.js              # Trazabilidad — escribe en archivo de log (fire-and-forget)
│   ├── logger.js              # Escritura NDJSON en logs/traces-YYYY-MM-DD.log
│   ├── query-executor.js      # Ejecutor multi-motor (MSSQL, PostgreSQL, MySQL)
│   └── crypto.js              # encrypt / decrypt AES-256-GCM
├── lib/aprobaciones/          # config, calipso, procam, service (aprobaciones pendientes)
├── sql/                       # Scripts T-SQL fijos (pendientes_balanceado / pendientes_insumos)
├── logs/                      # Archivos de traza diarios (auto-generado)
│   └── traces-YYYY-MM-DD.log
├── Documentacion/
│   └── DynamicQuery_API.postman_collection.json
├── .env.example
├── package.json
├── Dockerfile
├── docker-compose.yml
└── CLAUDE.md
```

---

## Endpoints

### Autenticación

Todos los endpoints requieren el header HTTP:
```
X-Api-Key: <valor de API_KEY en .env>
```

### Conexiones — `/api/connections`

| Método | Ruta               | Descripción                            |
|--------|--------------------|----------------------------------------|
| POST   | `/api/connections` | Cifrar credenciales (NO escribe en BD) |

**Body para POST — endpoint de cifrado:**
```json
{
  "host":     "<IP o hostname en Base64>",
  "password": "<contraseña en Base64>",
  "username": "<usuario en Base64 — opcional>"
}
```

- Todos los campos deben enviarse codificados en **Base64** (transporte, no cifrado)
- El endpoint **no escribe en la base de datos** — devuelve los valores cifrados con AES-256-GCM
- El caller es responsable de insertar los valores cifrados en `api_connections`

**Respuesta:**
```json
{
  "success":      true,
  "host_enc":     "<Base64(AES-256-GCM)>",
  "password_enc": "<Base64(AES-256-GCM)>",
  "username_enc": "<Base64(AES-256-GCM)>"
}
```

Los valores devueltos son el resultado AES-256-GCM **codificado en Base64**. El caller los almacena directamente en `api_connections` (`host_enc`, `password_enc`, `username_enc`).

---

### Ejecución de Queries — `/api/query`

| Método | Ruta         | Descripción               |
|--------|--------------|---------------------------|
| POST   | `/api/query` | Ejecutar una query SQL    |

**Body:**
```json
{
  "connection_id": "mi_servidor",
  "database":      "MiBaseDatos",
  "mode":          "read",
  "query":         "SELECT * FROM usuarios WHERE id = $1",
  "params":        [42],
  "fetchSize":     500,
  "timeout":       30000
}
```

- `mode: "read"` → solo permite SELECT
- `mode: "write"` → permite INSERT y UPDATE
- Parámetros posicionales: `$1`, `$2`, `$3`... (se adaptan internamente al driver)

**Respuesta SELECT:**
```json
{
  "success": true,
  "queryType": "SELECT",
  "rowCount": 1,
  "rows": [ { "id": 42, "nombre": "..." } ],
  "executionTimeMs": 35
}
```

**Respuesta INSERT/UPDATE:**
```json
{
  "success": true,
  "queryType": "UPDATE",
  "rowsAffected": 1,
  "executionTimeMs": 12
}
```

---

### Aprobaciones pendientes — `/api/aprobaciones`

| Método | Ruta                            | Descripción                                              |
|--------|---------------------------------|----------------------------------------------------------|
| POST   | `/api/aprobaciones/pendientes`  | Calipso → Procam → solicitudes pendientes con cálculo    |
| POST   | `/api/aprobaciones/solicitudes` | Solo lectura de Calipso agrupada por base (diagnóstico)  |

**Body:** `{ "tipo": "balanceado" | "insumos", "proveedor": "AS" | "RO" | "SA" | "AZ" }` (ambos obligatorios; `proveedor` fuera de esos valores o ausente = 400).

- `proveedor` es el código del esquema operativo de Calipso y define la base Procam (`lib/aprobaciones/config.js`): AS→Procam45, RO→Procam41, SA→Procam40, AZ→Procam39.
- Calipso es la BD de registro (`REGISTRY_DB_*`). Las credenciales de Procam salen de la conexión `PROCAM_CONNECTION_ID` en `TABLE_CONNECTIONS`.
- Antes de leer Calipso se leen de `HandheldPsg.dbo.Cam_SolicitudesAprobacion` todos los `JournalId` (aprobados o no; `lib/aprobaciones/handheld.js`, credenciales `HANDHELD_*`). Calipso devuelve solo solicitudes en estado `A` cuyo `NUMERODOCUMENTO` **no** esté en esa lista. Si falla esa lectura → 502 `HANDHELD_ERROR`; si la tabla está vacía no se excluye nada.
- **Autoaprobación (solo `pendientes`, solo balanceado):** las filas de `excluidas` con motivo "Sin excedente" (cálculo completo y `EXCEDENTE <= 0`) se registran en `Cam_SolicitudesAprobacion` ejecutando el SP `HandheldPsg.dbo.Cam_SP_RegistroCamaronera(@diario=solicitud, @camaronera=proyecto, @piscina, @aprobado=1)` una vez por solicitud (el SP fija `NoAprobado=0` y `FechaEnvio=GETDATE()`; el usuario del API no tiene INSERT directo en la tabla); si el `JournalId` ya existe no se vuelve a registrar (`handheld.registrarAprobadas`). Si la misma solicitud tiene otra fila con excedente no se aprueba. Se apaga con `HANDHELD_AUTOAPROBAR=false` (por defecto `true`). El resultado va en `resumen.autoAprobadas` (`habilitado`, `candidatas`, `insertadas`, `yaExistian`), cada fila afectada trae `autoAprobada: true`, y un fallo del insert no corta la respuesta (advertencia `HANDHELD_INSERT_ERROR`). Se necesita permiso EXECUTE del usuario `HANDHELD_USER` sobre ese SP.
- El cálculo corre como script T-SQL fijo en `sql/` (`pendientes_balanceado.sql`, `pendientes_insumos.sql`) vía `runMssqlScript()` de `lib/query-executor.js`. Nunca se arma SQL con texto del request.
- Cada fila de `excluidas` trae `proveedor` y `proyecto` (AS = AguaDulce, etc.). Si falla una base Procam no se corta: va en `resumen.porBase[].ok=false` + advertencia `BASE_PROCAM_ERROR`. Si fallan todas → 502 `PROCAM_ERROR`. Si falla Calipso → 502 `CALIPSO_ERROR`.
- `pendientes_balanceado.sql` replica `dbo.funcfca` (el usuario de la API no tiene EXECUTE). Si `funcfca` cambia en Procam, actualizar ese bloque. Sin SELECT sobre `dbo.COS` el FCA se calcula sin raleos y se devuelve la advertencia `FCA_SIN_RALEOS`.

## Trazabilidad

Cada request se registra automáticamente en un archivo de log diario. **No hay escritura en BD.**

- **Ruta:** `logs/traces-YYYY-MM-DD.log`
- **Formato:** NDJSON (una línea JSON por traza)
- **Rotación:** diaria automática
- **IP:** enmascarada en Base64 antes de escribir (`traces.js → maskIp()`)
- El directorio `logs/` se crea automáticamente si no existe

> No existen endpoints HTTP para consultar o limpiar trazas — el acceso a los logs es directo al sistema de archivos.

---

## Variables de Entorno (`.env`)

```env
# Servidor
PORT=3000
NODE_ENV=development

# Seguridad
API_KEY=test-api-key-123

# Clave AES-256-GCM para cifrar credenciales (OBLIGATORIA)
# Generar con: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
ENCRYPTION_KEY=<64 chars hex>

# Comandos SQL bloqueados
BLOCKED_SQL_COMMANDS=DROP,TRUNCATE,ALTER,CREATE,GRANT,REVOKE,DELETE

# Timeouts
CONNECTION_TIMEOUT=10000
QUERY_TIMEOUT=30000

# BD de registro (donde se guarda api_connections)
REGISTRY_DB_TYPE=mssql
REGISTRY_DB_HOST=localhost
REGISTRY_DB_PORT=1433
REGISTRY_DB_NAME=DynamicQueryRegistry
REGISTRY_DB_USER=usuario
REGISTRY_DB_PASSWORD=password

# Nombre de la tabla de conexiones (configurable)
TABLE_CONNECTIONS=api_connections

# Aprobaciones pendientes
PROCAM_CONNECTION_ID=procam_sql   # connection_id del servidor SQL Server con las bases Procam
APROBACIONES_TIMEOUT=120000
HANDHELD_HOST=            # SQL Server con HandheldPsg (tabla intermedia de aprobaciones)
HANDHELD_PORT=1433
HANDHELD_DB=HandheldPsg
HANDHELD_USER=
HANDHELD_PASSWORD=
HANDHELD_AUTOAPROBAR=true  # false = no registrar balanceado sin excedente como aprobado
```

---

## BD de Registro

Al iniciar, el servidor crea automáticamente la tabla si no existe:

- **`api_connections`** (nombre configurable via `TABLE_CONNECTIONS`) — almacena las conexiones registradas con credenciales cifradas

> **No existe tabla `api_traces`** — las trazas van exclusivamente al archivo de log.

**Esquema de `api_connections`:**
```sql
-- PostgreSQL
CREATE TABLE IF NOT EXISTS api_connections (
  connection_id VARCHAR(100) NOT NULL PRIMARY KEY,
  label         VARCHAR(200),
  db_type       VARCHAR(20)  NOT NULL,
  host          VARCHAR(255) NOT NULL,
  port          INTEGER      NOT NULL,
  username_enc  TEXT         NOT NULL,
  password_enc  TEXT         NOT NULL,
  created_at    VARCHAR(30)  NOT NULL,
  updated_at    VARCHAR(30)  NOT NULL
);
```

---

## Cómo Levantar

```bash
# 1. Copiar y completar variables de entorno
copy .env.example .env

# 2. Generar ENCRYPTION_KEY y pegarla en .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 3. Instalar dependencias
npm install

# 4. Iniciar
npm start
```

---

## Seguridad

- Todas las rutas requieren `X-Api-Key` en el header HTTP.
- Las credenciales de conexión se cifran con AES-256-GCM antes de guardarse. Nunca se exponen en respuestas.
- Comandos SQL destructivos bloqueados por defecto (`DROP`, `TRUNCATE`, `ALTER`, etc.), configurable por env.
- El modo `"read"` impide ejecución accidental de escrituras.
- Las IPs se enmascaran en Base64 en los logs — nunca en texto plano fuera de la BD.
- Las credenciales nunca se loguean — solo fluyen en memoria durante el ciclo de vida del request.

---

## Instrucciones para IA

Al trabajar en este repositorio:

1. Leer este `CLAUDE.md` completo antes de modificar código.
2. Verificar `package.json` antes de agregar dependencias.
3. El driver prioritario es `mssql` (SQL Server).
4. Toda lógica de ejecución de queries va en `lib/query-executor.js`.
5. Las credenciales nunca deben aparecer en logs ni en respuestas HTTP.
6. Cada función debe tener `try/catch` y propagar errores con `code` y `httpStatus`.
7. POST `/api/connections` es un endpoint de **solo cifrado** — no escribe en BD.
8. Las trazas van **solo al archivo de log** (`lib/logger.js`) — no hay tabla `api_traces` en BD.
9. El nombre de la tabla de conexiones se toma de `TABLE_CONNECTIONS` (env) via `tableConnections()` en `registry-db.js` — nunca hardcodear el nombre.
10. `lib/connections.js` exporta `decodeBase64` para uso en `server.js` (POST /api/connections).
