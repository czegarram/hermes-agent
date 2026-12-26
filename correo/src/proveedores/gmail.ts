// Gmail por REST con fetch (sin googleapis). Solo lectura.
import { ALCANCE_GMAIL } from '../config.js';
import { limpiarCuerpo, textoCorto } from '../limpieza.js';
import { type Adaptador, type Correo, ErrorDeAutorizacion, ErrorDeProveedor, type Periodo } from './tipos.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const URL_TOKEN = 'https://oauth2.googleapis.com/token';
const ESPERA_MS = 20_000;
const REINTENTOS = 3;
const EN_PARALELO = 2;
/** Separación mínima entre pedidos a Gmail (≈8 por segundo, muy por debajo de la cuota). */
const INTERVALO_MS = 120;
const REINTENTOS_DE_LIMITE = 6;

// ── MIME ───────────────────────────────────────────────────────────────────

export interface ParteGmail {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: ParteGmail[];
}

function encabezado(parte: ParteGmail, nombre: string): string {
  const buscado = nombre.toLowerCase();
  return parte.headers?.find((h) => h.name?.toLowerCase() === buscado)?.value ?? '';
}

function esAdjunto(parte: ParteGmail): boolean {
  if (parte.filename) return true;
  if (parte.body?.attachmentId) return true;
  return /^\s*attachment\b/i.test(encabezado(parte, 'Content-Disposition'));
}

function charsetDe(parte: ParteGmail): string {
  const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(encabezado(parte, 'Content-Type'));
  return m?.[1] ?? 'utf-8';
}

function decodificar(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function textoDeParte(parte: ParteGmail): string {
  const datos = parte.body?.data;
  if (!datos) return '';
  return decodificar(Buffer.from(datos, 'base64url'), charsetDe(parte));
}

function buscarParte(parte: ParteGmail, tipo: string, nivel = 0): ParteGmail | null {
  if (nivel > 12) return null;
  const mime = (parte.mimeType ?? '').toLowerCase();
  if (mime === tipo && !esAdjunto(parte) && parte.body?.data) return parte;
  for (const hija of parte.parts ?? []) {
    const hallada = buscarParte(hija, tipo, nivel + 1);
    if (hallada) return hallada;
  }
  return null;
}

/** Texto del mensaje: prefiere text/plain, si no text/html. Ignora adjuntos. */
export function extraerCuerpo(payload: ParteGmail): { texto: string; esHtml: boolean } {
  const plano = buscarParte(payload, 'text/plain');
  if (plano) {
    const texto = textoDeParte(plano);
    if (texto.trim()) return { texto, esHtml: false };
  }
  const html = buscarParte(payload, 'text/html');
  if (html) return { texto: textoDeParte(html), esHtml: true };
  return { texto: '', esHtml: false };
}

// ── Encabezados ────────────────────────────────────────────────────────────

/** Decodifica palabras codificadas RFC 2047 (=?charset?B|Q?...?=). */
export function decodificarEncabezado(valor: string): string {
  return valor
    .replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (todo, charset: string, modo: string, datos: string) => {
      try {
        const bytes =
          modo.toLowerCase() === 'b'
            ? Buffer.from(datos, 'base64')
            : Buffer.from(
                datos.replace(/_/g, ' ').replace(/=([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
                'latin1',
              );
        return decodificar(bytes, charset.split('*')[0] ?? 'utf-8');
      } catch {
        return todo;
      }
    });
}

export function analizarRemitente(desde: string): { nombre: string; direccion: string } {
  const valor = decodificarEncabezado(desde).trim();
  const m = /^(.*?)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(valor);
  if (m) {
    const nombre = (m[1] ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
    return { nombre, direccion: (m[2] ?? '').toLowerCase() };
  }
  const suelta = /[^\s<>"]+@[^\s<>"]+/.exec(valor);
  return { nombre: '', direccion: (suelta?.[0] ?? '').toLowerCase() };
}

interface MensajeGmail {
  id?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: ParteGmail;
}

export function aCorreo(mensaje: MensajeGmail): Correo | null {
  if (!mensaje.id || !mensaje.payload) return null;
  const { nombre, direccion } = analizarRemitente(encabezado(mensaje.payload, 'From'));
  const { texto, esHtml } = extraerCuerpo(mensaje.payload);
  const ms = Number(mensaje.internalDate);
  return {
    id: mensaje.id,
    fecha: Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date(0),
    remitenteNombre: textoCorto(nombre, 80),
    remitenteDireccion: textoCorto(direccion, 120),
    asunto: textoCorto(decodificarEncabezado(encabezado(mensaje.payload, 'Subject')), 200),
    cuerpo: limpiarCuerpo(texto, esHtml),
    etiquetas: mensaje.labelIds ?? [],
  };
}

// ── OAuth ──────────────────────────────────────────────────────────────────

/** Rechaza cualquier concesión que no sea exactamente gmail.readonly. */
export function verificarAlcance(scope: unknown): void {
  const alcances = typeof scope === 'string' ? scope.split(/\s+/).filter(Boolean) : [];
  if (alcances.length !== 1 || alcances[0] !== ALCANCE_GMAIL) {
    throw new ErrorDeProveedor('Google otorgó permisos distintos de gmail.readonly; se rechaza el token');
  }
}

const pausa = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function esperaDeReintento(respuesta: Response | null, intento: number): number {
  const segundos = Number(respuesta?.headers.get('retry-after'));
  if (Number.isFinite(segundos) && segundos > 0) return Math.min(segundos, 30) * 1000;
  return Math.min(500 * 2 ** intento, 8000) + Math.floor(Math.random() * 250);
}

async function descartar(respuesta: Response): Promise<void> {
  await respuesta.body?.cancel().catch(() => {});
}

const MOTIVOS_DE_LIMITE = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'RESOURCE_EXHAUSTED']);

/**
 * Motivo de un error de la API de Google (p. ej. "accessNotConfigured").
 * Solo devuelve el código corto: nunca el mensaje ni otro contenido de la respuesta.
 */
export function motivoDeError(cuerpo: unknown): string {
  const error = (cuerpo as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }> } } | null)?.error;
  const crudo = error?.errors?.[0]?.reason ?? error?.status;
  return typeof crudo === 'string' ? crudo.replace(/[^A-Za-z_]/g, '').slice(0, 40) : '';
}

