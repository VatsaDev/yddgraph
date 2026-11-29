"""Collect labeled, attributed public pictures into a local vision manifest."""

import argparse
import csv
import hashlib
import io
import json
import re
import tempfile
import urllib.request
import zipfile
from collections import Counter, defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from PIL import Image, ImageOps, UnidentifiedImageError


CACHE = Path(tempfile.gettempdir()) / 'yddgraph-vision-cache'
CC_BY_2 = 'https://creativecommons.org/licenses/by/2.0/'
CC0 = 'https://creativecommons.org/publicdomain/zero/1.0/'
OPEN_IMAGES = 'https://storage.googleapis.com/openimages/web/download.html'
USER_AGENT = 'yddgraph-public-data/1.0'
SOURCE_FILES = {
    'openimages-validation-labels.csv': (
        'https://storage.googleapis.com/openimages/v5/validation-annotations-human-imagelabels.csv',
        'c2bc8b312ee7ed01ac4c58a62c2432c7f6b83b320874cbb0644e2f51aed3faad',
    ),
    'openimages-validation-metadata.csv': (
        'https://storage.googleapis.com/openimages/2018_04/validation/validation-images-with-rotation.csv',
        'ed93a0e121fe345effdfc7359b848dbc64a1ff6778c8c73563157cb500b33a17',
    ),
    'openimages-classes.csv': (
        'https://storage.googleapis.com/openimages/v6/oidv6-class-descriptions.csv',
        'f7b528006a95db15fee1af30b198422ab067cee060f496e7a9f8930e5624d209',
    ),
    'tiny-creatures.zip': (
        'https://opengameart.org/sites/default/files/tiny-creatures.zip',
        'b397566a1a0f9189dbeb1119a797e35d5985b587596b02f6631d1eacec40252d',
    ),
    'denzi-sprites.zip': (
        'https://opengameart.org/sites/default/files/DENZI_CC0_individual_organized_tiles_sprites.zip',
        '026ffb51f5376d489dc9ba4629b0ef93285ab396f4b9b7256490ad76ea563c5f',
    ),
}

PREFERRED = set('''airplane|animal|apple|arch|armchair|backpack|bicycle|bird|boat|book|building|bus|cake|camera|campfire|
car|castle|cat|chair|clothing|computer|cow|cup|deer|desert|dog|door|dolphin|duck|eagle|elephant|farm|fish|flower|food|
forest|fox|frog|fruit|fur|garden|goat|grass|guitar|hat|horse|house|insect|keyboard|kitchen|lake|lamp|landscape|leaf|
lighthouse|lizard|motorcycle|mountain|mushroom|ocean|owl|pants|people|person|piano|pig|plant|rabbit|rain|river|road|rock|
rope|sheep|shoe|skateboard|snow|sofa|spider|squirrel|stone|sun|sunset|table|tent|tiger|train|tree|truck|turtle|umbrella|
vegetable|wall|water|waterfall|whale|window|wood|zebra'''.replace('\n', '').split('|'))

# The source tilesheet runs left to right in rows of ten, and the ZIP numbers tiles from one.
TINY_NAMES = '''zombie,skeleton,vampire,floating skull,wraith,floating eye,disembodied hand,medusa,man-eating plant,leprechaun
goblin,orc,fairy,mushroom person,ogre,wendigo,green knight,blue knight,red knight,wight
minotaur,centaur,centaur woman,wolf,werewolf,dryad,siren,mermaid,spider person,succubus
white dragon,blue dragon,black dragon,red dragon,green dragon,angel,cherub,deity,devil,imp
asp,adder,troll,yeti,sasquatch,fire elemental,water elemental,earth elemental,air elemental,ice elemental
horse,unicorn,pegasus,hippocampus,nightmare horse,fire sprite,water sprite,earth sprite,air sprite,ice sprite
largemouth bass,rainbow trout,salmon,catfish,carp,dark wizard,fallen dark wizard,harpy,stitched monster,gargoyle
small bass,small trout,small salmon,small catfish,small carp,purple worm,naga,lizard person,dragonkin,kobold
large gelatinous cube,gelatinous cube,small gelatinous cube,queen slime,slime,small slime,king muck,muck,small muck,will o the wisp
gnoll,hyena,wererat,catfolk,cat,mummy,lich,death knight,banshee,ghoul
witch,satyr,hellhound,cockatrice,griffin,hippogriff,manticore,chimera,sphinx,genie
hydra,squid kraken,kraken tentacle,treant,bush spirit,bare treant,bare bush spirit,owlbear,brownie,pixie
small floating eye,octopus kraken,severed tentacle,demon,hobgoblin,bugbear,clay golem,stone golem,iron golem,camel'''


