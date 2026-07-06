/**
 * =============================================================
 *  lib/registry-db.js - Capa compartida de base de datos
 * =============================================================
 *
 *  Gestiona el pool de conexion a la BD de registro y crea
 *  la tabla de conexiones al iniciar.
 *
 *  Variables de entorno:
 *    REGISTRY_DB_TYPE     -- mssql | postgresql
 *    REGISTRY_DB_HOST
 *    REGISTRY_DB_PORT
 *    REGISTRY_DB_NAME
 *    REGISTRY_DB_USER
 *    REGISTRY_DB_PASSWORD
 *    TABLE_CONNECTIONS    -- nombre de la tabla de conexiones (default: api_connections)
 * =============================================================
 */

'use strict';

const sql = require('mssql');
let pg;
try { pg = require('pg'); } catch { pg = null; }

// -- Nombre de tabla configurable via entorno ------------------
const TABLE_CONNECTIONS = process.env.TABLE_CONNECTIONS || 'api_connections';

// -- Config desde .env -----------------------------------------
const REGISTRY = {
  type:     (process.env.REGISTRY_DB_TYPE     || 'mssql').toLowerCase(),
  host:      process.env.REGISTRY_DB_HOST     || '',
  port:  parseInt(process.env.REGISTRY_DB_PORT ||
           (process.env.REGISTRY_DB_TYPE === 'postgresql' ? '5432' : '1433')),
  database:  process.env.REGISTRY_DB_NAME     || '',
  user:      process.env.REGISTRY_DB_USER     || '',
  password:  process.env.REGISTRY_DB_PASSWORD || '',
};

let _pool = null;

// -- Init -----------------------------------------------------
async function init() {
  var missing = [];
  if (!REGISTRY.host)     missing.push('REGISTRY_DB_HOST');
  if (!REGISTRY.database) missing.push('REGISTRY_DB_NAME');
  if (!REGISTRY.user)     missing.push('REGISTRY_DB_USER');
  if (!REGISTRY.password) missing.push('REGISTRY_DB_PASSWORD');
  if (missing.length) {
    throw new Error('Faltan variables de entorno: ' + missing.join(', '));
  }

  if (REGISTRY.type === 'mssql') {
    _pool = await sql.connect({
      user: REGISTRY.user, password: REGISTRY.password,
      server: REGISTRY.host, port: REGISTRY.port,
      database: REGISTRY.database,
      options: { encrypt: false, trustServerCertificate: true },
      connectionTimeout: 10000,
      pool: { min: 1, max: 5, idleTimeoutMillis: 30000 }
    });
    await _pool.request().query('SELECT 1');
    var chkMssql = await _pool.request().query(
      "SELECT 1 AS existe FROM sys.objects" +
      " WHERE object_id = OBJECT_ID(N'dbo." + TABLE_CONNECTIONS + "') AND type = N'U'"
    );
    if (!chkMssql.recordset || chkMssql.recordset.length === 0) {
      throw new Error('La tabla "' + TABLE_CONNECTIONS + '" no existe en la BD de registro. Pedile al DBA que la cree antes de iniciar el servicio.');
    }

  } else if (REGISTRY.type === 'postgresql') {
    if (!pg) throw new Error('Driver "pg" no instalado. Ejecuta: npm install pg');
    _pool = new pg.Pool({
      host: REGISTRY.host, port: REGISTRY.port,
      database: REGISTRY.database,
      user: REGISTRY.user, password: REGISTRY.password,
      max: 5, connectionTimeoutMillis: 10000
    });
    await _pool.query('SELECT 1');
    var chkPg = await _pool.query(
      'SELECT to_regclass($1) AS oid',
      ['public.' + TABLE_CONNECTIONS]
    );
    if (!chkPg.rows[0].oid) {
      throw new Error('La tabla "' + TABLE_CONNECTIONS + '" no existe en la BD de registro. Pedile al DBA que la cree antes de iniciar el servicio.');
    }

  } else {
    throw new Error('REGISTRY_DB_TYPE invalido: "' + REGISTRY.type + '". Use: mssql | postgresql');
  }

  console.log('[Registry] Conectado -> ' + REGISTRY.type + '://' + REGISTRY.host + ':' + REGISTRY.port + '/' + REGISTRY.database);
  console.log('[Registry] Tabla ' + TABLE_CONNECTIONS + ' verificada y lista');
}

// -- Helpers compartidos --------------------------------------
async function runQuery(queryStr, params) {
  params = params || [];
  if (!_pool) throw new Error('Registry DB no inicializada. Llama a init() primero.');

  if (REGISTRY.type === 'mssql') {
    var req = _pool.request();
    params.forEach(function(val, i) { req.input('p' + (i + 1), val == null ? null : val); });
    var mssqlQuery = queryStr.replace(/\$(\d+)/g, '@p$1');
    return await req.query(mssqlQuery);
  } else {
    return await _pool.query(queryStr, params);
  }
}

function extractRows(result) {
  return REGISTRY.type === 'mssql' ? (result.recordset || []) : (result.rows || []);
}

function extractRowsAffected(result) {
  if (REGISTRY.type === 'mssql') {
    return Array.isArray(result.rowsAffected) ? result.rowsAffected[0] : 0;
  }
  return result.rowCount || 0;
}

function dbType() { return REGISTRY.type; }
function dbInfo() { return REGISTRY.type + '://' + REGISTRY.host + ':' + REGISTRY.port + '/' + REGISTRY.database; }
function tableConnections() { return TABLE_CONNECTIONS; }

module.exports = { init, runQuery, extractRows, extractRowsAffected, dbType, dbInfo, tableConnections };
