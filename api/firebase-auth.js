// Sirve el login de Google de Firebase (/__/auth/* y /__/firebase/*) desde
// el propio dominio de la app, reenviando a <proyecto>.firebaseapp.com.
// Safari (iPhone incluido) bloquea el almacenamiento de dominios ajenos y,
// sin esto, el login con redirección vuelve a la app sin sesión. Ver
// https://firebase.google.com/docs/auth/web/redirect-best-practices
// Las rutas llegan aquí por los rewrites de vercel.json (?p=auth/handler…).
const RUTA = /^(auth|firebase)\/[A-Za-z0-9._\-\/]*$/;

export default async function handler(req, res) {
  const dominio = process.env.FIREBASE_AUTH_DOMAIN;
  const { p, ...resto } = req.query || {};
  if (!dominio || typeof p !== "string" || !RUTA.test(p) || p.includes("..")) {
    res.status(404).end();
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.status(405).end();
    return;
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(resto)) {
    for (const x of [].concat(v)) qs.append(k, x);
  }
  const url = `https://${dominio}/__/${p}${qs.toString() ? "?" + qs : ""}`;
  try {
    const r = await fetch(url, { method: req.method, redirect: "manual" });
    res.status(r.status);
    for (const h of ["content-type", "cache-control", "location", "etag", "last-modified"]) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(502).end();
  }
}