@dataclass(slots=True)
class Example:
    source: str
    source_id: str
    group: str
    labels: list
    captions: list
    license_name: str
    license_url: str
    author: str
    source_url: str
    image: bytes
    download_url: str = ''
    metadata: dict | None = None


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def get(url, *, headers=None, timeout=30):
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read()


def atomic_bytes(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix='.part', delete=False) as stream:
        partial = Path(stream.name)
        stream.write(content)
    try:
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)


def local_source(cache, filename):
    url, expected = SOURCE_FILES[filename]
    path = cache / filename
    content = path.read_bytes() if path.exists() else get(url, timeout=120)
    if sha256(content) != expected:
        raise ValueError(f'Unexpected source digest for {filename}')
    if not path.exists():
        atomic_bytes(path, content)
    return path


def read_csv(path):
    with path.open(encoding='utf-8-sig', newline='') as source:
        yield from csv.DictReader(source)


def order_key(value, seed):
    return hashlib.sha256(f'{seed}:{value}'.encode()).digest()


def split_for(group, seed):
    value = int.from_bytes(order_key(group, seed)[:4], 'little') % 100
    return 'train' if value < 76 else 'dev' if value < 88 else 'test'


def openimages_metadata(cache, seed):
    classes = {row['LabelName']: row['DisplayName'].strip().lower()
               for row in read_csv(local_source(cache, 'openimages-classes.csv'))}
    labels = defaultdict(set)
    for row in read_csv(local_source(cache, 'openimages-validation-labels.csv')):
        label = classes.get(row['LabelName'])
        if label and row['Confidence'] == '1' and row['Source'] != 'machine':
            labels[row['ImageID']].add(label)
    candidates = {}
    for row in read_csv(local_source(cache, 'openimages-validation-metadata.csv')):
        image_id = row['ImageID']
        license = row['License'].replace('http://', 'https://').rstrip('/') + '/'
        verified = PREFERRED & labels[image_id]
        if license == CC_BY_2 and row['Author'] and verified:
            candidates[image_id] = (row, sorted(verified), sorted(labels[image_id] - verified))
    classes = defaultdict(list)
    for image_id, (_, preferred, _) in candidates.items():
        for label in preferred:
            classes[label].append(image_id)
    queues = {label: deque(sorted(ids, key=lambda image_id: order_key(image_id, seed)))
              for label, ids in sorted(classes.items())}
    seen = set()
    while queues:
        for label, queue in list(queues.items()):
            while queue and queue[0] in seen:
                queue.popleft()
            if not queue:
                del queues[label]
                continue
            image_id = queue.popleft()
            seen.add(image_id)
            yield candidates[image_id]


def openimages_example(cache, candidate):
    row, preferred, additional = candidate
    image_id = row['ImageID']
    url = f'https://s3.amazonaws.com/open-images-dataset/validation/{image_id}.jpg'
    path = cache / 'raw' / 'openimages' / f'{image_id}.jpg'
    if path.exists():
        image = path.read_bytes()
    else:
        image = get(url, timeout=25)
        atomic_bytes(path, image)
    labels = (preferred + additional)[:16]
    title = row['Title'].strip()
    caption = 'Photograph with verified labels: ' + ', '.join(labels)
    return Example('openimages', image_id, 'openimages:' + (row['AuthorProfileURL'] or row['Author']).strip('/').lower(),
                   labels, [caption] + ([title] if title and len(title) < 120 else []),
                   'CC BY 2.0', CC_BY_2, row['Author'], row['OriginalLandingURL'] or row['OriginalURL'], image, url)


