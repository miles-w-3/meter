#!/usr/bin/env python3
"""Collect Cargo package metadata and shipped license texts for release review."""
import json
import pathlib
import shutil
import subprocess
import sys

output = pathlib.Path(sys.argv[1]).resolve()
output.mkdir(parents=True, exist_ok=True)
metadata = json.loads(subprocess.check_output([
    'cargo', 'metadata', '--locked', '--format-version', '1',
    '--filter-platform', 'aarch64-apple-darwin',
]))
ids = {node['id'] for node in metadata['resolve']['nodes']}
summary = []
for package in metadata['packages']:
    if package['id'] not in ids or package['name'] == 'meter-tts':
        continue
    name = package['name'] + '-' + package['version']
    root = pathlib.Path(package['manifest_path']).parent
    target = output / name
    target.mkdir(exist_ok=True)
    candidates = list(root.glob('LICENSE*')) + list(root.glob('COPYING*')) + list(root.glob('NOTICE*'))
    if package['license_file']:
        candidates.append(root / package['license_file'])
    copied = []
    for source in candidates:
        if source.is_file() and source.name not in copied:
            shutil.copyfile(source, target / source.name)
            copied.append(source.name)
    if not copied:
        # Some published crates omit license files. These copies come from
        # the package's .cargo_vcs_info.json revision in its upstream repo.
        fallback = pathlib.Path(__file__).resolve().parent.parent / 'speech' / 'phonon-worker' / 'licenses' / name
        if fallback.is_dir():
            for source in fallback.iterdir():
                if source.is_file():
                    shutil.copyfile(source, target / source.name)
                    copied.append(source.name)
    if not copied:
        raise SystemExit(f'No license text found for {name}; review and add it before packaging')
    summary.append(f"{name}: {package['license'] or 'see license files'}; files: {', '.join(copied)}; {package['source'] or 'local'}")
(output / 'DEPENDENCIES.txt').write_text('\n'.join(sorted(summary)) + '\n')
