// Limpieza de texto de correos: todo lo que sale de aquí es lo único que ve el modelo.

export const MAX_CUERPO = 1500;
const MAX_ENTRADA = 200_000;

const ENTIDADES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü',
  iexcl: '¡', iquest: '¿', ordm: 'º', ordf: 'ª', laquo: '«', raquo: '»',
  ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  euro: '€', copy: '©', reg: '®', deg: '°', middot: '·', bull: '•',
};

function decodificarEntidades(texto: string): string {
  return texto.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (todo, cuerpo: string) => {
    if (cuerpo.startsWith('#')) {
      const codigo = cuerpo[1] === 'x' || cuerpo[1] === 'X' ? parseInt(cuerpo.slice(2), 16) : parseInt(cuerpo.slice(1), 10);
      if (!Number.isFinite(codigo) || codigo <= 0 || codigo > 0x10ffff) return ' ';
      try {
        return String.fromCodePoint(codigo);
      } catch {
        return ' ';
      }
    }
    return ENTIDADES[cuerpo] ?? todo;
  });
}

/** HTML → texto plano. Descarta scripts, estilos y citas (<blockquote>). */
export function htmlATexto(html: string): string {
  let t = html.slice(0, MAX_ENTRADA);
  t = t.replace(/<!--[\s\S]*?-->/g, ' ');
  t = t.replace(/<(script|style|head|title|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  // Citas: se quitan de adentro hacia afuera para cubrir las anidadas.
  const cita = /<blockquote\b[^>]*>(?:(?!<blockquote\b)[\s\S])*?<\/blockquote\s*>/gi;
  for (let i = 0; i < 20; i++) {
    const siguiente = t.replace(cita, '\n');
    if (siguiente === t) break;
    t = siguiente;
  }
  t = t.replace(/<br\b[^>]*>/gi, '\n');
  t = t.replace(/<\/(p|div|tr|li|h[1-6]|table|ul|ol|section|article|header|footer)\s*>/gi, '\n');
  t = t.replace(/<li\b[^>]*>/gi, '• ');
  t = t.replace(/<\/(td|th)\s*>/gi, ' ');
  t = t.replace(/<[^>]*>/g, '');
  t = t.replace(/</g, ' ');
  return decodificarEntidades(t);
}

const CORTES: readonly RegExp[] = [
  /^-- ?$/, // separador de firma
  /^_{5,}$/,
  /^-{2,}\s*(original message|mensaje original|forwarded message|mensaje reenviado)\s*-{2,}$/i,
  /^(el|on)\b.{0,200}\b(escribió|wrote)\s*:?$/i,
  /^(de|from):\s.+/i,
  /^(enviado desde|sent from|enviado con|get outlook|obtener outlook)\b/i,
];

/** Quita citas ("> ...", "El ... escribió:") y firmas; corta en el primer marcador. */
export function quitarCitasYFirmas(texto: string): string {
  const salida: string[] = [];
  const lineas = texto.split(/\r?\n/);
  for (let i = 0; i < lineas.length; i++) {
    const linea = (lineas[i] ?? '').trim();
    if (linea.startsWith('>')) continue;
    // "De:/From:" solo corta si parece un encabezado citado (no en la primera línea).
    if (CORTES.some((re, n) => re.test(linea) && (n !== 4 || salida.some((l) => l !== '')))) break;
    // "El lun... \n escribió:" partido en dos líneas.
    const siguiente = (lineas[i + 1] ?? '').trim();
    if (/^(el|on)\b/i.test(linea) && /(escribió|wrote)\s*:?$/i.test(siguiente) && linea.length < 200) break;
    salida.push(linea);
  }
  return salida.join('\n');
}

/** Reemplaza todo enlace por "[enlace]". */
export function quitarEnlaces(texto: string): string {
  return texto
    .replace(/<?\b(?:https?|ftp):\/\/[^\s<>"')\]]+>?/gi, '[enlace]')
    .replace(/\bwww\.[^\s<>"')\]]+/gi, '[enlace]')
    .replace(/\bmailto:[^\s<>"')\]]+/gi, '[enlace]')
    .replace(/(?:\[enlace\][ \t]*){2,}/g, '[enlace] ');
}

// Caracteres de control, de formato bidireccional e invisibles.
const INVISIBLES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

function recortar(texto: string, max: number): string {
  const puntos = Array.from(texto);
  if (puntos.length <= max) return texto;
  return puntos.slice(0, Math.max(0, max - 1)).join('').trimEnd() + '…';
}

/** Una sola línea, sin caracteres de control ni bidi, recortada a `max`. */
export function textoCorto(texto: string, max: number): string {
  const limpio = texto.replace(INVISIBLES, ' ').replace(/\s+/g, ' ').trim();
  return recortar(limpio, max);
}

/** Cuerpo listo para el modelo: texto plano, sin citas, firmas ni enlaces, hasta 1500 caracteres. */
export function limpiarCuerpo(crudo: string, esHtml: boolean): string {
  let t = esHtml ? htmlATexto(crudo) : crudo.slice(0, MAX_ENTRADA);
  t = quitarCitasYFirmas(t);
  t = quitarEnlaces(t);
  t = t.replace(INVISIBLES, ' ');
  t = t
    .split('\n')
    .map((l) => l.replace(/[ \t\u00A0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return recortar(t, MAX_CUERPO);
}

export function escaparXml(texto: string): string {
  return texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