def openimages(cache, count, workers, seed, consume):
    stream = openimages_metadata(cache, seed)
    accepted = failures = 0

    def fetch(item):
        try:
            return openimages_example(cache, item)
        except (OSError, ValueError) as error:
            return error

    with ThreadPoolExecutor(max_workers=workers) as pool:
        while accepted < count:
            batch = [item for _, item in zip(range(min(workers * 2, count - accepted + 8)), stream)]
            if not batch:
                break
            for item in pool.map(fetch, batch):
                if isinstance(item, Exception):
                    failures += 1
                elif consume(item):
                    accepted += 1
                    if accepted % 100 == 0:
                        print(f'Open Images {accepted}/{count}', flush=True)
                    if accepted == count:
                        break
    return {'accepted': accepted, 'downloadFailures': failures, 'annotationLicense': 'CC BY 4.0',
            'metadataSource': OPEN_IMAGES, 'inputFiles': [file_record(key) for key in SOURCE_FILES if key.startswith('openimages-')]}


def file_record(name):
    url, digest = SOURCE_FILES[name]
    return {'url': url, 'sha256': digest}


def fantasy(cache, limit, seed, consume):
    names = [item for line in TINY_NAMES.splitlines() for item in line.split(',')]
    tiny_url = 'https://opengameart.org/content/tiny-creatures'
    with zipfile.ZipFile(local_source(cache, 'tiny-creatures.zip')) as archive:
        for key in sorted(archive.namelist()):
            match = re.search(r'/Tiles/tile_(\d+)\.png$', key)
            if not match or not 0 < int(match[1]) <= len(names):
                continue
            label = names[int(match[1]) - 1]
            consume(Example('fantasy', f'tiny-{match[1]}', 'fantasy:tiny-creatures',
                            [label, 'pixel art', 'RPG creature'], [f'Pixel art sprite of a {label}'],
                            'CC0 1.0', CC0, 'Clint Bellanger', tiny_url, archive.read(key), SOURCE_FILES['tiny-creatures.zip'][0]))
    denzi_url = 'https://opengameart.org/content/denzis-public-domain-art'
    with zipfile.ZipFile(local_source(cache, 'denzi-sprites.zip')) as archive:
        members = [name for name in archive.namelist()
                   if PurePosixPath(name).suffix.lower() == '.png' and len(PurePosixPath(name).parts) >= 3]
        members.sort(key=lambda member: order_key(member, seed))
        accepted = 0
        by_family = Counter()
        for key in members:
            parts = PurePosixPath(key)
            family = '/'.join(parts.parts[1:-1])
            if by_family[family] >= 18:
                continue
            label = re.sub(r'([_-])([a-z]|\d+)$', '', parts.stem.lower()).replace('_', ' ').replace('-', ' ')
            category = re.sub(r'[_-]', ' ', parts.parts[-2]).lower()
            if len(label) < 3 or label.isdigit():
                continue
            example = Example('fantasy', f'denzi-{sha256(key.encode())[:14]}', 'fantasy:denzi:' + family,
                              list(dict.fromkeys([label, category, 'pixel art', 'fantasy RPG asset'])),
                              [f'Fantasy role-playing game sprite: {label}'], 'CC0 1.0', CC0,
                              'Denzi', denzi_url, archive.read(key), SOURCE_FILES['denzi-sprites.zip'][0])
            if consume(example):
                by_family[family] += 1
                accepted += 1
                if accepted >= limit:
                    break
    return {'sources': [tiny_url, denzi_url], 'inputFiles': [file_record(key) for key in ('tiny-creatures.zip', 'denzi-sprites.zip')]}


