/**
 * =============================================================
 *  lib/aprobaciones/handheld.js - Tabla intermedia de aprobaciones
 * =============================================================
 *
 *  Lee de HandheldPsg (SQL Server) todos los JournalId de
 *  Cam_SolicitudesAprobacion (aprobados o no: ya fueron gestionados).
 *  Calipso luego devuelve las solicitudes en estado pendiente cuyo
 *  numero de documento NO este en esa lista.
 *  Tambien registra como aprobadas (via SP, sin duplicar) las solicitudes
 *  de balanceado sin excedente (HANDHELD_AUTOAPROBAR, true por defecto).
 *
 *  Credenciales: variables HANDHELD_* (nunca se loguean).
 * =============================================================
 */

'use strict';

const { runMssqlScript, sql } = require('../query-executor');
const { HANDHELD } = require('./config');

function errorHandheld(msg, cause) {
  return Object.assign(new Error(msg + (cause ? ': ' + cause : '')), { code: 'HANDHELD_ERROR', httpStatus: 502 });
}

/**
 * Devuelve todos los JournalId (sin repetir) de la tabla intermedia.
 * @returns {Promise<string[]>}
 */
async function leerJournalIds() {
  try {
    if (!HANDHELD.host || !HANDHELD.username || !HANDHELD.password) {
      throw errorHandheld('Falta configurar HANDHELD_HOST / HANDHELD_USER / HANDHELD_PASSWORD');
    }
    const r = await runMssqlScript({
      host:     HANDHELD.host,
      port:     HANDHELD.port,
      database: HANDHELD.database,
      username: HANDHELD.username,
      password: HANDHELD.password,
      timeout:  HANDHELD.timeout,
      // Nombre de tabla fijo (config), nunca texto del request.
      script:
        'SET NOCOUNT ON; ' +
        'SELECT DISTINCT LTRIM(RTRIM(JournalId)) AS JournalId ' +
        'FROM dbo.' + HANDHELD.tabla + ' ' +
        'WHERE JournalId IS NOT NULL;',
    });
    return (r.recordsets[0] || []).map(function(x) { return x.JournalId; }).filter(Boolean);
  } catch (err) {
    if (err.code && err.httpStatus) throw err;
    throw errorHandheld('Error leyendo la tabla intermedia de aprobaciones', err.message);
  }
}

/**
 * Registra como aprobadas (@aprobado=1) las solicitudes indicadas ejecutando el SP
 * Cam_SP_RegistroCamaronera una vez por solicitud (el SP fija NoAprobado=0 y FechaEnvio=GETDATE()).
 * Si el JournalId ya existe en la tabla NO se vuelve a registrar.
 * @param {Array<{ JournalId: string, Camaronera: string, Piscina: string }>} filas
 * @returns {Promise<{ insertadas: string[], yaExistian: number }>}
 */
async function registrarAprobadas(filas) {
  try {
    if (!filas || filas.length === 0) return { insertadas: [], yaExistian: 0 };
    if (!HANDHELD.host || !HANDHELD.username || !HANDHELD.password) {
      throw errorHandheld('Falta configurar HANDHELD_HOST / HANDHELD_USER / HANDHELD_PASSWORD');
    }
    // Nombres fijos (config), nunca texto del request. El usuario no tiene INSERT directo en la tabla:
    // se registra con el SP, que tambien rechaza (Exito=0) los JournalId que ya existen.
    const T  = 'dbo.' + HANDHELD.tabla;
    const SP = 'dbo.' + HANDHELD.spRegistro;
    const r = await runMssqlScript({
      host:     HANDHELD.host,
      port:     HANDHELD.port,
      database: HANDHELD.database,
      username: HANDHELD.username,
      password: HANDHELD.password,
      timeout:  HANDHELD.timeout,
      script:
        'SET NOCOUNT ON;\n' +
        'DECLARE @p TABLE (n int IDENTITY(1,1), JournalId varchar(20), Camaronera varchar(20), Piscina varchar(20));\n' +
        'INSERT INTO @p (JournalId, Camaronera, Piscina)\n' +
        'SELECT j.JournalId, MAX(j.Camaronera), MAX(j.Piscina)\n' +
        'FROM OPENJSON(@filas) WITH (\n' +
        "  JournalId  varchar(20) '$.JournalId',\n" +
        "  Camaronera varchar(20) '$.Camaronera',\n" +
        "  Piscina    varchar(20) '$.Piscina') j\n" +
        "WHERE j.JournalId IS NOT NULL AND j.JournalId <> ''\n" +
        '  AND NOT EXISTS (SELECT 1 FROM ' + T + ' t WHERE t.JournalId = j.JournalId)\n' +
        'GROUP BY j.JournalId;\n' +
        'DECLARE @ok TABLE (JournalId varchar(20));\n' +
        'DECLARE @res TABLE (Exito bit, Mensaje varchar(500));\n' +
        'DECLARE @i int = 1, @max int = (SELECT COUNT(*) FROM @p), @d varchar(20), @c varchar(20), @s varchar(20);\n' +
        'WHILE @i <= @max\n' +
        'BEGIN\n' +
        '  SELECT @d = JournalId, @c = Camaronera, @s = Piscina FROM @p WHERE n = @i;\n' +
        '  DELETE FROM @res;\n' +
        '  BEGIN TRY\n' +
        '    INSERT INTO @res EXEC ' + SP + ' @diario = @d, @camaronera = @c, @piscina = @s, @aprobado = 1;\n' +
        '    IF NOT EXISTS (SELECT 1 FROM @res WHERE Exito = 0) INSERT INTO @ok (JournalId) VALUES (@d);\n' +
        '  END TRY\n' +
        '  BEGIN CATCH\n' +
        '    IF ERROR_NUMBER() NOT IN (2601, 2627) THROW;\n' + // 2601/2627: otro request lo inserto a la vez
        '  END CATCH\n' +
        '  SET @i = @i + 1;\n' +
        'END\n' +
        'SELECT JournalId FROM @ok;',
      inputs: [
        { name: 'filas', type: sql.NVarChar(sql.MAX), value: JSON.stringify(filas) },
      ],
    });
    const insertadas = (r.recordsets[0] || []).map(function(x) { return String(x.JournalId).trim(); });
    return { insertadas, yaExistian: Math.max(0, new Set(filas.map(function(f) { return f.JournalId; })).size - insertadas.length) };
  } catch (err) {
    if (err.code && err.httpStatus) throw err;
    throw errorHandheld('Error registrando aprobaciones en la tabla intermedia', err.message);
  }
}

module.exports = { leerJournalIds, registrarAprobadas };
