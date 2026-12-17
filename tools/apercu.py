#!/usr/bin/env python3
"""Image d'aperçu du lien (og:image) : la carte de l'app, avec les signalements de démonstration.

Quand on partage https://vigie-lausanne.ch (Telegram, WhatsApp…), l'aperçu montre cette image : la carte du centre de
Lausanne, ses lignes et des contrôles et perturbations (données fictives de ?demo), sans boutons ni barres.

    VIGIE_OFFLINE=1 python3 tools/build_app.py      # version locale : démo seule, sans les vrais signalements
    python3 tools/apercu.py                          # → web/apercu.jpg (1200 × 630, moins de 300 Ko)

Il faut le fond de carte (tiles.openfreemap.org) : lancé par le workflow « Aperçu du lien ». --essai : sans vérifier le
fond (mise en page seulement, pour un environnement sans accès à OpenFreeMap).
"""
from __future__ import annotations

import argparse
import functools
import http.server
import io
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LARGEUR, HAUTEUR = 1200, 630          # format conseillé par Facebook, X, LinkedIn ; Telegram et WhatsApp l'affichent en grand
POIDS_MAX = 300_000                   # WhatsApp n'affiche plus l'image au-delà d'environ 300 Ko
# centre de Lausanne, d'Ouchy à la Sallaz, de Renens (terminus du tram 5, pas collé au coin) à Pully : là où sont la
# plupart des signalements de démo ; zoom 14, celui où l'app montre les noms des arrêts
CENTRE, ZOOM = [46.5214, 6.6236], 14

# Garde la carte Leaflet de l'app (créée dans sa fonction) pour la cadrer
CAPTURE = """
(() => {
  let L0;
  Object.defineProperty(window, "L", { configurable: true, get: () => L0, set(v) {
    L0 = v;
    if (v && typeof v.map === "function" && !v.map.__vigie) {
      const make = v.map;
      v.map = function (...a) { const m = make.apply(this, a); window.__carte = m; return m; };
      v.map.__vigie = true;
    }
  } });
})();
"""
# Rien que la carte : ni barres, ni boutons, ni fiche ; l'attribution du fond de carte reste (obligatoire)
CSS = """
.ui, .sheet, .leaflet-control-zoom { display: none !important; }
.leaflet-control-attribution { font-size: 11px !important; }
"""


class Silencieux(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def photo(dist: Path, sombre: bool, essai: bool) -> bytes:
    from playwright.sync_api import sync_playwright

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Silencieux, directory=str(dist)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    tuiles = []
    try:
        with sync_playwright() as pw:
            nav = pw.chromium.launch()
            ctx = nav.new_context(viewport={"width": LARGEUR, "height": HAUTEUR}, device_scale_factor=2, locale="fr-CH",
                                  timezone_id="Europe/Zurich", color_scheme="dark" if sombre else "light",
                                  reduced_motion="reduce", service_workers="block")
            page = ctx.new_page()
            page.on("response", lambda r: tuiles.append(r.status) if "openfreemap.org" in r.url else None)
            erreurs = []
            page.on("pageerror", lambda e: erreurs.append(str(e)))
            page.add_init_script(CAPTURE)
            page.goto(f"http://127.0.0.1:{srv.server_address[1]}/?demo&fond=simple", wait_until="load")
            page.wait_for_function("() => window.__carte && document.querySelector('.leaflet-marker-pane, .leaflet-overlay-pane')",
                                   timeout=20000)
            page.add_style_tag(content=CSS)
            page.evaluate("([c, z]) => { window.__carte.invalidateSize(); window.__carte.setView(c, z, { animate: false }); }",
                          [CENTRE, ZOOM])
            try:
                page.wait_for_load_state("networkidle", timeout=30000)
            except Exception:
                if not essai:
                    raise
            page.wait_for_timeout(2500)        # dernières tuiles dessinées, étiquettes des arrêts placées
            if erreurs:
                raise SystemExit("erreur dans la page : " + erreurs[0])
            if not essai and sum(1 for s in tuiles if s == 200) < 5:
                raise SystemExit(f"fond de carte non chargé ({len(tuiles)} réponses d'OpenFreeMap) : image pas faite")
            png = page.screenshot(type="png")
            nav.close()
    finally:
        srv.shutdown()
    return png


def jpeg(png: bytes) -> bytes:
    from PIL import Image

    img = Image.open(io.BytesIO(png)).convert("RGB").resize((LARGEUR, HAUTEUR), Image.LANCZOS)
    for q in (88, 84, 80, 76, 72):
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=q, optimize=True, progressive=True)
        if buf.tell() <= POIDS_MAX:
            return buf.getvalue()
    raise SystemExit(f"image trop lourde ({buf.tell() // 1024} Ko même en qualité 72)")


def main() -> None:
    ap = argparse.ArgumentParser(description="Image d'aperçu du lien : la carte de l'app")
    ap.add_argument("sortie", nargs="?", default=str(ROOT / "web/apercu.jpg"))
    ap.add_argument("--dist", default=str(ROOT / "dist"), help="site construit (VIGIE_OFFLINE=1 python3 tools/build_app.py)")
    ap.add_argument("--sombre", action="store_true", help="thème sombre")
    ap.add_argument("--essai", action="store_true", help="sans vérifier le fond de carte (mise en page seulement)")
    a = ap.parse_args()
    dist = Path(a.dist)
    if not (dist / "index.html").exists():
        sys.exit(f"{dist}/index.html introuvable : lance d'abord « VIGIE_OFFLINE=1 python3 tools/build_app.py ».")
    data = jpeg(photo(dist, a.sombre, a.essai))
    out = Path(a.sortie)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    print(f"{out} : {LARGEUR} × {HAUTEUR}, {len(data) // 1024} Ko")


if __name__ == "__main__":
    main()
