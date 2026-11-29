"""Download a class-balanced Fashion-MNIST sample with official test examples."""

import argparse
from collections import defaultdict
import gzip
from hashlib import file_digest, sha256
import json
from pathlib import Path
import random
import shutil
import struct
import tempfile
from urllib.request import urlopen

from PIL import Image


REVISION = 'b2617bb6d3ffa2e429640350f613e3291e10b141'
PROJECT = 'https://github.com/zalandoresearch/fashion-mnist'
DATA = f'https://raw.githubusercontent.com/zalandoresearch/fashion-mnist/{REVISION}/data/fashion'
LICENSE = {'name': 'MIT', 'url': f'{PROJECT}/blob/{REVISION}/LICENSE'}
CHECKSUMS = {
    'train-images-idx3-ubyte.gz': '8d4fb7e6c68d591d4c3dfef9ec88bf0d',
    'train-labels-idx1-ubyte.gz': '25c81989df183df01b3e8a0aad5dffbe',
    't10k-images-idx3-ubyte.gz': 'bef4ecab320f06d8554ea6380940ec79',
    't10k-labels-idx1-ubyte.gz': 'bb300cfdad3c16e7a12a480ee83cd310',
}
LABELS = ('t-shirt', 'trousers', 'pullover sweater', 'dress', 'coat', 'sandal',
          'shirt', 'sneaker', 'bag', 'ankle boot')


def download(cache, name):
    target = cache / name
    if not target.exists():
        temporary = target.with_suffix('.partial')
        with urlopen(f'{DATA}/{name}', timeout=60) as source, temporary.open('wb') as destination:
            shutil.copyfileobj(source, destination)
        with temporary.open('rb') as stream:
            if file_digest(stream, 'md5').hexdigest() != CHECKSUMS[name]:
                raise ValueError(f'Fashion-MNIST source checksum mismatch for {name}.')
        temporary.replace(target)
    with target.open('rb') as stream:
        if file_digest(stream, 'md5').hexdigest() != CHECKSUMS[name]:
            raise ValueError(f'Fashion-MNIST cache checksum mismatch for {name}.')
    return target


def load(cache, partition):
    image_path = download(cache, f'{partition}-images-idx3-ubyte.gz')
    label_path = download(cache, f'{partition}-labels-idx1-ubyte.gz')
    with gzip.open(image_path, 'rb') as stream:
        image_header = struct.unpack('>4i', stream.read(16))
        images = stream.read()
    with gzip.open(label_path, 'rb') as stream:
        label_header = struct.unpack('>2i', stream.read(8))
        labels = stream.read()
    if image_header != (2051, len(labels), 28, 28) or label_header != (2049, len(labels)) or len(images) != len(labels) * 784:
        raise ValueError(f'Invalid Fashion-MNIST {partition} IDX data.')
    return images, labels


def sample(root, per_class):
    cache = root / 'fashion-mnist'
    cache.mkdir(parents=True, exist_ok=True)
    samples, fingerprints = [], set()
    rng = random.Random(271828)
    for official, splits in (('train', ('train', 'dev')), ('t10k', ('test',))):
        images, labels = load(cache, official)
        class_members = defaultdict(list)
        for index, label in enumerate(labels):
            class_members[label].append(index)
        for label, indices in sorted(class_members.items()):
            rng.shuffle(indices)
            pool = iter(indices)
            for split in splits:
                written = 0
                for index in pool:
                    pixels = images[index * 784:(index + 1) * 784]
                    fingerprint = sha256(pixels).hexdigest()
                    if fingerprint in fingerprints:
                        continue
                    fingerprints.add(fingerprint)
                    key = f'{official}-{index}'
                    path = cache / f'{key}.png'
                    Image.frombytes('L', (28, 28), pixels).save(path)
                    word = LABELS[label]
                    samples.append({'id': f'fashion-{key}', 'source': 'fashion-mnist', 'sourceId': key,
                                    'group': key, 'split': split, 'path': path.relative_to(root).as_posix(),
                                    'labels': [word], 'captions': [f'a grayscale picture of a {word}'],
                                    'license': LICENSE, 'author': 'Zalando Research', 'sourceUrl': PROJECT,
                                    'sha256': sha256(path.read_bytes()).hexdigest()})
                    written += 1
                    if written == per_class[split]:
                        break
                if written < per_class[split]:
                    raise ValueError(f'Insufficient examples for class {label} in {split}.')
    return samples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, default=Path(tempfile.gettempdir()) / 'yddgraph-vision-cache')
    parser.add_argument('--train-per-class', type=int, default=40)
    parser.add_argument('--dev-per-class', type=int, default=10)
    parser.add_argument('--test-per-class', type=int, default=10)
    args = parser.parse_args()
    per_class = {split: getattr(args, f'{split}_per_class') for split in ('train', 'dev', 'test')}
    if min(per_class.values()) < 1:
        parser.error('Each split needs a positive number of examples per category.')
    items = sample(args.cache, per_class)
    source = {'name': 'Fashion-MNIST', 'revision': REVISION, 'license': LICENSE, 'sourceUrl': PROJECT,
              'downloads': {f'{DATA}/{key}': {'md5': value} for key, value in CHECKSUMS.items()}}
    fragment = args.cache / 'fashion-mnist.json'
    fragment.write_text(json.dumps({'version': 1, 'items': items, 'sources': {'fashion-mnist': source}},
                                   indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f'{fragment} ({len(items)} samples from all ten classes)', flush=True)


if __name__ == '__main__':
    main()
