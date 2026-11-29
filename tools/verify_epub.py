#!/usr/bin/env python3
"""Inspect an EPUB produced by this app: cover rules, structure, XML validity.

    python3 tools/verify_epub.py "~/Documents/微信读书导出/<书名>/<书名>.epub"
"""
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET


def main() -> int:
    path = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "")
    if not path or not os.path.isfile(path):
        print("usage: python3 tools/verify_epub.py <file.epub>", file=sys.stderr)
        return 2

    z = zipfile.ZipFile(path)
    names = z.namelist()
    opf = z.read("OEBPS/content.opf").decode("utf-8")

    print("EPUB      :", os.path.abspath(path))
    print("BYTES     :", os.path.getsize(path))
    print("ENTRIES   :", len(names))
    print("FIRST     :", names[0], "| stored:", z.getinfo("mimetype").compress_type == 0)
    print("TITLE     :", re.search(r"<dc:title>(.*?)</dc:title>", opf).group(1))
    creator = re.search(r"<dc:creator[^>]*>(.*?)</dc:creator>", opf)
    print("CREATOR   :", creator.group(1) if creator else "-")

    manifest_cover = bool(
        re.search(r'<item href="images/cover\.(jpg|png)" id="cover-image" media-type="image/\w+" properties="cover-image"/>', opf)
    )
    meta_cover = bool(re.search(r'<meta name="cover" content="cover-image"/>', opf))
    spine = re.search(r"<spine[^>]*>(.*?)</spine>", opf, re.S).group(1)
    first_ref = re.search(r'<itemref idref="([^"]+)"', spine).group(1)
    guide = bool(re.search(r'<guide>.*?reference type="cover".*?cover\.xhtml', opf, re.S))
    print("COVER manifest:", manifest_cover)
    print("COVER meta    :", meta_cover)
    print("SPINE first   :", first_ref)
    print("GUIDE cover   :", guide)

    chaps = sorted(n for n in names if re.match(r"OEBPS/text/chap_\d{4}\.xhtml$", n))
    print("CHAPTERS  :", len(chaps))

    xml_files = [n for n in names if n.endswith((".xhtml", ".opf", ".ncx", ".xml"))]
    bad = 0
    for n in xml_files:
        try:
            ET.fromstring(z.read(n))
        except Exception as err:  # noqa: BLE001
            bad += 1
            print("XML FAIL  :", n, err)
    print("XML       :", len(xml_files), "files,", bad, "failures")

    cover_files = [n for n in names if re.match(r"OEBPS/images/cover\.(jpg|png)$", n)]
    if cover_files:
        data = z.read(cover_files[0])
        print("COVER FILE:", cover_files[0], len(data), "bytes, jpeg:", data[:2] == b"\xff\xd8")
        page = z.read("OEBPS/cover.xhtml").decode()
        print("COVER PAGE:", re.search(r'<img src="([^"]+)"', page).group(1))

    body = sum(len(re.sub(r"<[^>]+>", "", z.read(n).decode())) for n in chaps)
    print("BODY CHARS:", body)
    print("TITLES    :", " | ".join(re.search(r"<h1>(.*?)</h1>", z.read(n).decode()).group(1) for n in chaps))
    return 0


if __name__ == "__main__":
    sys.exit(main())
