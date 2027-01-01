"""Build from the existing Aoi virtual environment and two offline model snapshots."""
from pathlib import Path
import hashlib, shutil, zipfile

HERE = Path(__file__).resolve().parent
work = HERE.parent / 'scratch' / 'portable'
dest = work / 'VieNeu'
site = HERE.parents[1] / 'AoiConceptStudio' / '.voice-env' / 'Lib' / 'site-packages'
hub = Path.home() / '.cache' / 'huggingface' / 'hub'
runtime = dest / 'runtime'
lib = runtime / 'lib'
archive = work / 'python.zip'
if hashlib.sha256(archive.read_bytes()).hexdigest() != '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3':
    raise ValueError('Expected python-3.12.10-embed-amd64.zip')
if dest.exists():
    raise FileExistsError('Use an empty staging directory')
with zipfile.ZipFile(archive) as z:
    z.extractall(runtime)
(runtime / 'python312._pth').write_text('python312.zip\n.\nlib\n', encoding='ascii')
lib.mkdir()
packages = """_brotli.cp312-win_amd64.pyd annotated_doc annotated_types anyio brotli.py certifi
click colorama fastapi filelock h11 httpcore httpx huggingface_hub idna numpy numpy.libs
onnxruntime opentelemetry pydantic pydantic_core pygments python_multipart rich sea_g2p
starlette tokenizers tqdm typing_extensions.py typing_inspection uvicorn vieneu vieneu_utils
yaml _yaml packaging flatbuffers fsspec markdown_it mdurl shellingham typer""".split()
skip = shutil.ignore_patterns('__pycache__', '*.pyc', 'tests', 'test', '*.log', 'direct_url.json', 'RECORD')
for name in packages:
    path = site / name
    if path.is_dir():
        shutil.copytree(path, lib / name, ignore=skip)
    else:
        shutil.copyfile(path, lib / name)
for name in set(packages + ['pyyaml', 'opentelemetry_api', 'brotli', 'typing_extensions']):
    for info in site.glob(name + '-*.dist-info'):
        shutil.copytree(info, lib / info.name, ignore=skip)
shutil.copyfile(next((site/'numpy.libs').glob('msvcp140-*.dll')), runtime/'msvcp140.dll')
for repo in ['models--pnnbao-ump--VieNeu-TTS-v3-Turbo', 'models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX']:
    revision = (hub / repo / 'refs/main').read_text().strip()
    out = dest / 'models/hub' / repo
    (out / 'refs').mkdir(parents=True)
    (out / 'refs/main').write_text(revision, encoding='ascii')
    for file in (hub / repo / 'snapshots' / revision).rglob('*'):
        if file.is_file() and file.suffix in {'.onnx', '.json', '.data', '.npz'}:
            target = out / file.relative_to(hub / repo)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
for name in ['START-VieNeu.cmd', 'server.py', 'HUONG-DAN.txt']:
    shutil.copyfile(HERE / name, dest / name)
shutil.copyfile(site/'vieneu-3.9.0.dist-info/licenses/LICENSE', dest/'models/LICENSE')
shutil.copyfile(site/'vieneu-3.9.0.dist-info/licenses/NOTICE', dest/'models/NOTICE')
print(dest)
