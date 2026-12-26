// AES-256-GCM. Formato: v1.<iv>.<tag>.<datos>, cada parte en base64.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';

function validarClave(clave: Buffer): void {
  if (clave.length !== 32) throw new Error('La clave de cifrado debe tener 32 bytes');
}

export function cifrar(texto: string, clave: Buffer): string {
  validarClave(clave);
  const iv = randomBytes(12);
  const cifrador = createCipheriv('aes-256-gcm', clave, iv);
  const datos = Buffer.concat([cifrador.update(texto, 'utf8'), cifrador.final()]);
  const tag = cifrador.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), datos.toString('base64')].join('.');
}

export function descifrar(cifrado: string, clave: Buffer): string {
  validarClave(clave);
  const partes = cifrado.split('.');
  const [version, iv, tag, datos] = partes;
  if (partes.length !== 4 || version !== VERSION || !iv || !tag || datos === undefined) {
    throw new Error('Formato de dato cifrado no reconocido');
  }
  const ivBytes = Buffer.from(iv, 'base64');
  const tagBytes = Buffer.from(tag, 'base64');
  if (ivBytes.length !== 12 || tagBytes.length !== 16) {
    throw new Error('Formato de dato cifrado no reconocido');
  }
  const descifrador = createDecipheriv('aes-256-gcm', clave, ivBytes, { authTagLength: 16 });
  descifrador.setAuthTag(tagBytes);
  return Buffer.concat([descifrador.update(Buffer.from(datos, 'base64')), descifrador.final()]).toString('utf8');
}
