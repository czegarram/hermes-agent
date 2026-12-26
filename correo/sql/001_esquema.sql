-- Esquema del servicio correo. Idempotente: se aplica en cada arranque.
-- Ninguna tabla guarda cuerpos de correo ni tokens en claro.

CREATE TABLE IF NOT EXISTS cuentas (
  id            text PRIMARY KEY,
  proveedor     text NOT NULL CHECK (proveedor IN ('gmail', 'm365', 'zoho')),
  direccion     text NOT NULL,
  token_cifrado text NOT NULL,
  activa        boolean NOT NULL DEFAULT true,
  creada        timestamptz NOT NULL DEFAULT now(),
  actualizada   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS marcas (
  cuenta_id text PRIMARY KEY REFERENCES cuentas (id) ON DELETE CASCADE,
  hasta     timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS procesados (
  cuenta_id  text NOT NULL REFERENCES cuentas (id) ON DELETE CASCADE,
  mensaje_id text NOT NULL,
  visto      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cuenta_id, mensaje_id)
);
CREATE INDEX IF NOT EXISTS procesados_visto_idx ON procesados (visto);

CREATE TABLE IF NOT EXISTS remitentes (
  direccion   text PRIMARY KEY,
  primera_vez timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS resumenes (
  id     bigserial PRIMARY KEY,
  creado timestamptz NOT NULL DEFAULT now(),
  texto  text NOT NULL
);
CREATE INDEX IF NOT EXISTS resumenes_creado_idx ON resumenes (creado);

CREATE TABLE IF NOT EXISTS ejecuciones (
  fecha          date PRIMARY KEY,
  estado         text NOT NULL CHECK (estado IN ('ok', 'fallo')),
  intentos       integer NOT NULL DEFAULT 0,
  ultimo_intento timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auditoria (
  id        bigserial PRIMARY KEY,
  ts        timestamptz NOT NULL DEFAULT now(),
  evento    text NOT NULL,
  cuenta_id text,
  detalle   jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS auditoria_ts_idx ON auditoria (ts);