/** Consulta de Gmail acotada al período (en segundos epoch, exactos e independientes de la zona). */
export function consultaDeBusqueda(consulta: string, periodo: Periodo): string {
  const partes = [consulta, `after:${Math.floor(periodo.desde.getTime() / 1000) - 1}`];
  if (periodo.hasta) partes.push(`before:${Math.floor(periodo.hasta.getTime() / 1000)}`);
  partes.push('-in:chats');
  return partes.join(' ');
}

export interface CredencialesGmail {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export class AdaptadorGmail implements Adaptador {
  #cred: CredencialesGmail;
  #acceso: { token: string; vence: number } | null = null;

  #siguienteTurno = 0;

  constructor(cred: CredencialesGmail) {
    this.#cred = cred;
  }

  /** Espera el turno: todos los pedidos de la cuenta salen espaciados. */
  async #turno(): Promise<void> {
    const ahora = Date.now();
    const turno = Math.max(ahora, this.#siguienteTurno);
    this.#siguienteTurno = turno + INTERVALO_MS;
    if (turno > ahora) await pausa(turno - ahora);
  }

  /** Google pidió frenar: nadie vuelve a pedir hasta que pase la espera (2, 4, 8… hasta 30 s). */
  #enfriar(respuesta: Response, vez: number): void {
    const segundos = Number(respuesta.headers.get('retry-after'));
    const espera = Number.isFinite(segundos) && segundos > 0 ? Math.min(segundos, 60) * 1000 : Math.min(1000 * 2 ** vez, 30_000);
    this.#siguienteTurno = Math.max(this.#siguienteTurno, Date.now() + espera + Math.floor(Math.random() * 500));
  }

