// Variables de entorno validadas. Se leen una sola vez, la primera vez que se piden.

export interface Config {
  databaseUrl: string;
  anthropicApiKey: string;
  claveCifrado: Buffer;
  mcpToken: string;
  googleClientId: string;
  googleClientSecret: string;
  signalRpcUrl: string;
  resumenDestino: string;
  resumenHora: string;
  resumenZona: string;
  healthcheckUrl: string | null;
  puerto: number;
  hostsPermitidos: readonly string[];
}

export const MODELO = 'claude-haiku-5-5';
export const ALCANCE_GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';

function requerida(nombre: string): string {
  const valor = process.env[nombre]?.trim();
  if (!valor) throw new Error(`Falta la variable de entorno ${nombre}`);
  return valor;
}

function opcional(nombre: string): string | null {
  const valor = process.env[nombre]?.trim();
  return valor ? valor : null;
}

/** Clave AES-256 en hex: exactamente 64 caracteres hexadecimales (32 bytes). */
export function claveDesdeHex(hex: string): Buffer {
  if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('CORREO_CIFRADO_CLAVE debe tener 64 caracteres hexadecimales (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

function validarHora(hora: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hora)) {
    throw new Error('RESUMEN_HORA debe tener el formato HH:MM (24 h)');
  }
  return hora;
}

function validarZona(zona: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zona });
  } catch {
    throw new Error(`RESUMEN_ZONA no es una zona horaria válida: ${zona}`);
  }
  return zona;
}

function validarUrl(nombre: string, valor: string): string {
  let url: URL;
  try {
    url = new URL(valor);
  } catch {
    throw new Error(`${nombre} no es una URL válida`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${nombre} debe ser http o https`);
  }
  return valor.replace(/\/+$/, '');
}

let cache: Config | undefined;

export function config(): Config {
  if (cache) return cache;
  const mcpToken = requerida('CORREO_MCP_TOKEN');
  if (mcpToken.length < 32) throw new Error('CORREO_MCP_TOKEN debe tener al menos 32 caracteres');
  const healthcheck = opcional('HEALTHCHECK_URL');
  cache = {
    databaseUrl: requerida('DATABASE_URL'),
    anthropicApiKey: requerida('ANTHROPIC_API_KEY'),
    claveCifrado: claveDesdeHex(requerida('CORREO_CIFRADO_CLAVE')),
    mcpToken,
    googleClientId: requerida('GOOGLE_CLIENT_ID'),
    googleClientSecret: requerida('GOOGLE_CLIENT_SECRET'),
    signalRpcUrl: validarUrl('SIGNAL_RPC_URL', opcional('SIGNAL_RPC_URL') ?? 'http://signal-cli:8080/api/v1/rpc'),
    resumenDestino: requerida('RESUMEN_DESTINO'),
    resumenHora: validarHora(opcional('RESUMEN_HORA') ?? '10:00'),
    resumenZona: validarZona(opcional('RESUMEN_ZONA') ?? 'America/Montevideo'),
    healthcheckUrl: healthcheck ? validarUrl('HEALTHCHECK_URL', healthcheck) : null,
    puerto: 8090,
    hostsPermitidos: ['correo', 'localhost', '127.0.0.1'],
  };
  return cache;
}
