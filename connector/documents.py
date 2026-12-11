"""Bounded, offline extraction. Never executes macros, formulas, scripts or links."""
import csv
import io
import json
import resource
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

MAX_TEXT = 120000
MAX_XML = 8 * 1024 * 1024
OFFICE = {'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx'}


def xml(data):
    if b'<!DOCTYPE' in data.upper() or b'<!ENTITY' in data.upper():
        raise ValueError('unsafe_xml')
    return ET.fromstring(data)


def extract(filename, mime):
    parts, size, truncated = [], 0, False

    def add(value):
        nonlocal size, truncated
        value = str(value)
        available = MAX_TEXT - size
        if len(value) > available:
            truncated = True
        if available > 0:
            parts.append(value[:available])
            size += len(value[:available]) + 1

    if mime in ('text/plain', 'text/csv', 'application/csv'):
        raw = Path(filename).read_bytes()
        if b'\x00' in raw:
            raise ValueError('not_utf8_text')
        add(raw.decode('utf-8-sig'))
    elif mime == 'application/pdf':
        from pypdf import PdfReader
        reader = PdfReader(filename, strict=True)
        if reader.is_encrypted:
            raise ValueError('encrypted_pdf')
        for index, page in enumerate(reader.pages):
            if index >= 100 or size >= MAX_TEXT:
                truncated = True
                break
            add(f'[Page {index + 1}]\n' + (page.extract_text() or ''))
    elif mime in OFFICE:
        with zipfile.ZipFile(filename) as archive:
            entries = archive.infolist()
            if len(entries) > 2000 or sum(e.file_size for e in entries) > 32 * 1024 * 1024:
                raise ValueError('office_limit')
            names = set(archive.namelist())
            if any('vbaproject' in n.lower() for n in names):
                raise ValueError('macros_not_supported')

            def read(name):
                info = archive.getinfo(name)
                if info.file_size > MAX_XML:
                    raise ValueError('xml_limit')
                return xml(archive.read(name))

            if OFFICE[mime] == 'docx':
                root = read('word/document.xml')
                ns = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
                for paragraph in root.iter(ns + 'p'):
                    add(''.join(t.text or '' for t in paragraph.iter(ns + 't')))
                    if size >= MAX_TEXT:
                        truncated = True
                        break
                add('[Main document text only; headers, notes, drawings and images are not extracted.]')
            else:
                ns = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
                ss = read('xl/sharedStrings.xml') if 'xl/sharedStrings.xml' in names else None
                strings = [''.join(t.text or '' for t in s.iter(ns + 't')) for s in ss] if ss is not None else []
                book = read('xl/workbook.xml')
                relns = '{http://schemas.openxmlformats.org/package/2006/relationships}'
                rels = {r.get('Id'): r.get('Target') for r in read('xl/_rels/workbook.xml.rels').iter(relns + 'Relationship')
                        if r.get('TargetMode') != 'External'}
                for sheet in book.iter(ns + 'sheet'):
                    target = rels.get(sheet.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'), '')
                    name = target.lstrip('/') if target.startswith('/') else 'xl/' + target
                    if '..' in name.split('/') or name not in names:
                        raise ValueError('invalid_sheet')
                    add('[Sheet ' + sheet.get('name', '') + ']')
                    for row in read(name).iter(ns + 'row'):
                        cells = []
                        for cell in row.findall(ns + 'c'):
                            value = cell.findtext(ns + 'v', '')
                            if cell.get('t') == 's':
                                value = strings[int(value)]
                            elif cell.get('t') == 'inlineStr':
                                value = ''.join(t.text or '' for t in cell.iter(ns + 't'))
                            formula = cell.findtext(ns + 'f')
                            if formula is not None:
                                value = f'FORMULA={formula}; CACHED={value or "unavailable"}'
                            cells.append((cell.get('r', '?') + '=' + value))
                        add('\t'.join(cells))
                        if size >= MAX_TEXT:
                            truncated = True
                            break
                    if truncated:
                        break
                add('[Raw cell values; date/number formatting is not applied. Formulas are not recalculated.]')
    else:
        raise ValueError('unsupported_extraction')
    text = '\n'.join(parts)[:MAX_TEXT]
    return {'text': text, 'truncated': truncated, 'extractor': 'sos-documents-v1',
            'warning': 'Automatic text extraction; no OCR. Empty text does not prove the file is empty.'}


def main():
    resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 ** 2, 256 * 1024 ** 2))
    resource.setrlimit(resource.RLIMIT_CPU, (20, 20))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    try:
        result = extract(sys.argv[1], sys.argv[2])
    except Exception:
        result = {'error': 'extraction_unavailable', 'text': '',
                  'warning': 'Unsupported, encrypted, malformed or resource-limited file. Original may still be downloadable.'}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == '__main__':
    main()
