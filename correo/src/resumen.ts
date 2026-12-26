// El proceso fijo del resumen diario y el armado del mensaje.
import { config } from './config.js';
import {
  type Cuenta,
  auditar,
  conCandado,
  cuentasActivas,
  hayRemitentes,
  marcaDe,
  registrarEntrega,
  remitentesConocidos,
  yaProcesados,
} from './db.js';
import { textoCorto } from './limpieza.js';
import { type Categoria, clasificar, usoVacio } from './modelo.js';
import { adaptadorPara } from './proveedores/index.js';
import { type Correo, ErrorDeAutorizacion, ErrorDeProveedor } from './proveedores/tipos.js';
import { claseDeError, registrar } from './registro.js';
import { avisar, enviarSignal } from './salida.js';

const SOLAPAMIENTO_MS = 10 * 60_000;
const MAX_POR_CUENTA = 200;
const MAX_MENSAJE = 6000;
/** Tope de líneas (remitentes) en "Para revisar"; "Requieren acción" nunca se recorta por cantidad. */
const MAX_REVISAR = 6;
const TOP_INFORMATIVOS = 3;
const MAX_RESUMENES_POR_GRUPO = 2;
const ETIQUETAS_INFO = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL']);
const NOMBRE_PROVEEDOR: Record<string, string> = { gmail: 'Gmail', m365: 'M365', zoho: 'Zoho' };

export interface Item {
  /** Etiqueta de la cuenta, p. ej. "Gmail jose@ejemplo.com". */
  cuenta: string;
  remitente: string;
  categoria: Categoria;
  resumen: string;
  nuevo: boolean;
}

export interface Falla {
  cuenta: string;
  motivo: string;
}

export interface DatosDelMensaje {
  ahora: Date;
  desde: Date;
  zona: string;
  items: readonly Item[];
  fallas: readonly Falla[];
  avisos?: readonly string[];
  variasCuentas: boolean;
}

