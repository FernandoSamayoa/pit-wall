// Pasa al catálogo (index.html) las correcciones de volante que Fer hace
// desde la ficha de un carro. Las lee de Firestore (users/{uid}, sección
// "volantes") con una cuenta de servicio. Lo corre el workflow
// .github/workflows/volantes.yml; ver README ("Correcciones de volante").
//
//   node scripts/aplicar-volantes.mjs aplicar     edita index.html y escribe el resumen
//   node scripts/aplicar-volantes.mjs marcar <pr> marca como "aplicado" lo del resumen
//   node scripts/aplicar-volantes.mjs limpiar     borra las ya aplicadas que el catálogo incluye
//
// Variables: FIREBASE_SERVICE_ACCOUNT (JSON), PITWALL_UID. Para probar sin
// Firestore: VOLANTES_JSON=<archivo con el mapa de volantes> (solo "aplicar").
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { parseExpressionAt } from "acorn";

const ARCHIVO = "index.html";
const RESUMEN = process.env.RESUMEN || "volantes-resumen.json";
// Una corrección aplicada se borra de Firestore al día siguiente, cuando el
// despliegue ya llegó a todos los dispositivos.
const ESPERA_LIMPIEZA_MS = 20 * 3600 * 1000;
// Palabras que indican que una nota escrita a mano habla del volante
const MENCIONA_VOLANTE = /\b(aro|volante|levas?|redondo|flat bottom|formula 2\.5x|gt neo|mclaren gt3|clutch paddles?)\b/i;

// ---------- Firestore ----------
let _db = null;
async function db() {
  if (_db) return _db;
  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const cuenta = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "null");
  if (!cuenta) throw new Error("Falta FIREBASE_SERVICE_ACCOUNT");
  initializeApp({ credential: cert(cuenta) });
  _db = getFirestore();
  return _db;
}
function docUsuario(d) {
  const uid = process.env.PITWALL_UID;
  if (!uid) throw new Error("Falta PITWALL_UID");
  return d.collection("users").doc(uid);
}
async function leerVolantes() {
  if (process.env.VOLANTES_JSON) return JSON.parse(readFileSync(process.env.VOLANTES_JSON, "utf8"));
  const snap = await docUsuario(await db()).get();
  if (!snap.exists) throw new Error("No existe el documento de la cuenta en Firestore");
  return snap.get("volantes") || {};
}

// ---------- Catálogo ----------
function leerCatalogo(html) {
  const sims = {};
  const bloque = html.slice(html.indexOf("const SIMS = ["), html.indexOf("];", html.indexOf("const SIMS = [")));
  for (const m of bloque.matchAll(/\{\s*k:\s*"(\w+)",[^}]*?data:\s*(\w+)/g)) sims[m[1]] = m[2];
  const cats = {};
  const ini = html.indexOf("const CATS = {");
  const cuerpo = html.slice(ini, html.indexOf("\n    };", ini));
  for (const m of cuerpo.matchAll(/^\s*(\w+):\s*\{[^}]*?\bw:\s*"(\w+)"/gm)) cats[m[1]] = m[2];
  const ruedas = [];
  const w0 = html.indexOf("const WHEELS = {");
  const wCuerpo = html.slice(w0, html.indexOf("\n    };", w0));
  for (const m of wCuerpo.matchAll(/^      (\w+):\s*\{/gm)) ruedas.push(m[1]);
  if (!Object.keys(sims).length || !Object.keys(cats).length || !ruedas.length)
    throw new Error("No pude leer SIMS, CATS o WHEELS de index.html");
  return { sims, cats, ruedas };
}

// Busca la línea c("nombre", ...) del carro dentro del array de su sim
function ubicarCarro(html, arreglo, nombre) {
  const ini = html.indexOf(`const ${arreglo} = [`);
  if (ini < 0) return null;
  const fin = html.indexOf("\n    ];", ini);
  let pos = ini;
  while (true) {
    const i = html.indexOf('\n      c("', pos);
    if (i < 0 || i > fin) return null;
    const inicio = i + 7; // la "c"
    // Cada carro ocupa una línea "c(...)," : se parsea solo esa línea (sin la
    // coma final, que el parser tomaría como operador) y se corrigen las
    // posiciones para que apunten al archivo completo.
    const finL = html.indexOf("\n", inicio);
    const texto = html.slice(inicio, finL).replace(/,\s*$/, "");
    let nodo;
    try { nodo = parseExpressionAt(texto, 0, { ecmaVersion: 2022 }); } catch { pos = i + 1; continue; }
    desplazar(nodo, inicio);
    if (nodo.type === "CallExpression" && nodo.arguments[0] && nodo.arguments[0].value === nombre) {
      const finLinea = html.indexOf("\n", nodo.end);
      const notas = [];
      const opciones = nodo.arguments[5] && nodo.arguments[5].type === "ObjectExpression" ? nodo.arguments[5] : null;
      const prop = (k) => opciones && opciones.properties.find((p) => p.key && (p.key.name === k || p.key.value === k));
      const pNotas = prop("notas");
      if (pNotas && pNotas.value.type === "ArrayExpression")
        for (const e of pNotas.value.elements) if (e && e.type === "Literal") notas.push(e.value);
      return {
        nodo, opciones, pW: prop("w"), notas,
        cat: nodo.arguments[1] && nodo.arguments[1].value,
        desc: nodo.arguments[4] && nodo.arguments[4].value,
        linea: [i + 1, finLinea],
      };
    }
    pos = i + 1;
  }
}

// Suma "base" a start/end de todos los nodos del árbol
function desplazar(n, base) {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) return n.forEach((x) => desplazar(x, base));
  if (typeof n.start === "number") { n.start += base; n.end += base; }
  for (const k of Object.keys(n)) if (k !== "start" && k !== "end" && n[k] && typeof n[k] === "object") desplazar(n[k], base);
}