class Collector:
    def __init__(self, cache, previous, selected, seed, size):
        self.cache, self.seed, self.size = cache, seed, size
        self.items = [item for item in previous if item['source'] not in selected]
        self.digests = {item['pixelSha256'] for item in self.items}
        self.nearby = defaultdict(set)

    def add(self, example):
        try:
            with Image.open(io.BytesIO(example.image)) as raw:
                image = ImageOps.exif_transpose(raw).convert('RGBA')
        except (OSError, ValueError, UnidentifiedImageError):
            return False
        if min(image.size) < 4 or not image.getchannel('A').getbbox():
            return False
        size_key = f'{image.width}x{image.height}:'.encode()
        pixels = sha256(size_key + image.tobytes())
        if pixels in self.digests:
            return False
        gray = Image.new('RGBA', image.size, (128, 128, 128, 255))
        gray.alpha_composite(image)
        sample = gray.convert('L').resize((9, 8), Image.Resampling.LANCZOS)
        values = list(sample.get_flattened_data()) if hasattr(sample, 'get_flattened_data') else list(sample.getdata())
        difference = sum((values[y * 9 + x] > values[y * 9 + x + 1]) << (y * 8 + x) for y in range(8) for x in range(8))
        same_origin = self.nearby[example.group]
        if any((old ^ difference).bit_count() <= 1 for old in same_origin):
            return False
        image.thumbnail((self.size, self.size), Image.Resampling.LANCZOS)
        extension = 'png' if example.source == 'fantasy' else 'jpg'
        data = io.BytesIO()
        if extension == 'png':
            image.save(data, format='PNG', optimize=True)
        else:
            gray.thumbnail((self.size, self.size), Image.Resampling.LANCZOS)
            gray.convert('RGB').save(data, format='JPEG', quality=88, optimize=True)
        payload = data.getvalue()
        relative = Path('images') / example.source / f'{example.source_id}.{extension}'
        atomic_bytes(self.cache / relative, payload)
        self.digests.add(pixels)
        same_origin.add(difference)
        self.items.append({
            'id': f'{example.source}:{example.source_id}', 'source': example.source, 'sourceId': example.source_id,
            'group': example.group, 'split': split_for(example.group, self.seed), 'path': relative.as_posix(),
            'labels': example.labels, 'captions': example.captions, 'author': example.author, 'sourceUrl': example.source_url,
            'downloadUrl': example.download_url, 'license': {'name': example.license_name, 'url': example.license_url},
            'sha256': sha256(payload), 'originalSha256': sha256(example.image), 'pixelSha256': pixels,
            'width': image.width, 'height': image.height,
            **({'metadata': example.metadata} if example.metadata else {}),
        })
        return True


def collect(args):
    target = args.cache / args.manifest
    previous = json.loads(target.read_text(encoding='utf-8')) if target.exists() else {'items': [], 'sources': {}}
    selected = args.source or ['openimages', 'fantasy', 'minecraft']
    items = Collector(args.cache, previous['items'], selected, args.seed, args.size)
    provenance = previous['sources']
    if 'fantasy' in selected:
        provenance['fantasy'] = fantasy(args.cache, args.denzi, args.seed, items.add)
    if 'openimages' in selected:
        provenance['openimages'] = openimages(args.cache, args.openimages, args.workers, args.seed, items.add)
    if 'minecraft' in selected:
        from vision_gameplay import collect_basalt, collect_xbox
        provenance['minecraft'] = collect_basalt(args.cache, args.minecraft, min(args.workers, 5), args.seed, items.add)
        provenance['minecraft']['rightsHolderScreenshots'] = collect_xbox(args.cache, items.add)
    counts = defaultdict(Counter)
    for row in items.items:
        counts[row['source']][row['split']] += 1
    manifest = {'version': 1, 'seed': args.seed, 'sources': provenance,
                'counts': {name: dict(values) for name, values in counts.items()}, 'items': items.items}
    atomic_bytes(target, (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))
    print(f'{len(items.items)} examples in {target}', flush=True)
    print(json.dumps(manifest['counts'], sort_keys=True), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, default=CACHE)
    parser.add_argument('--manifest', default='manifest.json', help='Write this filename inside the image cache.')
    parser.add_argument('--source', action='append', choices=['openimages', 'fantasy', 'minecraft'])
    parser.add_argument('--openimages', type=int, default=1800)
    parser.add_argument('--denzi', type=int, default=600)
    parser.add_argument('--minecraft', type=int, default=144)
    parser.add_argument('--workers', type=int, default=12)
    parser.add_argument('--size', type=int, default=224)
    parser.add_argument('--seed', type=int, default=271828)
    args = parser.parse_args()
    if min(args.openimages, args.denzi, args.minecraft, args.workers, args.size) < 1:
        parser.error('Counts, worker limit, and image dimensions must be positive.')
    if Path(args.manifest).name != args.manifest or not args.manifest.endswith('.json'):
        parser.error('The manifest path must be a JSON filename inside the image cache.')
    collect(args)


if __name__ == '__main__':
    main()
