// Envío por signal-cli (JSON-RPC) y avisos a Healthchecks.
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { textoCorto } from './limpieza.js';

export class ErrorDeEnvio extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorDeEnvio';
  }
}

export async function enviarSignal(texto: string): Promise<void> {
  const c = config();
  let respuesta: Response;
  try {
    respuesta = await fetch(c.signalRpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'send',
        params: { recipient: [c.resumenDestino], message: texto },
        id: randomUUID(),
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new ErrorDeEnvio('no se pudo conectar con signal-cli');
  }
  if (!respuesta.ok) {
    await respuesta.body?.cancel().catch(() => {});
    throw new ErrorDeEnvio(`signal-cli respondió HTTP ${respuesta.status}`);
  }
  let datos: { error?: { code?: unknown } | null };
  try {
    datos = (await respuesta.json()) as typeof datos;
  } catch {
    throw new ErrorDeEnvio('signal-cli devolvió una respuesta que no es JSON');
  }
  if (datos.error) {
    // Solo el código: el mensaje de error puede repetir datos del envío.
    const codigo = typeof datos.error.code === 'number' ? datos.error.code : 'desconocido';
    throw new ErrorDeEnvio(`signal-cli rechazó el envío (código ${codigo})`);
  }
}

/** Aviso a Healthchecks. Un fallo aquí nunca hace fallar la ejecución. */
export async function avisar(sufijo: '' | '/start' | '/fail', motivo?: string): Promise<void> {
  const base = config().healthcheckUrl;
  if (!base) return;
  try {
    const respuesta = await fetch(`${base}${sufijo}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: motivo ? textoCorto(motivo, 500) : '',
      signal: AbortSignal.timeout(10_000),
    });
    await respuesta.body?.cancel().catch(() => {});
  } catch {
    // Se ignora a propósito.
  }
}
