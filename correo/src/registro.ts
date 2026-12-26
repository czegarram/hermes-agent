// Registro en stdout: una línea JSON por evento, solo con metadatos.
// Nunca pasar cuerpos de correo, tokens ni respuestas de proveedores.

type Dato = string | number | boolean | null | undefined;

export function registrar(evento: string, datos: Record<string, Dato> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), evento, ...datos }));
}

/** Nombre de la clase del error: apto para registros sin arriesgar contenido. */
export function claseDeError(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