const volanteDe = (carro, cats) => (carro.pW ? carro.pW.value.value : cats[carro.cat]);

// Devuelve el html con el volante del carro cambiado a w
function editar(html, carro, w, cats) {
  const porDefecto = cats[carro.cat] === w;
  const { opciones, pW, nodo } = carro;
  if (porDefecto) {
    if (!pW) return html;
    if (opciones.properties.length === 1) {
      // ", { w: "x" }" entero fuera
      return html.slice(0, nodo.arguments[4].end) + html.slice(opciones.end);
    }
    const idx = opciones.properties.indexOf(pW);
    if (idx < opciones.properties.length - 1) {
      const sig = opciones.properties[idx + 1];
      return html.slice(0, pW.start) + html.slice(sig.start);
    }
    const prev = opciones.properties[idx - 1];
    return html.slice(0, prev.end) + html.slice(pW.end);
  }
  if (pW) return html.slice(0, pW.value.start) + JSON.stringify(w) + html.slice(pW.value.end);
  if (opciones) {
    const primero = opciones.properties[0];
    if (!primero) return html.slice(0, opciones.start) + `{ w: ${JSON.stringify(w)} }` + html.slice(opciones.end);
    return html.slice(0, primero.start) + `w: ${JSON.stringify(w)}, ` + html.slice(primero.start);
  }
  // Sin objeto de opciones: se agrega después de la descripción
  if (nodo.arguments.length !== 5) throw new Error("Forma inesperada de c(...)");
  return html.slice(0, nodo.arguments[4].end) + `, { w: ${JSON.stringify(w)} }` + html.slice(nodo.arguments[4].end);
}

// ---------- Comandos ----------
async function aplicar() {
  let html = readFileSync(ARCHIVO, "utf8");
  const { sims, cats, ruedas } = leerCatalogo(html);
  const volantes = await leerVolantes();
  const r = { cambiados: [], yaEnCatalogo: [], saltados: [], avisos: [] };
  const nombre = (clave) => clave.slice(clave.indexOf(":") + 1);
  const sim = (clave) => clave.slice(0, clave.indexOf(":"));

  for (const [clave, ov] of Object.entries(volantes).sort(([a], [b]) => a.localeCompare(b))) {
    if (!ov || ov.estado === "aplicado") continue;
    const salta = (motivo) => r.saltados.push({ clave, motivo });
    if (!ruedas.includes(ov.w)) { salta(`aro desconocido "${ov.w}"`); continue; }
    const arreglo = sims[sim(clave)];
    if (!arreglo) { salta(`sim desconocido "${sim(clave)}"`); continue; }
    const carro = ubicarCarro(html, arreglo, nombre(clave));
    if (!carro) { salta("no encontré el carro en el catálogo (¿renombrado o borrado?)"); continue; }
    const actual = volanteDe(carro, cats);
    if (actual === ov.w) { r.yaEnCatalogo.push({ clave, w: ov.w }); continue; }
    if (ov.antes && actual !== ov.antes) {
      salta(`el catálogo ya cambió: decía "${ov.antes}" al corregir y ahora dice "${actual}"`);
      continue;
    }
    html = editar(html, carro, ov.w, cats);
    // Verificación: se vuelve a leer el carro y debe dar el aro corregido
    const otra = ubicarCarro(html, arreglo, nombre(clave));
    if (!otra || volanteDe(otra, cats) !== ov.w) throw new Error(`La edición de ${clave} no dio el aro esperado`);
    r.cambiados.push({ clave, sim: sim(clave), carro: nombre(clave), antes: actual, despues: ov.w });
    const notas = [carro.desc, ...carro.notas].filter((t) => typeof t === "string" && MENCIONA_VOLANTE.test(t));
    if (notas.length) r.avisos.push({ clave, notas });
  }
  if (r.cambiados.length) writeFileSync(ARCHIVO, html);
  writeFileSync(RESUMEN, JSON.stringify(r, null, 2));
  writeFileSync("volantes-pr.md", cuerpoPR(r));
  console.log(`Cambiados: ${r.cambiados.length} · ya en el catálogo: ${r.yaEnCatalogo.length} · saltados: ${r.saltados.length}`);
  for (const s of r.saltados) console.log(`  saltado ${s.clave}: ${s.motivo}`);
  if (process.env.GITHUB_OUTPUT)
    writeFileSync(process.env.GITHUB_OUTPUT, `cambios=${r.cambiados.length}\nmarcar=${r.cambiados.length + r.yaEnCatalogo.length}\n`, { flag: "a" });
}

