/**
 * =============================================================
 *  lib/aprobaciones/procam.js - Calculo en una base Procam
 * =============================================================
 *
 *  Ejecuta el script T-SQL fijo (carpeta /sql) conectado a la
 *  base Procam del grupo. Las credenciales salen de la conexion
 *  registrada (PROCAM_CONNECTION_ID); nunca se loguean.
 * =============================================================
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const connections = require('../connections');
const { runMssqlScript, sql } = require('../query-executor');
const { TIPOS, PROCAM_CONNECTION_ID, APROBACIONES_TIMEOUT } = require('./config');

const SQL_DIR = path.join(__dirname, '..', '..', 'sql');
const _cacheScripts = {};

/** Lee el script de disco una sola vez (nunca se arma con texto del request). */
function cargarScript(nombre) {
  try {
    if (!_cacheScripts[nombre]) {
      _cacheScripts[nombre] = fs.readFileSync(path.join(SQL_DIR, nombre), 'utf8');
    }
    return _cacheScripts[nombre];
  } catch (err) {
    throw Object.assign(
      new Error('No se pudo leer el script "' + nombre + '": ' + err.message),
      { code: 'PROCAM_ERROR', httpStatus: 502 }
    );
  }
}

function pad(n) { return String(n).padStart(2, '0'); }

/**
 * Convierte los Date de un recordset a texto sin corrimiento de zona:
 *   DATE     -> YYYY-MM-DD
 *   DATETIME -> YYYY-MM-DDTHH:MM:SS
 * (el driver entrega las fechas como UTC, por eso se usan los getters UTC)
 */
function normalizarFechas(recordset) {
  const cols = recordset.columns || {};
  return recordset.map(function(row) {
    const out = {};
    Object.keys(row).forEach(function(k) {
      const v = row[k];
      if (v instanceof Date) {
        const f = v.getUTCFullYear() + '-' + pad(v.getUTCMonth() + 1) + '-' + pad(v.getUTCDate());
        const esSoloFecha = cols[k] && cols[k].type === sql.Date;
        out[k] = esSoloFecha
          ? f
          : f + 'T' + pad(v.getUTCHours()) + ':' + pad(v.getUTCMinutes()) + ':' + pad(v.getUTCSeconds());
      } else {
        out[k] = v;
      }
    });
    return out;
  });
}

/**
 * Calcula las solicitudes de un grupo en su base Procam.
 * @param {{ tipo, base, proyecto, cabecera: Array, detalle: Array }} opts
 * @returns {Promise<{ resultados: Array, excluidas: Array }>}
 */
async function calcularEnBase({ tipo, base, proyecto, cabecera, detalle }) {
  try {
    const cfg = TIPOS[tipo];
    const script = cargarScript(cfg.script);

    let creds;
    try {
      creds = await connections.getCredentials(PROCAM_CONNECTION_ID);
    } catch (err) {
      throw Object.assign(new Error(err.message), { code: 'PROCAM_ERROR', httpStatus: 502 });
    }

    const r = await runMssqlScript({
      host:     creds.host,
      port:     creds.port,
      database: base,
      username: creds.username,
      password: creds.password,
      script,
      timeout:  APROBACIONES_TIMEOUT,
      inputs: [
        { name: 'proyecto',  type: sql.NVarChar(100),     value: proyecto },
        { name: 'cabecera',  type: sql.NVarChar(sql.MAX), value: JSON.stringify(cabecera) },
        { name: 'detalle',   type: sql.NVarChar(sql.MAX), value: JSON.stringify(detalle) },
      ],
    });

    const flag = r.recordsets[2] && r.recordsets[2][0];
    return {
      resultados: normalizarFechas(r.recordsets[0] || []),
      excluidas:  normalizarFechas(r.recordsets[1] || []),
      // balanceado: false si el usuario no puede leer COS (FCA calculado sin raleos)
      fcaIncluyeRaleos: flag ? !!flag.fca_incluye_raleos : undefined,
    };
  } catch (err) {
    if (err.code === 'PROCAM_ERROR') throw err;
    throw Object.assign(
      new Error('Error en base ' + base + ': ' + err.message),
      { code: 'PROCAM_ERROR', httpStatus: 502 }
    );
  }
}

module.exports = { calcularEnBase };
