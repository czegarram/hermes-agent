// Servidor HTTP (/mcp y /salud) + planificador.
import { createHash, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { config } from './config.js';
import { cerrar, migrar, ping, purgar } from './db.js';
import { MAX_CUERPO_MCP, crearManejadorMcp } from './mcp.js';
import { iniciarPlanificador } from './planificador.js';
import { claseDeError, registrar } from './registro.js';

function responder(res: ServerResponse, estado: number, cuerpo: string, extra: Record<string, string> = {}): void {
  res.writeHead(estado, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra });
  res.end(cuerpo);
}

/** Nombre de host del header Host, sin puerto. */
export function hostDe(encabezado: string | undefined): string {
  if (!encabezado) return '';
  const valor = encabezado.trim().toLowerCase();
  if (valor.startsWith('[')) return valor.slice(0, valor.indexOf(']') + 1);
  return valor.replace(/:\d+$/, '');
}

export function tokenValido(autorizacion: string | undefined, esperado: string): boolean {
  const m = /^Bearer ([\x21-\x7e]+)$/.exec(autorizacion ?? '');
  // Se comparan los hashes para que el largo del token no afecte el tiempo.
  const a = createHash('sha256').update(m?.[1] ?? '').digest();
  const b = createHash('sha256').update(esperado).digest();
  return timingSafeEqual(a, b) && m !== null;
}

async function principal(): Promise<void> {
  const c = config();
  await migrar();
  await purgar().catch(() => {});

  const manejador = crearManejadorMcp();
  const mcp = toNodeHandler(manejador, {
    maxRequestBodySize: MAX_CUERPO_MCP,
    onerror: (error) => registrar('mcp.adaptador', { error: claseDeError(error) }),
  });

  const atender = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!c.hostsPermitidos.includes(hostDe(req.headers.host))) return responder(res, 403, 'host no permitido');
    if (req.headers.origin !== undefined) return responder(res, 403, 'origen no permitido');

    const ruta = (req.url ?? '').split('?')[0];
    if (ruta === '/salud') {
      if (req.method !== 'GET') return responder(res, 405, 'método no permitido', { allow: 'GET' });
      try {
        await ping();
        return responder(res, 200, 'ok');
      } catch {
        return responder(res, 503, 'sin base de datos');
      }
    }
    if (ruta === '/mcp') {
      if (!tokenValido(req.headers.authorization, c.mcpToken)) {
        return responder(res, 401, 'no autorizado', { 'www-authenticate': 'Bearer' });
      }
      return mcp(req, res);
    }
    return responder(res, 404, 'no encontrado');
  };

  const servidor = createServer((req, res) => {
    atender(req, res).catch((error: unknown) => {
      registrar('http.error', { error: claseDeError(error) });
      if (!res.headersSent) responder(res, 500, 'error interno');
      else res.destroy();
    });
  });
  servidor.requestTimeout = 120_000;
  servidor.headersTimeout = 15_000;

  await new Promise<void>((resolve, reject) => {
    servidor.once('error', reject);
    servidor.listen(c.puerto, '0.0.0.0', resolve);
  });
  registrar('servicio.listo', { puerto: c.puerto, hora: c.resumenHora, zona: c.resumenZona });

  const detenerPlanificador = iniciarPlanificador();

  const apagar = (): void => {
    registrar('servicio.apagando');
    detenerPlanificador();
    servidor.close();
    servidor.closeIdleConnections();
    void manejador
      .close()
      .catch(() => {})
      .then(() => cerrar())
      .catch(() => {})
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once('SIGTERM', apagar);
  process.once('SIGINT', apagar);
}

principal().catch((error: unknown) => {
  // Los errores de configuración llevan el nombre de la variable, nunca su valor.
  const propio = error instanceof Error && error.name === 'Error';
  registrar('servicio.fallo', { error: claseDeError(error), motivo: propio ? (error as Error).message : undefined });
  process.exit(1);
});