  async #tokenDeAcceso(forzar = false): Promise<string> {
    if (!forzar && this.#acceso && Date.now() < this.#acceso.vence) return this.#acceso.token;
    this.#acceso = null;
    for (let intento = 0; ; intento++) {
      let respuesta: Response | null = null;
      try {
        respuesta = await fetch(URL_TOKEN, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: this.#cred.clientId,
            client_secret: this.#cred.clientSecret,
            refresh_token: this.#cred.refreshToken,
          }),
          signal: AbortSignal.timeout(ESPERA_MS),
        });
      } catch {
        if (intento >= REINTENTOS) throw new ErrorDeProveedor('no se pudo conectar con Google');
        await pausa(esperaDeReintento(null, intento));
        continue;
      }
      if (respuesta.status === 429 || respuesta.status >= 500) {
        await descartar(respuesta);
        if (intento >= REINTENTOS) throw new ErrorDeProveedor(`Google respondió ${respuesta.status} al renovar el acceso`);
        await pausa(esperaDeReintento(respuesta, intento));
        continue;
      }
      if (!respuesta.ok) {
        // invalid_grant, invalid_client, etc.: no se lee ni se registra el detalle.
        await descartar(respuesta);
        if (respuesta.status === 400 || respuesta.status === 401) throw new ErrorDeAutorizacion();
        throw new ErrorDeProveedor(`Google respondió ${respuesta.status} al renovar el acceso`);
      }
      const datos = (await respuesta.json()) as { access_token?: unknown; expires_in?: unknown; scope?: unknown };
      verificarAlcance(datos.scope);
      if (typeof datos.access_token !== 'string' || !datos.access_token) {
        throw new ErrorDeProveedor('Google no devolvió un token de acceso');
      }
      const dura = typeof datos.expires_in === 'number' ? datos.expires_in : 3600;
      this.#acceso = { token: datos.access_token, vence: Date.now() + Math.max(60, dura - 120) * 1000 };
      return this.#acceso.token;
    }
  }

  /** GET a la API de Gmail con reintentos ante 429/5xx. Devuelve null ante 404. */
  async #get(ruta: string, parametros: URLSearchParams): Promise<unknown> {
    let renovado = false;
    let limites = 0;
    for (let intento = 0; ; intento++) {
      const token = await this.#tokenDeAcceso();
      await this.#turno();
      let respuesta: Response | null = null;
      try {
        respuesta = await fetch(`${API}${ruta}?${parametros}`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(ESPERA_MS),
        });
      } catch {
        if (intento >= REINTENTOS) throw new ErrorDeProveedor('no se pudo conectar con Gmail');
        await pausa(esperaDeReintento(null, intento));
        continue;
      }
      if (respuesta.ok) return respuesta.json();
      if (respuesta.status === 403) {
        // Gmail usa 403 tanto para límites de uso como para permisos o API deshabilitada.
        const motivo = motivoDeError(await respuesta.json().catch(() => null));
        if (MOTIVOS_DE_LIMITE.has(motivo) && limites < REINTENTOS_DE_LIMITE) {
          this.#enfriar(respuesta, ++limites);
          intento--; // los límites de uso tienen su propio contador
          continue;
        }
        throw new ErrorDeProveedor(`Gmail respondió 403${motivo ? ` (${motivo})` : ''}`);
      }
      await descartar(respuesta);
      if (respuesta.status === 401) {
        if (renovado) throw new ErrorDeAutorizacion();
        renovado = true;
        await this.#tokenDeAcceso(true);
        continue;
      }
      if (respuesta.status === 404) return null;
      if (respuesta.status === 429) {
        if (limites >= REINTENTOS_DE_LIMITE) throw new ErrorDeProveedor('Gmail respondió 429 (límite de uso)');
        this.#enfriar(respuesta, ++limites);
        intento--;
        continue;
      }
      if (respuesta.status >= 500) {
        if (intento >= REINTENTOS) throw new ErrorDeProveedor(`Gmail respondió ${respuesta.status}`);
        await pausa(esperaDeReintento(respuesta, intento));
        continue;
      }
      if (respuesta.status === 400) throw new ErrorDeProveedor('Gmail rechazó la consulta');
      throw new ErrorDeProveedor(`Gmail respondió ${respuesta.status}`);
    }
  }

  async #listar(q: string, limite: number): Promise<string[]> {
    const ids: string[] = [];
    let pagina: string | undefined;
    while (ids.length < limite) {
      const p = new URLSearchParams({ q, maxResults: String(Math.min(100, limite - ids.length)) });
      if (pagina) p.set('pageToken', pagina);
      const datos = (await this.#get('/messages', p)) as {
        messages?: Array<{ id?: string }>;
        nextPageToken?: string;
      } | null;
      for (const m of datos?.messages ?? []) {
        if (m.id && ids.length < limite) ids.push(m.id);
      }
      pagina = datos?.nextPageToken;
      if (!pagina) break;
    }
    return ids;
  }

  async uno(id: string): Promise<Correo | null> {
    const datos = await this.#get(`/messages/${encodeURIComponent(id)}`, new URLSearchParams({ format: 'full' }));
    return datos ? aCorreo(datos as MensajeGmail) : null;
  }

  async #traer(ids: readonly string[]): Promise<Correo[]> {
    const resultado: Array<Correo | null> = new Array<Correo | null>(ids.length).fill(null);
    let siguiente = 0;
    const trabajar = async (): Promise<void> => {
      for (;;) {
        const i = siguiente++;
        const id = ids[i];
        if (id === undefined) return;
        resultado[i] = await this.uno(id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(EN_PARALELO, ids.length) }, trabajar));
    return resultado.filter((c): c is Correo => c !== null);
  }

  async nuevos(desde: Date, limite: number): Promise<Correo[]> {
    const epoch = Math.floor(desde.getTime() / 1000);
    return this.#traer(await this.#listar(`in:inbox after:${epoch}`, limite));
  }

  async buscar(consulta: string, periodo: Periodo, limite: number): Promise<Correo[]> {
    return this.#traer(await this.#listar(consultaDeBusqueda(consulta, periodo), limite));
  }
}
