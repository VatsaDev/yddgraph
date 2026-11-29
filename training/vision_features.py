"""Encode labeled vision data locally with the same TinyCLIP ONNX towers as the browser."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps
from tokenizers import Tokenizer


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def digest(path):
    with path.open('rb') as file:
        from hashlib import file_digest
        return file_digest(file, 'sha256').hexdigest()


def normalized(vectors):
    vectors = np.asarray(vectors, dtype=np.float32)
    lengths = np.linalg.norm(vectors, axis=-1, keepdims=True)
    if not np.isfinite(vectors).all() or np.any(lengths <= 1e-8):
        raise ValueError('Encoder returned empty or invalid embeddings.')
    return vectors / lengths


def image_pixels(data, size):
    with Image.open(BytesIO(data)) as opened:
        image = ImageOps.exif_transpose(opened).convert('RGBA')
        if image.getextrema()[3] != (255, 255):
            background = Image.new('RGBA', image.size, 'white')
            background.alpha_composite(image)
            image = background
        image = image.convert('RGB')
        width, height = image.size
        scale = size / min(width, height)
        target_width, target_height = max(size, int(width * scale)), max(size, int(height * scale))
        left, top = (target_width - size) // 2, (target_height - size) // 2
        crop = (left * width / target_width, top * height / target_height,
                (left + size) * width / target_width, (top + size) * height / target_height)
        image = image.resize((size, size), Image.Resampling.BICUBIC, box=crop)
        return np.asarray(image, dtype=np.float32) / 255


class VisionEncoder:
    def __init__(self, directory, text_model, image_model, threads):
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        self.text = ort.InferenceSession(str(text_model), options, providers=['CPUExecutionProvider'])
        self.image = ort.InferenceSession(str(image_model), options, providers=['CPUExecutionProvider'])
        text_names = {item.name for item in self.text.get_inputs()}
        img_names = {item.name for item in self.image.get_inputs()}
        if 'input_ids' not in text_names or not text_names <= {'input_ids', 'attention_mask'} or img_names != {'pixel_values'}:
            raise ValueError('Use independent TinyCLIP ONNX text and image embedding models.')
        self.text_inputs = text_names
        self.text_shape = next(item for item in self.text.get_inputs() if item.name == 'input_ids').shape
        self.image_shape = self.image.get_inputs()[0].shape
        self.text_output = self.output_name(self.text, 'text_embeds')
        self.image_output = self.output_name(self.image, 'image_embeds')
        tokenizer = directory / 'tokenizer.json'
        self.tokenizer = Tokenizer.from_file(str(tokenizer))
        max_length = self.text_shape[-1] if isinstance(self.text_shape[-1], int) else 77
        self.tokenizer.enable_truncation(max_length=max_length)
        pad_token = self.tokenizer.token_to_id('<|endoftext|>')
        config_path = directory / 'tokenizer_config.json'
        if config_path.exists():
            configured_pad = read_json(config_path).get('pad_token')
            if isinstance(configured_pad, dict):
                configured_pad = configured_pad.get('content')
            if configured_pad:
                pad_token = self.tokenizer.token_to_id(configured_pad)
        if pad_token is None:
            raise ValueError('TinyCLIP tokenizer has no padding token.')
        fixed_length = max_length if isinstance(self.text_shape[-1], int) else None
        self.tokenizer.enable_padding(pad_id=pad_token, length=fixed_length)
        preprocessing = directory / 'preprocessor_config.json'
        config = read_json(preprocessing)
        self.size = config['crop_size']['height']
        self.mean = np.asarray(config['image_mean'], dtype=np.float32)
        self.std = np.asarray(config['image_std'], dtype=np.float32)
        self.fingerprint = {'vision': digest(image_model), 'text': digest(text_model),
                            'tokenizer': digest(tokenizer), 'preprocessor': digest(preprocessing),
                            'preprocessing': 'rgb-white-bicubic-centercrop-single-query-v2'}

    @staticmethod
    def output_name(session, expected):
        names = [item.name for item in session.get_outputs()]
        if expected in names:
            return expected
        if len(names) == 1:
            return names[0]
        raise ValueError(f'Missing the {expected} output in the supplied ONNX tower.')

    @staticmethod
    def batch_size(shape, size):
        return min(size, shape[0]) if isinstance(shape[0], int) else size

    def encode_texts(self, values, batch=1):
        results = []
        # Dynamic q8 text quantization uses the token tensor's range, so match the browser's single query.
        size = self.batch_size(self.text_shape, batch)
        for start in range(0, len(values), size):
            tokens = self.tokenizer.encode_batch(values[start:start + size])
            inputs = {'input_ids': np.asarray([token.ids for token in tokens], dtype=np.int64)}
            if 'attention_mask' in self.text_inputs:
                inputs['attention_mask'] = np.asarray([token.attention_mask for token in tokens], dtype=np.int64)
            results.append(self.text.run([self.text_output], inputs)[0])
        return normalized(np.concatenate(results, axis=0))

    def encode_images(self, items, root, batch, workers):
        size = self.batch_size(self.image_shape, batch)

        def decode(item):
            source = (root / item['path']).resolve()
            if not source.is_relative_to(root):
                raise ValueError(f'Dataset image path escapes its manifest directory: {item["id"]}')
            data = source.read_bytes()
            if item.get('sha256') and sha256(data).hexdigest() != item['sha256'].lower():
                raise ValueError(f'Image content checksum changed: {item["id"]}')
            return image_pixels(data, self.size)

        results = []
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for start in range(0, len(items), size):
                image = np.asarray(list(pool.map(decode, items[start:start + size])))
                image = ((image - self.mean) / self.std).transpose(0, 3, 1, 2)
                output = self.image.run([self.image_output], {'pixel_values': np.ascontiguousarray(image)})[0]
                results.append(normalized(output))
                if len(results) % 25 == 0 or start + size >= len(items):
                    print(f'Encoded {min(start + size, len(items)):,} / {len(items):,} images', flush=True)
        return np.concatenate(results, axis=0)


def write_features(path, images, texts, metadata):
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(path.suffix + '.partial')
    with pending.open('wb') as file:
        np.savez(file, images=images, texts=texts, metadata=json.dumps(metadata, ensure_ascii=False))
    pending.replace(path)


def read_features(path):
    with np.load(path, allow_pickle=False) as store:
        return store['images'], store['texts'], json.loads(store['metadata'].item())


def captions(item):
    values = list(item.get('captions', ())) + list(item.get('labels', ()))
    values = [' '.join(str(value).replace('_', ' ').split())[:320] for value in values]
    return tuple(dict.fromkeys(value for value in values if value))


def collect_public(manifests, chosen):
    items_by_id = {}
    provenance = []
    for manifest in manifests:
        provenance.append({'file': manifest.name, 'sha256': digest(manifest)})
        for item in read_json(manifest)['items']:
            if item['split'] not in chosen or not captions(item):
                continue
            earlier = items_by_id.setdefault(item['id'], item)
            if earlier != item:
                raise ValueError(f'Conflicting public manifest rows for {item["id"]}.')
    items = list(items_by_id.values())
    texts = []
    by_text = {}
    metadata = []
    for item in items:
        relevant = []
        for caption in captions(item):
            key = caption.casefold()
            if key not in by_text:
                by_text[key] = len(texts)
                texts.append(caption)
            relevant.append(by_text[key])
        metadata.append({'id': item['id'], 'source': item['source'], 'split': item['split'],
                         'sha256': item.get('sha256'), 'texts': relevant})
    fingerprint = sha256(json.dumps(provenance, separators=(',', ':')).encode()).hexdigest()
    return items, texts, {'kind': 'public', 'images': metadata, 'manifest': fingerprint, 'manifests': provenance}


def collect_private(queries):
    fixture = read_json(queries)
    manifest = queries.parent / fixture['items']
    if fixture['schema'] != 'yddgraph-gamegraph-vision-1':
        raise ValueError('Unknown private visual evaluation fixture format.')
    items = read_json(manifest)['items']
    query_rows = fixture['queries']
    texts = [row['query'] for row in query_rows]
    lookup = {item['id']: i for i, item in enumerate(items)}
    relevant = [[lookup[key] for key in row['relevant']] for row in query_rows]
    return items, texts, {'kind': 'private-evaluation', 'queryIds': [row['id'] for row in query_rows],
                          'images': [{'id': item['id']} for item in items], 'relevant': relevant,
                          'manifest': digest(manifest), 'queries': digest(queries)}
