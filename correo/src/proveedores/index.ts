import { config } from '../config.js';
import { descifrar } from '../cifrado.js';
import type { Cuenta } from '../db.js';
import { AdaptadorGmail } from './gmail.js';
import type { Adaptador } from './tipos.js';

// Un adaptador por cuenta, para reutilizar el token de acceso en memoria.
const adaptadores = new Map<string, { tokenCifrado: string; adaptador: Adaptador }>();

export function adaptadorPara(cuenta: Cuenta): Adaptador {
  const previo = adaptadores.get(cuenta.id);
  if (previo && previo.tokenCifrado === cuenta.tokenCifrado) return previo.adaptador;
  let adaptador: Adaptador;
  switch (cuenta.proveedor) {
    case 'gmail': {
      const c = config();
      adaptador = new AdaptadorGmail({
        clientId: c.googleClientId,
        clientSecret: c.googleClientSecret,
        refreshToken: descifrar(cuenta.tokenCifrado, c.claveCifrado),
      });
      break;
    }
    case 'm365':
    case 'zoho':
      throw new Error(`El proveedor ${cuenta.proveedor} llega en la Etapa 3`);
    default:
      throw new Error('Proveedor desconocido');
  }
  adaptadores.set(cuenta.id, { tokenCifrado: cuenta.tokenCifrado, adaptador });
  return adaptador;
}
