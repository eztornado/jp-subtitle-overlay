#!/usr/bin/env python3
"""
Compila el diccionario ja→es para la extensión JP Overlay.

Fuente: JMdict (EDRDG, licencia CC BY-SA 4.0 / EDICTRDG)
  http://www.edrdg.org/pub/Nihongo/JMdict.gz

Genera vendor/dict/ja-es.json con la forma:
  {
    "<headword>": [ [lectura, "glosa1; glosa2"], ... ],   // headword = keb o reb
    ...
  }
Se indexa cada entrada por su(s) forma(s) kanji (keb) y por su(s)
lectura(s) kana (reb). Solo se conservan las glosas en español
(xml:lang="spa").
"""

import gzip
import json
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"
SRC = sys.argv[1] if len(sys.argv) > 1 else "/tmp/JMdict.gz"
OUT = sys.argv[2] if len(sys.argv) > 2 else "vendor/dict/ja-es.json"

MAX_GLOSAS = 8      # glosas por acepción
MAX_DEFS = 4        # definiciones (entradas) por headword


def main():
    idx = defaultdict(list)
    n_entries = 0
    n_spa = 0

    with gzip.open(SRC, "rb") as f:
        for _, elem in ET.iterparse(f, events=("end",)):
            if elem.tag != "entry":
                continue
            n_entries += 1

            kebs = [k.text for k in elem.findall("./k_ele/keb") if k.text]
            rebs = [r.text for r in elem.findall("./r_ele/reb") if r.text]
            if not rebs:
                elem.clear()
                continue

            # glosas en español de todas las acepciones
            glosas = []
            for sense in elem.findall("./sense"):
                for g in sense.findall("./gloss"):
                    if g.get(XML_LANG) == "spa" and g.text:
                        t = g.text.strip()
                        if t and t not in glosas:
                            glosas.append(t)

            if glosas:
                n_spa += 1
                definition = [rebs[0], "; ".join(glosas[:MAX_GLOSAS])]
                for key in (kebs + rebs):
                    lst = idx[key]
                    # evita duplicados exactos
                    if definition not in lst:
                        lst.append(definition)
                        if len(lst) > MAX_DEFS:
                            del lst[MAX_DEFS:]
            elem.clear()

    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, separators=(",", ":"))

    import os
    size = os.path.getsize(OUT) / 1e6
    print(f"Entradas JMdict:      {n_entries:,}")
    print(f"Con glosas 'spa':     {n_spa:,}")
    print(f"Headwords indexados:  {len(idx):,}")
    print(f"Salida:               {OUT} ({size:.1f} MB)")


if __name__ == "__main__":
    main()