function partesDeFecha(fecha: Date, zona: string): { dia: string; hora: string } {
  const partes = new Intl.DateTimeFormat('es-UY', {
    timeZone: zona,
    hourCycle: 'h23',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(fecha);
  const p = (tipo: Intl.DateTimeFormatPartTypes): string =>
    (partes.find((x) => x.type === tipo)?.value ?? '').replace(/\./g, '').toLowerCase();
  return { dia: `${p('weekday')} ${p('day')} ${p('month')}`, hora: `${p('hour')}:${p('minute')}` };
}

interface Grupo {
  cuenta: string;
  remitente: string;
  nuevo: boolean;
  cantidad: number;
  /** Resúmenes distintos entre sí, en orden de llegada. */
  resumenes: string[];
}

function palabras(texto: string): Set<string> {
  const limpio = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return new Set(limpio.split(/[^a-z0-9]+/).filter((p) => p.length > 3));
}

/** Dos resúmenes dicen lo mismo si comparten la mayoría de sus palabras. */
export function seParecen(a: string, b: string): boolean {
  const pa = palabras(a);
  const pb = palabras(b);
  if (pa.size === 0 || pb.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let comunes = 0;
  for (const p of pa) if (pb.has(p)) comunes++;
  return comunes / (pa.size + pb.size - comunes) >= 0.6;
}

/** Junta los correos del mismo remitente y descarta los resúmenes repetidos. */
export function agrupar(items: readonly Item[]): Grupo[] {
  const grupos = new Map<string, Grupo>();
  for (const item of items) {
    const clave = `${item.cuenta}\n${item.remitente.toLowerCase()}`;
    let g = grupos.get(clave);
    if (!g) {
      g = { cuenta: item.cuenta, remitente: item.remitente, nuevo: false, cantidad: 0, resumenes: [] };
      grupos.set(clave, g);
    }
    g.cantidad += 1;
    g.nuevo ||= item.nuevo;
    if (item.resumen && !g.resumenes.some((r) => seParecen(r, item.resumen))) g.resumenes.push(item.resumen);
  }
  return [...grupos.values()];
}

function lineaDeGrupo(g: Grupo, variasCuentas: boolean): string {
  const prefijo = variasCuentas ? `[${g.cuenta}] ` : '';
  const cantidad = g.cantidad > 1 ? ` (${g.cantidad})` : '';
  const visibles = g.resumenes.slice(0, MAX_RESUMENES_POR_GRUPO).map((r) => r.replace(/[.;\s]+$/, ''));
  const resto = g.resumenes.length - visibles.length;
  const texto = visibles.join('; ') + (resto > 0 ? `; y ${resto} más` : visibles.length > 0 ? '.' : '');
  return `• ${prefijo}${g.remitente}${cantidad}${g.nuevo ? ' 🆕' : ''} · ${texto}`;
}

/** Arma el mensaje en texto plano (máximo 6000 caracteres). */
export function armarMensaje(d: DatosDelMensaje): string {
  const ahora = partesDeFecha(d.ahora, d.zona);
  const desde = partesDeFecha(d.desde, d.zona);
  const cabecera = `📬 Resumen de correo · ${ahora.dia}\nDesde ${desde.dia}, ${desde.hora}`;

  const pie: string[] = [];
  for (const f of d.fallas) pie.push(`⚠️ No se pudo leer ${f.cuenta}: ${f.motivo}.`);
  for (const a of d.avisos ?? []) pie.push(`⚠️ ${a}`);
  const textoPie = pie.length > 0 ? `\n\n${pie.join('\n')}` : '';

  if (d.items.length === 0) return `${cabecera}\n\n📭 Sin correos nuevos.${textoPie}`.slice(0, MAX_MENSAJE);

  const accion = d.items.filter((i) => i.categoria === 'accion');
  const revisar = d.items.filter((i) => i.categoria === 'revisar');
  const info = d.items.filter((i) => i.categoria === 'info');

  let lineaInfo = '';
  if (info.length > 0) {
    const cuenta = new Map<string, number>();
    for (const i of info) cuenta.set(i.remitente, (cuenta.get(i.remitente) ?? 0) + 1);
    const orden = [...cuenta.entries()].sort((a, b) => b[1] - a[1]);
    const top = orden.slice(0, TOP_INFORMATIVOS).map(([nombre, k]) => `${nombre} (${k})`);
    lineaInfo = `\n\n⚪ Informativos: ${info.length} — ${top.join(', ')}${orden.length > TOP_INFORMATIVOS ? ' y otros' : ''}`;
  }

  // Las secciones se llenan hasta agotar el espacio; el pie siempre entra.
  const NOTA_RECORTE = '\n… y más (mensaje recortado)';
  let libre = MAX_MENSAJE - cabecera.length - lineaInfo.length - textoPie.length - NOTA_RECORTE.length;
  let cuerpo = '';
  let recortado = false;
  const secciones: Array<[string, Item[], number]> = [
    ['🔴 Requieren acción', accion, Infinity],
    ['🟡 Para revisar', revisar, MAX_REVISAR],
  ];
  for (const [titulo, items, tope] of secciones) {
    if (items.length === 0 || recortado) continue;
    const encabezado = `\n\n${titulo} (${items.length})`;
    if (encabezado.length > libre) {
      recortado = true;
      break;
    }
    cuerpo += encabezado;
    libre -= encabezado.length;
    const grupos = agrupar(items);
    const ocultos = grupos.slice(tope).reduce((n, g) => n + g.cantidad, 0);
    for (const [i, grupo] of grupos.entries()) {
      const linea = i < tope ? `\n${lineaDeGrupo(grupo, d.variasCuentas)}` : `\n… y ${ocultos} más`;
      if (linea.length > libre) {
        recortado = true;
        break;
      }
      cuerpo += linea;
      libre -= linea.length;
      if (i >= tope) break;
    }
  }
  return `${cabecera}${cuerpo}${recortado ? NOTA_RECORTE : ''}${lineaInfo}${textoPie}`;
}

function etiquetaDeCuenta(c: Cuenta): string {
  return `${NOMBRE_PROVEEDOR[c.proveedor] ?? c.proveedor} ${textoCorto(c.direccion, 80)}`;
}

function motivoDe(error: unknown): string {
  if (error instanceof ErrorDeAutorizacion) return 'necesita volver a autorizarse';
  // Solo los errores propios llevan mensajes pensados para mostrarse.
  if (error instanceof ErrorDeProveedor) return textoCorto(error.message, 100);
  if (error instanceof Error && /Etapa 3/.test(error.message)) return textoCorto(error.message, 100);
  return 'error inesperado';
}

function nombreDeRemitente(c: Correo): string {
  return textoCorto(c.remitenteNombre || c.remitenteDireccion || '(sin remitente)', 40);
}

export interface ResultadoDelResumen {
  texto: string;
  enviado: boolean;
  correos: number;
  cuentasLeidas: number;
  fallas: readonly Falla[];
}

export async function ejecutarResumen(opciones: { enviar: boolean }): Promise<ResultadoDelResumen> {
  const inicio = new Date();
  const c = config();
  const cuentas = await cuentasActivas();
  if (cuentas.length === 0) throw new Error('No hay cuentas autorizadas');

  const leidas: Array<{ cuenta: Cuenta; desde: Date; correos: Correo[] }> = [];
  const fallas: Falla[] = [];
  const avisos: string[] = [];

  // 1. Leer cada cuenta; una falla no detiene a las demás.
  for (const cuenta of cuentas) {
    const t0 = Date.now();
    try {
      const desde = (await marcaDe(cuenta.id)) ?? new Date(inicio.getTime() - 24 * 3_600_000);
      const traidos = await adaptadorPara(cuenta).nuevos(new Date(desde.getTime() - SOLAPAMIENTO_MS), MAX_POR_CUENTA);
      const vistos = await yaProcesados(cuenta.id, traidos.map((x) => x.id));
      const correos = traidos.filter((x) => !vistos.has(x.id));
      if (traidos.length >= MAX_POR_CUENTA) {
        avisos.push(`${etiquetaDeCuenta(cuenta)}: hay más de ${MAX_POR_CUENTA} correos; solo se incluyen los más recientes.`);
      }
      leidas.push({ cuenta, desde, correos });
      await auditar('resumen.cuenta', cuenta.id, { ok: true, traidos: traidos.length, nuevos: correos.length, ms: Date.now() - t0 });
    } catch (error) {
      fallas.push({ cuenta: etiquetaDeCuenta(cuenta), motivo: motivoDe(error) });
      await auditar('resumen.cuenta', cuenta.id, { ok: false, error: claseDeError(error), ms: Date.now() - t0 });
    }
  }
  if (leidas.length === 0) {
    throw new Error(`No se pudo leer ninguna cuenta: ${fallas.map((f) => `${f.cuenta} (${f.motivo})`).join('; ')}`);
  }

  // 2 y 3. Promociones y redes van directo a "info"; el resto pasa por el modelo.
  const todos = leidas.flatMap((l) => l.correos.map((correo) => ({ cuenta: l.cuenta, correo })));
  const paraModelo = todos.filter((x) => !x.correo.etiquetas.some((e) => ETIQUETAS_INFO.has(e)));
  const uso = usoVacio();
  const clasificados = await clasificar(paraModelo.map((x) => x.correo), uso);
  const porCorreo = new Map(paraModelo.map((x, i) => [x.correo, clasificados[i]] as const));

  // 4. Remitentes nuevos (salvo en la primera ejecución).
  const direcciones = [...new Set(todos.map((x) => x.correo.remitenteDireccion).filter(Boolean))];
  const primeraVez = !(await hayRemitentes());
  const conocidos = primeraVez ? new Set<string>() : await remitentesConocidos(direcciones);

  const items: Item[] = todos.map(({ cuenta, correo }) => {
    const cl = porCorreo.get(correo);
    return {
      cuenta: etiquetaDeCuenta(cuenta),
      remitente: nombreDeRemitente(correo),
      categoria: cl?.categoria ?? 'info',
      resumen: cl?.resumen ?? '',
      nuevo: !primeraVez && correo.remitenteDireccion !== '' && !conocidos.has(correo.remitenteDireccion),
    };
  });

  // 5. Mensaje.
  const desde = new Date(Math.min(...leidas.map((l) => l.desde.getTime())));
  const texto = armarMensaje({
    ahora: inicio,
    desde,
    zona: c.resumenZona,
    items,
    fallas,
    avisos,
    variasCuentas: cuentas.length > 1,
  });

  // 6. Enviar y recién después registrar todo en una sola transacción.
  if (opciones.enviar) {
    await enviarSignal(texto);
    await registrarEntrega({
      texto,
      marcas: leidas.map((l) => ({ cuentaId: l.cuenta.id, hasta: inicio })),
      procesados: todos.map((x) => ({ cuentaId: x.cuenta.id, mensajeId: x.correo.id })),
      remitentes: direcciones,
    });
  }

  await auditar('resumen.ejecucion', null, {
    enviado: opciones.enviar,
    correos: todos.length,
    al_modelo: paraModelo.length,
    accion: items.filter((i) => i.categoria === 'accion').length,
    revisar: items.filter((i) => i.categoria === 'revisar').length,
    info: items.filter((i) => i.categoria === 'info').length,
    cuentas_leidas: leidas.length,
    cuentas_con_falla: fallas.length,
    llamadas_modelo: uso.llamadas,
    tokens_entrada: uso.tokensEntrada,
    tokens_salida: uso.tokensSalida,
    caracteres: texto.length,
    ms: Date.now() - inicio.getTime(),
  });

  return { texto, enviado: opciones.enviar, correos: todos.length, cuentasLeidas: leidas.length, fallas };
}

function motivoPublico(error: unknown): string {
  // Los errores propios no llevan contenido de correos ni secretos.
  return error instanceof Error ? textoCorto(`${error.name}: ${error.message}`, 300) : 'error desconocido';
}

/**
 * Corre el resumen bajo el candado de Postgres, con avisos a Healthchecks cuando envía.
 * Devuelve { obtenido: false } si ya hay otra ejecución en curso.
 */
export async function resumenConCandado(opciones: {
  enviar: boolean;
}): Promise<{ obtenido: true; valor: ResultadoDelResumen } | { obtenido: false }> {
  return conCandado(async () => {
    if (!opciones.enviar) return ejecutarResumen(opciones);
    await avisar('/start');
    try {
      const r = await ejecutarResumen(opciones);
      if (r.fallas.length > 0) {
        await avisar('/fail', `Cuentas sin leer: ${r.fallas.map((f) => `${f.cuenta} (${f.motivo})`).join('; ')}`);
      } else {
        await avisar('');
      }
      registrar('resumen.ok', { correos: r.correos, cuentas: r.cuentasLeidas, fallas: r.fallas.length });
      return r;
    } catch (error) {
      await auditar('resumen.fallo', null, { error: claseDeError(error) });
      await avisar('/fail', motivoPublico(error));
      throw error;
    }
  });
}