function cuerpoPR(r) {
  const L = [];
  L.push("Correcciones de volante hechas desde la ficha de cada carro en la app.", "");
  if (r.cambiados.length) {
    L.push("| Sim | Carro | Antes | Después |", "| --- | --- | --- | --- |");
    for (const c of r.cambiados) L.push(`| ${c.sim} | ${c.carro} | ${c.antes} | ${c.despues} |`);
    L.push("");
  }
  if (r.avisos.length) {
    L.push("**Notas que mencionan el volante** (no se tocaron; el override de Fer manda):", "");
    for (const a of r.avisos) L.push(`- ${a.clave}: ${a.notas.map((n) => `“${n.length > 140 ? n.slice(0, 140) + "…" : n}”`).join(" ")}`);
    L.push("");
  }
  if (r.saltados.length) {
    L.push("**No aplicadas** (siguen pendientes en la app):", "");
    for (const s of r.saltados) L.push(`- ${s.clave}: ${s.motivo}`);
    L.push("");
  }
  L.push("Generado por `scripts/aplicar-volantes.mjs` (workflow `volantes.yml`).");
  return L.join("\n") + "\n";
}

async function marcar(pr) {
  if (!existsSync(RESUMEN)) throw new Error("No hay resumen: corre primero 'aplicar'");
  const r = JSON.parse(readFileSync(RESUMEN, "utf8"));
  const { FieldPath } = await import("firebase-admin/firestore");
  const ref = docUsuario(await db());
  const ahora = Date.now();
  const args = [];
  for (const { clave } of [...r.cambiados, ...r.yaEnCatalogo]) {
    args.push(new FieldPath("volantes", clave, "estado"), "aplicado");
    args.push(new FieldPath("volantes", clave, "aplicadoEn"), ahora);
    if (pr) args.push(new FieldPath("volantes", clave, "pr"), Number(pr));
  }
  if (!args.length) return console.log("Nada que marcar");
  await ref.update(...args);
  console.log(`Marcadas como aplicadas: ${args.length / (pr ? 6 : 4)}`);
}

async function limpiar() {
  const html = readFileSync(ARCHIVO, "utf8");
  const { sims, cats } = leerCatalogo(html);
  const { FieldPath, FieldValue } = await import("firebase-admin/firestore");
  const ref = docUsuario(await db());
  const volantes = (await ref.get()).get("volantes") || {};
  const args = [];
  for (const [clave, ov] of Object.entries(volantes)) {
    if (!ov || ov.estado !== "aplicado" || Date.now() - (ov.aplicadoEn || 0) < ESPERA_LIMPIEZA_MS) continue;
    const i = clave.indexOf(":");
    const carro = sims[clave.slice(0, i)] && ubicarCarro(html, sims[clave.slice(0, i)], clave.slice(i + 1));
    if (!carro || volanteDe(carro, cats) !== ov.w) {
      console.log(`  no borro ${clave}: el catálogo no tiene "${ov.w}" (¿se revirtió?)`);
      continue;
    }
    args.push(new FieldPath("volantes", clave), FieldValue.delete());
  }
  if (!args.length) return console.log("Nada que limpiar");
  await ref.update(...args);
  console.log(`Borradas de Firestore: ${args.length / 2}`);
}

const [cmd, arg] = process.argv.slice(2);
const cmds = { aplicar, marcar: () => marcar(arg), limpiar };
if (!cmds[cmd]) { console.error("Uso: aplicar | marcar <pr> | limpiar"); process.exit(2); }
cmds[cmd]().catch((e) => { console.error(e.message || e); process.exit(1); });
