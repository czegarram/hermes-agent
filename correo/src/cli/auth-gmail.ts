// Autorización OAuth (app de escritorio) de una cuenta de Gmail, solo lectura.
// Uso: node dist/cli/auth-gmail.js --cuenta gmail-jose
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type ServerResponse, createServer } from 'node:http';
import { ALCANCE_GMAIL, config } from '../config.js';
import { cifrar } from '../cifrado.js';
import { auditar, cerrar, guardarCuenta, migrar } from '../db.js';
import { verificarAlcance } from '../proveedores/gmail.js';

const REDIRECT = 'http://127.0.0.1:8765/callback';
const PUERTO = 8765;
const LIMITE_MS = 10 * 60_000;

function leerCuenta(): string {
  const args = process.argv.slice(2);
  const i = args.indexOf('--cuenta');
  const id = i >= 0 ? args[i + 1] : undefined;
  if (!id || args.length !== 2 || !/^[a-z0-9-]{1,40}$/.test(id)) {
    throw new Error('Uso: node dist/cli/auth-gmail.js --cuenta <id>  (minúsculas, números y guiones; hasta 40)');
  }
  return id;
}

function pagina(res: ServerResponse, estado: number, mensaje: string): void {
  res.writeHead(estado, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(mensaje);
}

function iguales(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Canjea el código y devuelve el refresh token y la dirección. Nunca imprime tokens. */
async function canjear(codigo: string, verificador: string): Promise<{ refreshToken: string; direccion: string }> {
  const c = config();
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: codigo,
      client_id: c.googleClientId,
      client_secret: c.googleClientSecret,
      redirect_uri: REDIRECT,
      code_verifier: verificador,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new Error(`Google rechazó el canje del código (HTTP ${r.status})`);
  }
  const datos = (await r.json()) as { access_token?: unknown; refresh_token?: unknown; scope?: unknown };
  verificarAlcance(datos.scope);
  if (typeof datos.refresh_token !== 'string' || !datos.refresh_token) {
    throw new Error('Google no devolvió un refresh token');
  }
  if (typeof datos.access_token !== 'string' || !datos.access_token) {
    throw new Error('Google no devolvió un token de acceso');
  }
  const perfil = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: `Bearer ${datos.access_token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!perfil.ok) {
    await perfil.body?.cancel().catch(() => {});
    throw new Error(`No se pudo leer el perfil de Gmail (HTTP ${perfil.status})`);
  }
  const { emailAddress } = (await perfil.json()) as { emailAddress?: unknown };
  if (typeof emailAddress !== 'string' || !emailAddress.includes('@')) {
    throw new Error('Gmail no devolvió la dirección de la cuenta');
  }
  return { refreshToken: datos.refresh_token, direccion: emailAddress.toLowerCase() };
}

async function principal(): Promise<void> {
  const cuentaId = leerCuenta();
  const c = config();
  await migrar();

  const verificador = randomBytes(48).toString('base64url');
  const desafio = createHash('sha256').update(verificador).digest('base64url');
  const estado = randomBytes(24).toString('base64url');

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: c.googleClientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: ALCANCE_GMAIL,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state: estado,
    code_challenge: desafio,
    code_challenge_method: 'S256',
  }).toString();

  const direccion = await new Promise<string>((resolve, reject) => {
    let usado = false;
    const servidor = createServer((req, res) => {
      const pedido = new URL(req.url ?? '/', REDIRECT);
      if (req.method !== 'GET' || pedido.pathname !== '/callback') return pagina(res, 404, 'No encontrado.');
      if (usado) return pagina(res, 409, 'Esta autorización ya se usó.');
      if (!iguales(pedido.searchParams.get('state') ?? '', estado)) return pagina(res, 400, 'Estado inválido.');
      usado = true;
      const terminar = (error: Error | null, valor?: string): void => {
        clearTimeout(limite);
        servidor.close();
        servidor.closeAllConnections();
        if (error) reject(error);
        else resolve(valor ?? '');
      };
      const codigo = pedido.searchParams.get('code');
      if (!codigo) {
        pagina(res, 400, 'Google no otorgó el acceso. Podés cerrar esta pestaña.');
        const motivo = (pedido.searchParams.get('error') ?? 'sin código').replace(/[^a-z_]/gi, '').slice(0, 40);
        return terminar(new Error(`Autorización cancelada o rechazada (${motivo})`));
      }
      canjear(codigo, verificador)
        .then(async ({ refreshToken, direccion: dir }) => {
          await guardarCuenta({
            id: cuentaId,
            proveedor: 'gmail',
            direccion: dir,
            tokenCifrado: cifrar(refreshToken, c.claveCifrado),
          });
          await auditar('cuenta.autorizada', cuentaId, { proveedor: 'gmail' });
          pagina(res, 200, 'Listo: la cuenta quedó autorizada (solo lectura). Podés cerrar esta pestaña.');
          terminar(null, dir);
        })
        .catch((error: unknown) => {
          pagina(res, 500, 'No se pudo completar la autorización. Revisá la terminal.');
          terminar(error instanceof Error ? error : new Error('error desconocido'));
        });
    });
    const limite = setTimeout(() => {
      servidor.close();
      servidor.closeAllConnections();
      reject(new Error('Se agotó el tiempo (10 minutos) sin completar la autorización'));
    }, LIMITE_MS);
    servidor.once('error', (error) => {
      clearTimeout(limite);
      reject(error);
    });
    servidor.listen(PUERTO, '0.0.0.0', () => {
      console.log(`Abrí este enlace en el navegador de la Mac e iniciá sesión con la cuenta a conectar:\n\n${url.toString()}\n`);
      console.log('Esperando la autorización (hasta 10 minutos)…');
    });
  });

  console.log(`Cuenta "${cuentaId}" autorizada para ${direccion} (solo lectura).`);
}

principal()
  .then(() => 0)
  .catch((error: unknown) => {
    console.error(`No se pudo autorizar: ${error instanceof Error ? error.message : 'error desconocido'}`);
    return 1;
  })
  .then(async (codigo) => {
    await cerrar().catch(() => {});
    process.exit(codigo);
  });
