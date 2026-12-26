// Acceso a Postgres: pool, migración, consultas, transacción de entrega y candado.
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from './config.js';
import type { Proveedor } from './proveedores/tipos.js';

const CANDADO_RESUMEN = 7_402_001;
const CANDADO_MIGRACION = 7_402_002;

let pool: pg.Pool | undefined;

export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config().databaseUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    // Un error en una conexión ociosa no debe tirar el proceso.
    pool.on('error', () => {});
  }
  return pool;
}

export async function cerrar(): Promise<void> {
  const p = pool;
  pool = undefined;
  if (p) await p.end();
}

export async function migrar(): Promise<void> {
  const sql = await readFile(new URL('../sql/001_esquema.sql', import.meta.url), 'utf8');
  const cliente = await db().connect();
  try {
    await cliente.query('BEGIN');
    // Serializa migraciones simultáneas (servicio y CLI arrancando a la vez).
    await cliente.query('SELECT pg_advisory_xact_lock($1)', [CANDADO_MIGRACION]);
    await cliente.query(sql);
    await cliente.query('COMMIT');
  } catch (error) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    cliente.release();
  }
}

export async function ping(): Promise<void> {
  await db().query('SELECT 1');
}

// ── Cuentas ────────────────────────────────────────────────────────────────

export interface Cuenta {
  id: string;
  proveedor: Proveedor;
  direccion: string;
  tokenCifrado: string;
}

interface FilaCuenta {
  id: string;
  proveedor: Proveedor;
  direccion: string;
  token_cifrado: string;
}

const aCuenta = (f: FilaCuenta): Cuenta => ({
  id: f.id,
  proveedor: f.proveedor,
  direccion: f.direccion,
  tokenCifrado: f.token_cifrado,
});

export async function cuentasActivas(): Promise<Cuenta[]> {
  const r = await db().query<FilaCuenta>(
    'SELECT id, proveedor, direccion, token_cifrado FROM cuentas WHERE activa ORDER BY id',
  );
  return r.rows.map(aCuenta);
}

export async function cuentaActiva(id: string): Promise<Cuenta | null> {
  const r = await db().query<FilaCuenta>(
    'SELECT id, proveedor, direccion, token_cifrado FROM cuentas WHERE activa AND id = $1',
    [id],
  );
  const fila = r.rows[0];
  return fila ? aCuenta(fila) : null;
}

export async function guardarCuenta(c: Cuenta): Promise<void> {
  await db().query(
    `INSERT INTO cuentas (id, proveedor, direccion, token_cifrado)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE
       SET proveedor = EXCLUDED.proveedor, direccion = EXCLUDED.direccion,
           token_cifrado = EXCLUDED.token_cifrado, activa = true, actualizada = now()`,
    [c.id, c.proveedor, c.direccion, c.tokenCifrado],
  );
}

// ── Estado del resumen ─────────────────────────────────────────────────────

export async function marcaDe(cuentaId: string): Promise<Date | null> {
  const r = await db().query<{ hasta: Date }>('SELECT hasta FROM marcas WHERE cuenta_id = $1', [cuentaId]);
  return r.rows[0]?.hasta ?? null;
}

export async function yaProcesados(cuentaId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await db().query<{ mensaje_id: string }>(
    'SELECT mensaje_id FROM procesados WHERE cuenta_id = $1 AND mensaje_id = ANY($2::text[])',
    [cuentaId, ids],
  );
  return new Set(r.rows.map((f) => f.mensaje_id));
}

export async function hayRemitentes(): Promise<boolean> {
  const r = await db().query('SELECT 1 FROM remitentes LIMIT 1');
  return r.rows.length > 0;
}

export async function remitentesConocidos(direcciones: readonly string[]): Promise<Set<string>> {
  if (direcciones.length === 0) return new Set();
  const r = await db().query<{ direccion: string }>(
    'SELECT direccion FROM remitentes WHERE direccion = ANY($1::text[])',
    [direcciones],
  );
  return new Set(r.rows.map((f) => f.direccion));
}

export interface Entrega {
  texto: string;
  marcas: ReadonlyArray<{ cuentaId: string; hasta: Date }>;
  procesados: ReadonlyArray<{ cuentaId: string; mensajeId: string }>;
  remitentes: readonly string[];
}

