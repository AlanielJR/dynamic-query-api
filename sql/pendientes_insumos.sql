SET NOCOUNT ON;

CREATE TABLE #requisiciones (n VARCHAR(100) COLLATE DATABASE_DEFAULT, tag VARCHAR(100) COLLATE DATABASE_DEFAULT,
    piscina VARCHAR(100) COLLATE DATABASE_DEFAULT, ciclo INT, fechasolicitud DATE, fechaciclo DATE, fechasiembra DATE,
    diasprod INT, has DECIMAL(18,2), costoinsumo DECIMAL(18,2), costoinsumohas DECIMAL(18,2),
    costoinsumorequisicion DECIMAL(18,2), costoinsumohasrequisicion DECIMAL(18,2),
    solicitante VARCHAR(200) COLLATE DATABASE_DEFAULT, nombreoriginante VARCHAR(200) COLLATE DATABASE_DEFAULT);
CREATE TABLE #det (tag VARCHAR(100) COLLATE DATABASE_DEFAULT, piscina VARCHAR(100) COLLATE DATABASE_DEFAULT,
    articulo VARCHAR(300) COLLATE DATABASE_DEFAULT, cantidad DECIMAL(18,4));
CREATE TABLE #costo (Articulo VARCHAR(300) COLLATE DATABASE_DEFAULT, costo FLOAT);
CREATE TABLE #tagcosto (tag VARCHAR(300) COLLATE DATABASE_DEFAULT, costo FLOAT);

-- Carga desde la API (antes: ireq)
INSERT INTO #requisiciones (n, tag, fechasolicitud, solicitante, nombreoriginante)
SELECT c.solicitud, c.tag, CAST(c.fecha AS DATE), c.solicitante, c.nombre_originante
FROM OPENJSON(@cabecera) WITH (
    tag       VARCHAR(100) '$.tag',
    solicitud VARCHAR(100) '$.solicitud',
    fecha     DATETIME     '$.fecha',
    solicitante VARCHAR(200) '$.solicitante',
    nombre_originante VARCHAR(200) '$.nombre_originante') c;

-- Carga desde la API (antes: ireqx)
INSERT INTO #det (tag, piscina, articulo, cantidad)
SELECT d.tag, LTRIM(RTRIM(d.piscina)), LTRIM(RTRIM(d.articulo)), d.cantidad
FROM OPENJSON(@detalle) WITH (
    tag      VARCHAR(100)  '$.tag',
    piscina  VARCHAR(100)  '$.piscina',
    articulo VARCHAR(300)  '$.articulo',
    cantidad DECIMAL(18,4) '$.cantidad') d;

