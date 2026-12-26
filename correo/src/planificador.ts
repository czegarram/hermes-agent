// Disparo del resumen a la hora configurada, con recuperación y reintentos.
import { config } from './config.js';
import { ejecucionDe, purgar, registrarIntento } from './db.js';
import { claseDeError, registrar } from './registro.js';
import { resumenConCandado } from './resumen.js';

const CADA_MS = 60_000;
const ESPERA_REINTENTO_MS = 15 * 60_000;
const MAX_INTENTOS = 4;

const DIAS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface AhoraEnZona {
  /** AAAA-MM-DD en la zona. */
  fecha: string;
  /** HH:MM (24 h) en la zona. */
  hora: string;
  /** 0 = domingo … 6 = sábado. */
  dia: number;
}

export function ahoraEnZona(instante: Date, zona: string): AhoraEnZona {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: zona,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  }).formatToParts(instante);
  const p = (tipo: Intl.DateTimeFormatPartTypes): string => partes.find((x) => x.type === tipo)?.value ?? '';
  return {
    fecha: `${p('year')}-${p('month')}-${p('day')}`,
    hora: `${p('hour')}:${p('minute')}`,
    dia: DIAS[p('weekday')] ?? -1,
  };
}

/** ¿Corresponde correr ahora? Lunes a viernes, a partir de la hora configurada. */
export function tocaCorrer(ahora: AhoraEnZona, horaConfigurada: string): boolean {
  return ahora.dia >= 1 && ahora.dia <= 5 && ahora.hora >= horaConfigurada;
}

let corriendo = false;

async function revisar(): Promise<void> {
  if (corriendo) return;
  corriendo = true;
  try {
    const c = config();
    const ahora = ahoraEnZona(new Date(), c.resumenZona);
    if (!tocaCorrer(ahora, c.resumenHora)) return;
    const previa = await ejecucionDe(ahora.fecha);
    if (previa?.estado === 'ok') return;
    if (previa && previa.intentos >= MAX_INTENTOS) return;
    if (previa && Date.now() - previa.ultimoIntento.getTime() < ESPERA_REINTENTO_MS) return;

    const intento = (previa?.intentos ?? 0) + 1;
    try {
      const r = await resumenConCandado({ enviar: true });
      if (!r.obtenido) {
        registrar('planificador.ocupado', { fecha: ahora.fecha });
        return; // otro proceso está corriendo; no cuenta como intento
      }
      await registrarIntento(ahora.fecha, 'ok');
      registrar('planificador.ok', { fecha: ahora.fecha, intento });
      await purgar().catch(() => {});
    } catch (error) {
      registrar('planificador.fallo', { fecha: ahora.fecha, intento, error: claseDeError(error) });
      await registrarIntento(ahora.fecha, 'fallo').catch(() => {});
    }
  } catch (error) {
    registrar('planificador.error', { error: claseDeError(error) });
  } finally {
    corriendo = false;
  }
}

export function iniciarPlanificador(): () => void {
  void revisar();
  const temporizador = setInterval(() => void revisar(), CADA_MS);
  return () => clearInterval(temporizador);
}