/** Todo lo que cambia después de un envío exitoso, en una sola transacción. */
export async function registrarEntrega(e: Entrega): Promise<void> {
  const cliente = await db().connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query('INSERT INTO resumenes (texto) VALUES ($1)', [e.texto]);
    for (const m of e.marcas) {
      await cliente.query(
        `INSERT INTO marcas (cuenta_id, hasta) VALUES ($1, $2)
         ON CONFLICT (cuenta_id) DO UPDATE SET hasta = GREATEST(marcas.hasta, EXCLUDED.hasta)`,
        [m.cuentaId, m.hasta],
      );
    }
    if (e.procesados.length > 0) {
      await cliente.query(
        `INSERT INTO procesados (cuenta_id, mensaje_id)
         SELECT * FROM unnest($1::text[], $2::text[])
         ON CONFLICT DO NOTHING`,
        [e.procesados.map((p) => p.cuentaId), e.procesados.map((p) => p.mensajeId)],
      );
    }
    if (e.remitentes.length > 0) {
      await cliente.query(
        'INSERT INTO remitentes (direccion) SELECT * FROM unnest($1::text[]) ON CONFLICT DO NOTHING',
        [[...new Set(e.remitentes)]],
      );
    }
    await cliente.query('COMMIT');
  } catch (error) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    cliente.release();
  }
}

export async function ultimoResumen(): Promise<{ creado: Date; texto: string } | null> {
  const r = await db().query<{ creado: Date; texto: string }>(
    'SELECT creado, texto FROM resumenes ORDER BY creado DESC, id DESC LIMIT 1',
  );
  return r.rows[0] ?? null;
}

// ── Ejecuciones del planificador ───────────────────────────────────────────

export interface Ejecucion {
  estado: 'ok' | 'fallo';
  intentos: number;
  ultimoIntento: Date;
}

export async function ejecucionDe(fecha: string): Promise<Ejecucion | null> {
  const r = await db().query<{ estado: 'ok' | 'fallo'; intentos: number; ultimo_intento: Date }>(
    'SELECT estado, intentos, ultimo_intento FROM ejecuciones WHERE fecha = $1::date',
    [fecha],
  );
  const f = r.rows[0];
  return f ? { estado: f.estado, intentos: f.intentos, ultimoIntento: f.ultimo_intento } : null;
}

export async function registrarIntento(fecha: string, estado: 'ok' | 'fallo'): Promise<void> {
  await db().query(
    `INSERT INTO ejecuciones (fecha, estado, intentos, ultimo_intento)
     VALUES ($1::date, $2, 1, now())
     ON CONFLICT (fecha) DO UPDATE
       SET estado = EXCLUDED.estado, intentos = ejecuciones.intentos + 1, ultimo_intento = now()`,
    [fecha, estado],
  );
}

// ── Auditoría y purga ──────────────────────────────────────────────────────

type Metadato = string | number | boolean | null;

/** Solo metadatos (cantidades, duraciones, ids, tokens usados). Nunca contenido. */
export async function auditar(
  evento: string,
  cuentaId: string | null,
  detalle: Record<string, Metadato>,
): Promise<void> {
  try {
    await db().query('INSERT INTO auditoria (evento, cuenta_id, detalle) VALUES ($1, $2, $3::jsonb)', [
      evento,
      cuentaId,
      JSON.stringify(detalle),
    ]);
  } catch {
    // La auditoría no debe interrumpir el trabajo principal.
  }
}

export async function purgar(): Promise<void> {
  const p = db();
  await p.query(`DELETE FROM resumenes WHERE creado < now() - interval '30 days'`);
  await p.query(`DELETE FROM procesados WHERE visto < now() - interval '30 days'`);
  await p.query(`DELETE FROM auditoria WHERE ts < now() - interval '90 days'`);
  await p.query(`DELETE FROM ejecuciones WHERE fecha < current_date - 90`);
}

// ── Candado ────────────────────────────────────────────────────────────────

/**
 * Corre `fn` con el candado del resumen (pg_try_advisory_lock, por sesión).
 * Si otro proceso lo tiene, no espera: devuelve { obtenido: false }.
 */
export async function conCandado<T>(fn: () => Promise<T>): Promise<{ obtenido: true; valor: T } | { obtenido: false }> {
  const cliente = await db().connect();
  let roto = false;
  try {
    const r = await cliente.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [CANDADO_RESUMEN]);
    if (!r.rows[0]?.ok) return { obtenido: false };
    try {
      return { obtenido: true, valor: await fn() };
    } finally {
      await cliente.query('SELECT pg_advisory_unlock($1)', [CANDADO_RESUMEN]).catch(() => {
        roto = true; // al destruir la conexión Postgres libera el candado
      });
    }
  } finally {
    cliente.release(roto ? true : undefined);
  }
}
