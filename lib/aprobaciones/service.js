/**
 * =============================================================
 *  lib/aprobaciones/service.js - Orquestacion Calipso -> Procam
 * =============================================================
 */

'use strict';

const { MAPA_ESQUEMAS, TIPOS, HANDHELD } = require('./config');
const calipso = require('./calipso');
const procam  = require('./procam');
const handheld = require('./handheld');

function invalido(msg) {
  return Object.assign(new Error(msg), { code: 'INVALID_REQUEST', httpStatus: 400 });
}

/** Valida y normaliza tipo y proveedor. */
function validar({ tipo, proveedor }) {
  const t = typeof tipo === 'string' ? tipo.trim().toLowerCase() : '';
  if (!t || !TIPOS[t]) {
    throw invalido('tipo requerido: ' + Object.keys(TIPOS).map(function(k) { return '"' + k + '"'; }).join(' | ') + '.');
  }
  const valores = Object.keys(MAPA_ESQUEMAS).join(', ');
  const p = (proveedor === undefined || proveedor === null) ? '' : String(proveedor).trim().toUpperCase();
  if (!p) {
    throw invalido('proveedor requerido. Valores: ' + valores + '.');
  }
  if (!MAPA_ESQUEMAS[p]) {
    throw invalido('proveedor invalido: "' + p + '". Valores: ' + valores + '.');
  }
  return { tipo: t, proveedor: p };
}

/**
 * Paso 1: lee Calipso y agrupa por base Procam.
 * @returns {{ grupos: Array, sinMapa: Array, totalCabecera: number, advertencias: Array }}
 */
async function leerYAgrupar(opts) {
  const { tipo, proveedor } = validar(opts);
  // 1) Tabla intermedia: JournalId ya gestionados  2) Calipso: pendientes (estado A) que NO estan en esa lista
  const journalIds = await handheld.leerJournalIds();
  const { cabecera, detalle } = await calipso.leerSolicitudes({ tipo, proveedor, journalIds });

  const porEsquema = {};
  const sinMapa = [];
  cabecera.forEach(function(c) {
    const esq = c.esquema ? String(c.esquema).trim().toUpperCase() : null;
    if (!esq || !MAPA_ESQUEMAS[esq]) { sinMapa.push(c); return; }
    (porEsquema[esq] = porEsquema[esq] || { cabecera: [], tags: {} });
    porEsquema[esq].cabecera.push(c);
    porEsquema[esq].tags[c.tag] = true;
  });

  const advertencias = [];
  const grupos = Object.keys(porEsquema).map(function(esq) {
    const g = porEsquema[esq];
    const det = detalle.filter(function(d) { return g.tags[d.tag]; });
    det.forEach(function(d) {
      const pref = d.piscina ? String(d.piscina).trim().slice(0, 2).toUpperCase() : '';
      if (pref !== esq) {
        advertencias.push({ code: 'PISCINA_NO_CORRESPONDE_AL_ESQUEMA', solicitud: d.solicitud, piscina: d.piscina, esquema: esq });
      }
    });
    return {
      proveedor: esq,
      base:      MAPA_ESQUEMAS[esq].base,
      proyecto:  MAPA_ESQUEMAS[esq].proyecto,
      cabecera:  g.cabecera,
      detalle:   det,
    };
  });

  return { tipo, proveedor, grupos, sinMapa, totalCabecera: cabecera.length, advertencias };
}

/** POST /api/aprobaciones/solicitudes — solo lectura de Calipso. */
async function solicitudes(opts) {
  try {
    const r = await leerYAgrupar(opts);
    return {
      tipo: r.tipo,
      proveedor: r.proveedor,
      bases: r.grupos,
      sinMapa: r.sinMapa,
    };
  } catch (err) {
    throw Object.assign(err, { code: err.code || 'INTERNAL_ERROR', httpStatus: err.httpStatus || 500 });
  }
}

