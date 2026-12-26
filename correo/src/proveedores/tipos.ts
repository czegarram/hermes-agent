// Interfaz común de los adaptadores de correo (Gmail hoy; M365 y Zoho en la Etapa 3).

export type Proveedor = 'gmail' | 'm365' | 'zoho';

export interface Correo {
  /** Id del mensaje en el proveedor. */
  id: string;
  fecha: Date;
  remitenteNombre: string;
  remitenteDireccion: string;
  asunto: string;
  /** Cuerpo ya limpio y recortado (ver limpieza.ts). Nunca se guarda ni se registra. */
  cuerpo: string;
  /** Etiquetas del proveedor, p. ej. CATEGORY_PROMOTIONS. */
  etiquetas: readonly string[];
}

/** Período de búsqueda: desde `desde` (inclusive) hasta `hasta` (exclusive; sin tope si falta). */
export interface Periodo {
  desde: Date;
  hasta?: Date;
}

export interface Adaptador {
  /** Correos de la bandeja de entrada recibidos desde `desde`, los más recientes primero. */
  nuevos(desde: Date, limite: number): Promise<Correo[]>;
  /** Búsqueda con la sintaxis del proveedor dentro de un período, los más recientes primero. */
  buscar(consulta: string, periodo: Periodo, limite: number): Promise<Correo[]>;
  /** Un correo por id; null si no existe. */
  uno(id: string): Promise<Correo | null>;
}

/** El acceso fue revocado o venció: la cuenta necesita volver a autorizarse. */
export class ErrorDeAutorizacion extends Error {
  constructor(mensaje = 'necesita volver a autorizarse') {
    super(mensaje);
    this.name = 'ErrorDeAutorizacion';
  }
}

/** Error de un proveedor con un mensaje apto para mostrar (sin contenido de respuestas). */
export class ErrorDeProveedor extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorDeProveedor';
  }
}
