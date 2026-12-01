/**
 * =============================================================
 *  lib/aprobaciones/calipso.js - Lectura de solicitudes de Calipso
 * =============================================================
 *
 *  Calipso es la BD de registro (REGISTRY_DB_*, PostgreSQL).
 *  Se usa el pool compartido de registry-db: solo lectura.
 *
 *  Parametros: $1 tipo transaccion, $2 estado, $3 n1Ids (array),
 *              $4 proveedor (o null), $5 diasAtras (o null),
 *              $7 numeros de documento a omitir (JournalId de la tabla intermedia, ya gestionados)
 *              $6 n1Ids que excluyen la solicitud (ej. insumos excluye las que traen balanceado)
 * =============================================================
 */

'use strict';

const registryDb = require('../registry-db');
const { TIPOS, TIPO_TRANSACCION_ID, ESTADO_PENDIENTE } = require('./config');

const SQL_CABECERA =
  "SELECT S.ID::text                                   AS tag," +
  "       S.NUMERODOCUMENTO                            AS solicitud," +
  "       to_char(to_timestamp(S.FECHAACTUAL::text, 'YYYYMMDDHH24MISSMS')," +
  "               'YYYY-MM-DD\"T\"HH24:MI:SS')           AS fecha," +
  "       S.USUARIO                                    AS solicitante," +
  "       S.NOMBREORIGINANTE                           AS nombre_originante," +
  "       E.CODIGO                                     AS esquema," +
  "       E.DESCRIPCION                                AS esquema_descripcion," +
  "       S.ESTADO                                     AS estado " +
  "FROM V_TRSOLICITUD S " +
  "LEFT JOIN ESQUEMAOPERATIVO E ON E.ID = S.ESQUEMAOPERATIVO_ID " +
  "WHERE S.TIPOTRANSACCION_ID = $1 " +
  "  AND S.ESTADO = $2 " +
  "  AND NOT (S.NUMERODOCUMENTO = ANY($7::text[])) " +
  "  AND ($4::varchar IS NULL OR E.CODIGO = $4) " +
  "  AND ($5::int IS NULL OR left(S.FECHAACTUAL::text, 8) >= to_char(current_date - $5::int, 'YYYYMMDD')) " +
  "  AND NOT EXISTS (" +
  "        SELECT 1 FROM V_ITEMSOLICITUD VX " +
  "        JOIN V_PRODUCTO  VPX ON VPX.ID = VX.REFERENCIA_ID " +
  "        JOIN UD_PRODUCTO UPX ON VPX.BOEXTENSION_ID = UPX.ID " +
  "        WHERE VX.PLACEOWNER_ID = S.ID AND UPX.N1_ID::text = ANY($6::text[])) " +
  "  AND EXISTS (" +
  "        SELECT 1 " +
  "        FROM V_ITEMSOLICITUD VI " +
  "        JOIN V_PRODUCTO  VP ON VP.ID = VI.REFERENCIA_ID " +
  "        JOIN UD_PRODUCTO UP ON VP.BOEXTENSION_ID = UP.ID " +
  "        WHERE VI.PLACEOWNER_ID = S.ID " +
  "          AND UP.N1_ID::text = ANY($3::text[]))";

const SQL_DETALLE =
  "SELECT S.ID::text                       AS tag," +
  "       S.NUMERODOCUMENTO                AS solicitud," +
  "       PIS.CODIGO                       AS piscina," +
  "       PIS.NOMBRE                       AS piscina_nombre," +
  "       VP.CODIGO                        AS articulo," +
  "       VI.NOMBREREFERENCIA              AS articulo_nombre," +
  "       VI.CANTIDAD2_CANTIDAD::text      AS cantidad," +
  "       VU.SIMBOLO                       AS unidad " +
  "FROM V_TRSOLICITUD S " +
  "JOIN V_ITEMSOLICITUD VI              ON VI.PLACEOWNER_ID = S.ID " +
  "JOIN UD_ITEMSOLICITUDALMACEN UIS     ON VI.BOEXTENSION_ID = UIS.ID " +
  "LEFT JOIN UD_PISCINA PIS             ON UIS.PISCINA_ID = PIS.ID " +
  "LEFT JOIN V_UNIDADMEDIDA VU          ON VU.ID = VI.UNIDADMEDIDA_ID " +
  "JOIN V_PRODUCTO VP                   ON VP.ID = VI.REFERENCIA_ID " +
  "JOIN UD_PRODUCTO UP                  ON VP.BOEXTENSION_ID = UP.ID " +
  "LEFT JOIN ESQUEMAOPERATIVO E         ON E.ID = S.ESQUEMAOPERATIVO_ID " +
  "WHERE S.TIPOTRANSACCION_ID = $1 " +
  "  AND S.ESTADO = $2 " +
  "  AND NOT (S.NUMERODOCUMENTO = ANY($7::text[])) " +
  "  AND UP.N1_ID::text = ANY($3::text[]) " +
  "  AND NOT EXISTS (" +
  "        SELECT 1 FROM V_ITEMSOLICITUD VX " +
  "        JOIN V_PRODUCTO  VPX ON VPX.ID = VX.REFERENCIA_ID " +
  "        JOIN UD_PRODUCTO UPX ON VPX.BOEXTENSION_ID = UPX.ID " +
  "        WHERE VX.PLACEOWNER_ID = S.ID AND UPX.N1_ID::text = ANY($6::text[])) " +
  "  AND ($4::varchar IS NULL OR E.CODIGO = $4) " +
  "  AND ($5::int IS NULL OR left(S.FECHAACTUAL::text, 8) >= to_char(current_date - $5::int, 'YYYYMMDD'))";

/**
 * Lee cabecera y detalle de solicitudes pendientes en Calipso.
 * @param {{ tipo: string, proveedor?: string|null, journalIds: string[] }} opts
 * @returns {Promise<{ cabecera: Array, detalle: Array }>}
 */
async function leerSolicitudes({ tipo, proveedor, journalIds }) {
  try {
    const cfg = TIPOS[tipo];
    if (!cfg) {
      throw Object.assign(new Error('Tipo invalido: "' + tipo + '".'), { code: 'INVALID_REQUEST', httpStatus: 400 });
    }
    if (registryDb.dbType() !== 'postgresql') {
      throw new Error('La BD de registro (Calipso) debe ser PostgreSQL.');
    }

    const params = [TIPO_TRANSACCION_ID, ESTADO_PENDIENTE, cfg.n1Ids, proveedor || null, cfg.diasAtras, cfg.excluirSiTiene || [], journalIds || []];

    const [rCab, rDet] = await Promise.all([
      registryDb.runQuery(SQL_CABECERA, params),
      registryDb.runQuery(SQL_DETALLE,  params),
    ]);

    return {
      cabecera: registryDb.extractRows(rCab),
      detalle:  registryDb.extractRows(rDet),
    };
  } catch (err) {
    if (err.code && err.httpStatus) throw err;
    throw Object.assign(
      new Error('Error leyendo Calipso: ' + err.message),
      { code: 'CALIPSO_ERROR', httpStatus: 502 }
    );
  }
}

module.exports = { leerSolicitudes };