/** POST /api/aprobaciones/pendientes — flujo completo. */
async function pendientes(opts) {
  try {
    const r = await leerYAgrupar(opts);
    const cfg = TIPOS[r.tipo];

    const settled = await Promise.allSettled(r.grupos.map(function(g) {
      return procam.calcularEnBase({
        tipo: r.tipo, base: g.base, proyecto: g.proyecto, cabecera: g.cabecera, detalle: g.detalle,
      });
    }));

    let resultados = [];
    let excluidas = [];
    const advertencias = r.advertencias.slice();
    const porBase = [];

    settled.forEach(function(s, i) {
      const g = r.grupos[i];
      const info = { proveedor: g.proveedor, base: g.base, proyecto: g.proyecto, solicitudes: g.cabecera.length };
      if (s.status === 'fulfilled') {
        resultados = resultados.concat(s.value.resultados);
        excluidas = excluidas.concat(s.value.excluidas.map(function(e) { return Object.assign({ proveedor: g.proveedor, proyecto: g.proyecto, base: g.base }, e); }));
        info.resultados = s.value.resultados.length;
        info.excluidas = s.value.excluidas.length;
        info.ok = true;
        if (s.value.fcaIncluyeRaleos === false) {
          advertencias.push({ code: 'FCA_SIN_RALEOS', base: g.base, proveedor: g.proveedor,
            message: 'El usuario de Procam no puede leer dbo.COS: el FCA se calculo sin raleos.' });
        }
      } else {
        info.resultados = 0;
        info.excluidas = 0;
        info.ok = false;
        info.error = s.reason && s.reason.message;
        advertencias.push({ code: 'BASE_PROCAM_ERROR', base: g.base, proveedor: g.proveedor, message: info.error });
      }
      porBase.push(info);
    });

    if (r.grupos.length > 0 && porBase.every(function(b) { return !b.ok; })) {
      throw Object.assign(
        new Error('Fallaron todas las bases Procam: ' + porBase.map(function(b) { return b.base + ' (' + b.error + ')'; }).join('; ')),
        { code: 'PROCAM_ERROR', httpStatus: 502 }
      );
    }

    resultados.sort(function(a, b) { return (b[cfg.ordenarPor] || 0) - (a[cfg.ordenarPor] || 0); });

    // Balanceado sin excedente: se registra como aprobado en la tabla intermedia (sin reinsertar los existentes)
    const autoAprobadas = { habilitado: HANDHELD.autoAprobar, candidatas: 0, insertadas: [], yaExistian: 0 };
    const enResultados = {};
    resultados.forEach(function(x) { enResultados[String(x.SOLICITUD || x.solicitud).trim()] = true; });
    // Si la misma solicitud tiene otra fila con excedente (en resultados), no se aprueba sola
    const candidatas = excluidas.filter(function(e) {
      if (!(e.autoaprobar === true || e.autoaprobar === 1) || enResultados[String(e.solicitud).trim()]) return false;
      // El SP recibe varchar(20): solo se envian valores completos y que quepan
      return [e.solicitud, e.proyecto, e.piscina].every(function(v) {
        const t = v === null || v === undefined ? '' : String(v).trim();
        return t.length > 0 && t.length <= 20;
      });
    });
    excluidas.forEach(function(e) { delete e.autoaprobar; }); // columna interna, no se expone
    autoAprobadas.candidatas = candidatas.length;
    if (HANDHELD.autoAprobar && candidatas.length > 0) {
      try {
        const reg = await handheld.registrarAprobadas(candidatas.map(function(e) {
          return { JournalId: String(e.solicitud).trim(), Camaronera: String(e.proyecto).trim(), Piscina: String(e.piscina).trim() };
        }));
        autoAprobadas.insertadas = reg.insertadas;
        autoAprobadas.yaExistian = reg.yaExistian;
        candidatas.forEach(function(e) { e.autoAprobada = true; });
      } catch (err) {
        advertencias.push({ code: 'HANDHELD_INSERT_ERROR', message: err.message });
      }
    }

    return {
      tipo: r.tipo,
      proveedor: r.proveedor,
      resumen: { solicitudesCalipso: r.totalCabecera, solicitudesSinMapa: r.sinMapa.length, porBase: porBase, autoAprobadas: autoAprobadas },
      resultados, excluidas, advertencias,
    };
  } catch (err) {
    throw Object.assign(err, { code: err.code || 'INTERNAL_ERROR', httpStatus: err.httpStatus || 500 });
  }
}

module.exports = { pendientes, solicitudes };
