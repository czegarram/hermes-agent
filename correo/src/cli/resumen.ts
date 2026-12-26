// Resumen manual. Sin argumentos: prueba (no envía ni toca tablas). Con --enviar: envía por Signal.
import { cerrar, migrar } from '../db.js';
import { resumenConCandado } from '../resumen.js';

async function principal(): Promise<number> {
  const args = process.argv.slice(2);
  const desconocidos = args.filter((a) => a !== '--enviar');
  if (desconocidos.length > 0) {
    console.error('Uso: node dist/cli/resumen.js [--enviar]');
    return 2;
  }
  const enviar = args.includes('--enviar');
  await migrar();
  const r = await resumenConCandado({ enviar });
  if (!r.obtenido) {
    console.error('Ya hay un resumen en curso; probá de nuevo en unos minutos.');
    return 3;
  }
  if (enviar) {
    console.log(`Resumen enviado: ${r.valor.correos} correo(s), ${r.valor.cuentasLeidas} cuenta(s) leída(s).`);
  } else {
    console.log('── PRUEBA: no se envió ni se guardó nada ──\n');
    console.log(r.valor.texto);
  }
  for (const f of r.valor.fallas) console.error(`Aviso: no se pudo leer ${f.cuenta}: ${f.motivo}.`);
  return 0;
}

principal()
  .catch((error: unknown) => {
    console.error(`Falló el resumen: ${error instanceof Error ? error.message : 'error desconocido'}`);
    return 1;
  })
  .then(async (codigo) => {
    await cerrar().catch(() => {});
    process.exit(codigo);
  });
