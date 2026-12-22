#!/usr/bin/env python3
"""Builds site/data/sf-points.json: every Hong Kong 順豐自提點 a book can be
sent to, with its number and address.

    pip install pdfplumber
    python3 tools/fetch-sf-points.py

SF has no open data feed, and its website asks robots to stay out of the store
finder. What it does publish for download is PDFs of the lists, which is what
this reads:

  - stations (順豐站) and partner shops (順豐合作點), listed in full in the
    2026 Chinese New Year notices, February 2026;
  - lockers (順豐自助櫃), from the self-drop service list, December 2024, plus
    the newer ones named in the New Year notice.

So the locker list is the oldest part, and not complete. The site therefore
also takes a number that is not on it, marked as unlisted. When SF puts out a
newer PDF, change SOURCES and run this again.

Python rather than Node like the other tools, because the tables have to be
read by their ruled lines (cells wrap over several lines) and pdfplumber does
that. It is run by hand; nothing in CI or the site needs it.
"""
import io
import json
import re
import sys
import urllib.request
from pathlib import Path

import pdfplumber

BASE = 'https://htm.sf-express.com/hk/tc/download/'
# Later lists win where a number is on more than one.
SOURCES = [
    ('locker', 'SF-Locker-Mailing-Service-Applicable-Locker-List_TC.pdf', '2024-12'),
    ('locker', '2026CNY-SFlocker-Arrange-TC.pdf', '2026-02'),
    ('partner', '2026CNY-SFPartner-TC.pdf', '2026-02'),
    ('station', '2026CNY-All-SFStore-TC.pdf', '2026-02'),
]
OUT = Path(__file__).resolve().parent.parent / 'site' / 'data' / 'sf-points.json'
# Hong Kong numbers only: 853 is Macau.
CODE = re.compile(r'^H?852[A-Z0-9]{1,8}$')
MINIMUM = {'locker': 700, 'partner': 200, 'station': 120}


def clean(cell):
    """One line, without the ^852M^ marker SF prints after each address."""
    text = re.sub(r'\s*\^[A-Z0-9]+\^', '', cell or '')
    text = re.sub(r'\s*\n\s*', '', text).strip()
    # A handful of cells have lost their closing bracket in the PDF itself.
    for left, right in ('()', '（）'):
        if text.count(left) > text.count(right) + text.count(')' if right == '）' else '）'):
            text += right
    return text


def hours(week, weekend):
    week, weekend = clean(week), clean(weekend)
    if not week:
        return ''
    return week if week == weekend or not weekend else week + '；星期日及假期 ' + weekend


def read(kind, name):
    with urllib.request.urlopen(BASE + name, timeout=60) as res:
        data = res.read()
    if not data.startswith(b'%PDF'):
        sys.exit('✗ ' + name + ' is no longer there')
    points = []
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        for page in pdf.pages:
            for row in (r for table in page.extract_tables() for r in table):
                # Some tables start with a district column. Only the station
                # list fills it on every row; in the locker list it is one
                # merged cell that is lost at each page break, so it is not
                # kept there. The address names the area anyway.
                district = ''
                if len(row) > 1 and CODE.match(clean(row[1])):
                    district = clean(row[0])
                    row = row[1:]
                code = clean(row[0])
                if not CODE.match(code):
                    continue
                point = {'code': code, 'kind': kind, 'district': district if kind == 'station' else ''}
                if name.startswith('2026CNY-All'):
                    point.update(name=clean(row[1]), address=clean(row[2]), hours=hours(row[3], row[5]))
                elif 'Arrange' in name:
                    point.update(name=clean(row[1]), address=clean(row[2]))
                elif kind == 'locker':
                    point.update(address=clean(row[1]), hours=hours(row[2], row[3]))
                else:
                    point.update(address=clean(row[1]), name=clean(row[2]))
                # 東薈城 only accepts parcels; nothing can be collected there.
                if '只有自寄' not in point['address'] and point['address']:
                    points.append({k: v for k, v in point.items() if v})
    return points


def main():
    found = {}
    for kind, name, date in SOURCES:
        points = read(kind, name)
        for p in points:
            older = found.get(p['code'], {})
            # The New Year notice has no regular hours; keep those known.
            found[p['code']] = {**{k: older[k] for k in ('hours',) if k in older}, **p}
        print(f'{len(points):5} {kind}  {name} ({date})')
    points = sorted(found.values(), key=lambda p: (['station', 'locker', 'partner'].index(p['kind']), p['code']))
    for kind, least in MINIMUM.items():
        n = sum(p['kind'] == kind for p in points)
        if n < least:
            sys.exit(f'✗ only {n} of kind {kind}: has the PDF layout changed? Nothing written.')
    out = {'sources': [{'kind': k, 'url': BASE + n, 'date': d} for k, n, d in SOURCES], 'points': points}
    lines = ',\n'.join(json.dumps(p, ensure_ascii=False, separators=(',', ':')) for p in points)
    OUT.write_text('{"sources":' + json.dumps(out['sources']) + ',\n"points":[\n' + lines + '\n]}\n', encoding='utf-8')
    print(f'{len(points):5} points → {OUT}')


if __name__ == '__main__':
    main()
