'use strict';

// Esquema operativo (E.CODIGO) -> base Procam / proyecto
const MAPA_ESQUEMAS = {
  AS: { base: 'Procam45', proyecto: 'AguaDulce' },
  RO: { base: 'Procam41', proyecto: 'El Roble' },
  SA: { base: 'Procam40', proyecto: 'Sarigua' },
  AZ: { base: 'Procam39', proyecto: 'Los Azules' },
};

// Tipo de solicitud -> categoria de producto en Calipso + script de calculo
const TIPOS = {
  balanceado: {
    n1Ids: ['3bfe8ed4-6fda-473a-9fe5-8be7027b943e'], // POR CONFIRMAR con 02.02.0007
    script: 'pendientes_balanceado.sql',
    diasAtras: 120,                                // corte de fecha en Calipso (mismo del SELECT final)
    ordenarPor: 'EXCEDENTE',
  },
  insumos: {
    n1Ids: [
      'e49efca4-8f96-4a70-9f1b-837f5cee1c7c',
      '898c1bb0-89a7-4305-9c61-b0e712f5852c',
      '8d8e337c-2a5c-4c8b-a5d4-12df325340e2',
      '2b7826b7-970c-4c9d-9993-f006f52d13b3',
      '303f2ce0-b699-4f8e-a90f-8467d62c5716',
      'aec1bb54-a8c7-40c9-8c35-110f852a47a4',
      '48ef1a4c-f44b-4054-b427-eb3ae8b4246b',
      '2c3ec275-974b-41a2-b942-ce70d39c8aad',
    ],
    script: 'pendientes_insumos.sql',
    diasAtras: null,                               // sin corte
    excluirSiTiene: null,                          // se completa abajo: si trae un producto de balanceado, es balanceado
    ordenarPor: 'costoinsumohasActual',
  },
};

// Una solicitud con algun producto de balanceado (02) se trata como balanceado y no como insumos
TIPOS.insumos.excluirSiTiene = TIPOS.balanceado.n1Ids;

const TIPO_TRANSACCION_ID = '{3882A508-9B6A-4C8A-B19E-954213F1DA7D}';
const ESTADO_PENDIENTE    = 'A';                   // confirmar que 'A' = pendiente de aprobacion

// connection_id (en la tabla de conexiones) del servidor SQL Server de las Procam
const PROCAM_CONNECTION_ID = process.env.PROCAM_CONNECTION_ID || 'procam_sql';
const APROBACIONES_TIMEOUT = parseInt(process.env.APROBACIONES_TIMEOUT) || 120000;

// Tabla intermedia de aprobaciones (SQL Server HandheldPsg). Credenciales solo por entorno.
const HANDHELD = {
  host:     process.env.HANDHELD_HOST || '',
  port:     parseInt(process.env.HANDHELD_PORT) || 1433,
  database: process.env.HANDHELD_DB || 'HandheldPsg',
  username: process.env.HANDHELD_USER || '',
  password: process.env.HANDHELD_PASSWORD || '',
  tabla:    'Cam_SolicitudesAprobacion',
  spRegistro: 'Cam_SP_RegistroCamaronera',   // SP que registra la aprobacion (el usuario no tiene INSERT directo)
  timeout:  parseInt(process.env.HANDHELD_TIMEOUT) || 30000,
  // Balanceado sin excedente se registra solo como aprobado en la tabla intermedia.
  // Activo por defecto; solo se apaga con HANDHELD_AUTOAPROBAR=false.
  autoAprobar: String(process.env.HANDHELD_AUTOAPROBAR || 'true').trim().toLowerCase() !== 'false',
};

module.exports = {
  MAPA_ESQUEMAS, TIPOS, TIPO_TRANSACCION_ID, ESTADO_PENDIENTE, HANDHELD,
  PROCAM_CONNECTION_ID, APROBACIONES_TIMEOUT,
};