UPDATE r SET r.piscina = (SELECT TOP 1 x.piscina FROM #det x WHERE x.tag = r.tag AND x.piscina IS NOT NULL AND x.piscina <> '' ORDER BY x.piscina)
FROM #requisiciones r;

UPDATE r SET r.has = p.has, r.fechaciclo = c.fecha, r.ciclo = c.ciclo
FROM #requisiciones r
INNER JOIN dbo.pis p ON r.piscina = p.codigo COLLATE DATABASE_DEFAULT
INNER JOIN dbo.cic c ON r.piscina = c.piscina COLLATE DATABASE_DEFAULT AND c.activo = 1;

UPDATE r SET r.fechasiembra = (SELECT TOP 1 fecha FROM dbo.sie s (NOLOCK)
                               WHERE s.piscina COLLATE DATABASE_DEFAULT = r.piscina AND r.ciclo = s.ciclo ORDER BY s.fecha)
FROM #requisiciones r;

UPDATE r SET r.diasprod = DATEDIFF(DAY, r.fechasiembra, r.fechasolicitud)
FROM #requisiciones r;

UPDATE d SET d.costoinsumo = (SELECT SUM(usd) FROM dbo.itra i (NOLOCK)
                              WHERE i.piscina COLLATE DATABASE_DEFAULT = d.piscina
                                AND i.fecha >= d.fechaciclo AND i.fecha <= d.fechasolicitud
                                AND i.tipo = 2)
FROM #requisiciones d;

UPDATE d SET d.costoinsumohas = d.costoinsumo / d.has
FROM #requisiciones d
WHERE d.costoinsumo > 0 AND d.has > 0;

-- Ultimo costo de referencia por articulo
INSERT INTO #costo (Articulo, costo)
SELECT DISTINCT x.articulo, NULL
FROM #requisiciones r
INNER JOIN #det x ON r.tag = x.tag;

UPDATE c SET c.costo = (SELECT TOP 1 usd / NULLIF(cantidad, 0) FROM dbo.itra i (NOLOCK)
                        WHERE i.codigo COLLATE DATABASE_DEFAULT = c.Articulo ORDER BY fecha DESC)
FROM #costo c;

INSERT INTO #tagcosto (tag, costo)
SELECT i.tag, SUM(r.cantidad * c.costo)
FROM #requisiciones i
INNER JOIN #det r   ON i.tag = r.tag
INNER JOIN #costo c ON r.articulo = c.Articulo
GROUP BY i.tag;

UPDATE r SET r.costoinsumorequisicion = t.costo
FROM #requisiciones r
INNER JOIN #tagcosto t ON r.tag = t.tag;

UPDATE r SET r.costoinsumorequisicion = costoinsumorequisicion + costoinsumo
FROM #requisiciones r;

UPDATE r SET r.costoinsumohasrequisicion = costoinsumorequisicion / has
FROM #requisiciones r
WHERE r.costoinsumohas > 0 AND r.has > 0;

-- Recordset [0]: resultado (mismo SELECT final del SP)
SELECT r.n AS solicitud,
       ISNULL(NULLIF(LTRIM(RTRIM(r.nombreoriginante)), ''), ISNULL(r.solicitante, '')) AS solicitante,
       @proyecto AS proyecto,
       r.piscina,
       r.ciclo,
       e.descrip AS TIPOCULTIVO,
       ISNULL((SELECT TOP 1 m.sobrevtec FROM dbo.mue m (NOLOCK)
               WHERE m.piscina COLLATE DATABASE_DEFAULT = r.piscina AND m.ciclo = r.ciclo ORDER BY m.fecha DESC), 0) AS sobrevTotal,
       ISNULL((SELECT TOP 1 m.peso FROM dbo.mue m (NOLOCK)
               WHERE m.piscina COLLATE DATABASE_DEFAULT = r.piscina AND m.ciclo = r.ciclo ORDER BY m.fecha DESC), 0) AS Gramaje,
       r.fechasolicitud,
       ISNULL(r.diasprod, 0) AS diasprod,
       r.has,
       ISNULL(r.costoinsumohas, 0) AS costoinsumohasActual,
       ISNULL(r.costoinsumohasrequisicion, 0) - r.costoinsumohas AS costoinsumohasSolicitado,
       ISNULL(r.costoinsumohasrequisicion, 0) AS costoinsumohasTotal
FROM #requisiciones r
INNER JOIN dbo.cic c ON r.piscina = c.piscina COLLATE DATABASE_DEFAULT AND r.ciclo = c.ciclo
INNER JOIN dbo.eta e ON c.etapa = e.codigo
WHERE r.costoinsumo > 0
ORDER BY r.costoinsumohas DESC;

-- Recordset [1]: excluidas con motivo (diagnostico)
SELECT r.n AS solicitud, r.piscina, r.ciclo, r.costoinsumo,
       CASE WHEN r.piscina IS NULL                 THEN 'Sin piscina en el detalle'
            WHEN r.ciclo IS NULL                   THEN 'Piscina no existe en pis o sin ciclo activo en cic'
            WHEN ISNULL(r.costoinsumo, 0) <= 0     THEN 'Sin consumo de insumos en itra (tipo 2) en el ciclo'
            ELSE 'Etapa (eta) no encontrada' END AS motivo
FROM #requisiciones r
WHERE NOT EXISTS (SELECT 1 FROM dbo.cic c
                  INNER JOIN dbo.eta e ON c.etapa = e.codigo
                  WHERE r.piscina = c.piscina COLLATE DATABASE_DEFAULT AND r.ciclo = c.ciclo
                    AND r.costoinsumo > 0);
