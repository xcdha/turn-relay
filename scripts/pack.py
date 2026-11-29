#!/usr/bin/env python3
"""按 plugin.json 收集引用文件并打包为 {id}_{version}.zip。"""
import json
import os
import re
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'src')
OUT = os.path.join(ROOT, 'release')

FILE_RE = re.compile(r'^[A-Za-z0-9_./-]+\.(js|json|html|png|webp|md|css)$')


def collect(value, acc):
    if isinstance(value, dict):
        for item in value.values():
            collect(item, acc)
    elif isinstance(value, list):
        for item in value:
            collect(item, acc)
    elif isinstance(value, str) and FILE_RE.match(value):
        acc.add(value)


def main():
    with open(os.path.join(SRC, 'plugin.json'), encoding='utf-8') as handle:
        manifest = json.load(handle)

    refs = {'plugin.json'}
    collect(manifest, refs)
    entry = manifest.get('runtime', {}).get('entry')
    if entry:
        refs.add(entry)

    missing = sorted(p for p in refs if not os.path.isfile(os.path.join(SRC, p)))
    if missing:
        print('清单引用的文件不存在: ' + ', '.join(missing), file=sys.stderr)
        return 1

    os.makedirs(OUT, exist_ok=True)
    target = os.path.join(OUT, f"{manifest['id']}_{manifest['version']}.zip")
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        for relative in sorted(refs):
            archive.write(os.path.join(SRC, relative), relative)

    total = sum(os.path.getsize(os.path.join(SRC, p)) for p in refs)
    print(f'{target}\nfiles={len(refs)} raw={total} zip={os.path.getsize(target)}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())