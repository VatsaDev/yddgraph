"""Fit and evaluate small cross-modal adapters without modifying either TinyCLIP encoder."""

import argparse
import copy
import json
import math
from pathlib import Path
import random
from collections import defaultdict

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from vision_features import (VisionEncoder, collect_private, collect_public, read_features, read_json,
                             write_features)


SCHEMA = 'yddgraph-vision-adapter-1'


class Residual(nn.Module):
    def __init__(self, width, rank):
        super().__init__()
        self.down = nn.Linear(width, rank, bias=False)
        self.up = nn.Linear(rank, width, bias=False)
        nn.init.zeros_(self.up.weight)

    def forward(self, vectors, strength=1):
        return F.normalize(vectors + strength * self.up(self.down(vectors).tanh()), dim=-1)


class Adapter(nn.Module):
    def __init__(self, width, rank, dual):
        super().__init__()
        self.width, self.rank = width, rank
        self.image = Residual(width, rank)
        self.text = Residual(width, rank) if dual else None

    def forward(self, images, texts, strength=1):
        return self.image(images, strength), self.text(texts, strength) if self.text is not None else texts

    def package(self, strength, training, fingerprint):
        output = {'schema': SCHEMA, 'dimensions': self.width, 'rank': self.rank,
                  'fingerprint': fingerprint, 'training': training}
        for name, branch in (('image', self.image), ('text', self.text)):
            if branch is not None:
                output[name] = {'down': branch.down.weight.detach().flatten().tolist(),
                                'up': (strength * branch.up.weight.detach()).flatten().tolist()}
        return output


def unpack(source, width):
    rank = source['rank']
    if source['schema'] != SCHEMA or source['dimensions'] != width or not 1 <= rank <= width:
        raise ValueError('The adapter width or format differs from the features.')
    model = Adapter(width, rank, 'text' in source)
    with torch.no_grad():
        for name, branch in (('image', model.image), ('text', model.text)):
            if branch is not None:
                matrix = source[name]
                branch.down.weight.copy_(torch.tensor(matrix['down']).reshape(rank, width))
                branch.up.weight.copy_(torch.tensor(matrix['up']).reshape(width, rank))
    return model


def save_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(path.suffix + '.partial')
    pending.write_text(json.dumps(data, separators=(',', ':'), ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    pending.replace(path)


def features_command(args):
    encoder = VisionEncoder(args.processor, args.text_model, args.image_model, args.threads)
    if args.private:
        items, queries, metadata = collect_private(args.private)
        root = args.private.parent.resolve()
    else:
        root = args.manifest[0].parent.resolve()
        if not all(path.parent.resolve() == root for path in args.manifest):
            raise ValueError('Keep public manifest fragments in the same image cache directory.')
        items, queries, metadata = collect_public(args.manifest, set(args.splits))
    if len(items) < 2 or not queries:
        raise ValueError('The selected dataset split needs at least two labeled images and a query.')
    print(f'Encoding {len(items):,} images and {len(queries):,} unique prompts', flush=True)
    previous = {}
    if args.reuse:
        vectors, _, prior = read_features(args.reuse)
        if metadata['kind'] != 'public' or prior['kind'] != 'public' or prior['encoder'] != encoder.fingerprint:
            raise ValueError('Feature reuse requires public datasets and the same frozen encoders.')
        previous = {(row['id'], row['sha256']): vector for row, vector in zip(prior['images'], vectors) if row.get('sha256')}
    keys = [(item['id'], item.get('sha256')) for item in items]
    missing = [item for item, key in zip(items, keys) if key not in previous]
    if missing:
        vectors = encoder.encode_images(missing, root, args.batch, args.decode_workers)
        previous.update({(item['id'], item.get('sha256')): vector for item, vector in zip(missing, vectors)})
    if args.reuse:
        print(f'Reused {len(items) - len(missing):,} image vectors', flush=True)
    vectors = np.stack([previous[key] for key in keys])
    text = encoder.encode_texts(queries)
    if vectors.shape[1] != text.shape[1]:
        raise ValueError('Text and vision embeddings must have the same dimensions.')
    write_features(args.output, vectors, text, {**metadata, 'encoder': encoder.fingerprint})
    print(f'Wrote {args.output} with {vectors.shape[1]} dimensions', flush=True)


def partial_gallery(rows, split, maximum, seed):
    domains = defaultdict(list)
    for index, row in enumerate(rows):
        if row['split'] == split:
            domains[row['source']].append(index)
    galleries = {}
    for domain, indexes in sorted(domains.items()):
        relevant = defaultdict(list)
        for index, image_index in enumerate(indexes):
            for text_index in rows[image_index]['texts']:
                relevant[text_index].append(index)
        prompts = sorted(relevant)
        if len(prompts) > maximum:
            prompts = sorted(random.Random(seed).sample(prompts, maximum))
        galleries[domain] = (indexes, prompts, [relevant[index] for index in prompts])
    if not galleries:
        raise ValueError(f'Features have no {split} gallery.')
    return galleries


def metrics_for(scores, relevant):
    scores = np.asarray(scores)
    sums = defaultdict(float)
    ranks = []
    for row, positives in zip(scores, relevant):
        labels = np.asarray(positives, dtype=np.int64)
        if not len(labels):
            continue
        order = np.argsort(-row, kind='stable')
        hit_positions = np.flatnonzero(np.isin(order, labels))
        first = int(hit_positions[0] + 1)
        ranks.append(first)
        sums['mrr'] += 1 / first
        for k in (1, 5, 10):
            sums[f'hit{k}'] += int(first <= k)
        gain = (1 / np.log2(hit_positions[hit_positions < 10] + 2)).sum()
        ideal = (1 / np.log2(np.arange(min(len(labels), 10)) + 2)).sum()
        sums['ndcg10'] += gain / ideal
    return {'queries': len(ranks), 'images': scores.shape[1],
            **{key: round(value / max(1, len(ranks)), 6) for key, value in sums.items()}}, ranks


@torch.no_grad()
def rank_galleries(images, texts, galleries, adapter=None, strength=1, want_ranks=False, scoring=None):
    image_base, text_base = images, texts
    if adapter is not None:
        images, texts = adapter(images, texts, strength)
    results = {}
    ranks = {}
    for domain, (index, prompts, relevant) in galleries.items():
        scores = texts[prompts] @ images[index].T
        if scoring is not None:
            raw = text_base[prompts] @ image_base[index].T
            limit = scoring['maxDelta']
            scores = raw + (scoring['weight'] * (scores - raw)).clamp(-limit, limit)
        values, first_ranks = metrics_for(scores.numpy(), relevant)
        results[domain] = values
        ranks[domain] = first_ranks
    if want_ranks:
        return results, ranks
    return results


def dev_score(results):
    return sum(row['mrr'] for row in results.values()) / len(results)


def init_command(args):
    images, texts, metadata = read_features(args.features)
    if metadata.get('kind') != 'public':
        raise ValueError('Training accepts public labeled features only.')
    rows = metadata['images']
    train_indices = [i for i, row in enumerate(rows) if row['split'] == 'train']
    galleries = partial_gallery(rows, 'dev', args.max_queries, args.seed)
    if len(train_indices) < args.batch:
        raise ValueError('The train split must have at least one full adapter batch.')
    images, texts = torch.from_numpy(images), torch.from_numpy(texts)
    sets = [set(row['texts']) for row in rows]
    rng = random.Random(args.seed)
    torch.manual_seed(args.seed)
    model = Adapter(images.shape[1], args.rank, args.branch == 'dual')
    optim = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.006)
    baseline = rank_galleries(images, texts, galleries)
    best = {'epoch': 0, 'strength': 0, 'score': dev_score(baseline), 'development': baseline}
    selected = copy.deepcopy(model)
    history = []
    steps = 0
    train_sources = defaultdict(int)
    for index in train_indices:
        train_sources[rows[index]['source']] += 1
    print(f'{args.branch} adapter with {sum(p.numel() for p in model.parameters()):,} weights, '
          f'{len(train_indices):,} public training images. Base mean dev MRR {best["score"]:.4f}.', flush=True)
    for epoch in range(1, args.epochs + 1):
        rng.shuffle(train_indices)
        losses = []
        for start in range(0, len(train_indices), args.batch):
            indices = train_indices[start:start + args.batch]
            if len(indices) < 2:
                continue
            q = [rng.choice(rows[index]['texts']) for index in indices]
            gold = torch.tensor([[prompt in sets[i] for i in indices] for prompt in q])
            images_raw, texts_raw = images[indices], texts[q]
            x, y = model(images_raw, texts_raw)
            score = (y @ x.T) / args.temperature
            positives = score.masked_fill(~gold, float('-inf'))
            one_way = score.logsumexp(dim=1) - positives.logsumexp(dim=1)
            other = score.logsumexp(dim=0) - positives.logsumexp(dim=0)
            anchor = (1 - (x * images_raw).sum(-1)).mean() + (1 - (y * texts_raw).sum(-1)).mean()
            loss = .8 * one_way.mean() + .2 * other.mean() + args.anchor * anchor
            if not math.isfinite(loss.item()):
                raise FloatingPointError('Invalid adapter objective.')
            optim.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 2)
            optim.step()
            steps += 1
            losses.append(loss.item())
        variants = []
        for strength in (.35, .65, 1.0):
            development = rank_galleries(images, texts, galleries, model, strength)
            value = dev_score(development)
            variants.append({'strength': strength, 'score': round(value, 6), 'development': development})
            if value > best['score']:
                best = {'epoch': epoch, 'strength': strength, 'score': value, 'development': development}
                selected = copy.deepcopy(model)
        mean = sum(losses) / len(losses)
        history.append({'step': steps, 'epoch': epoch, 'loss': round(mean, 5), 'development': variants})
        details = {'parameters': sum(p.numel() for p in model.parameters()), 'images': len(train_indices),
                   'sources': dict(sorted(train_sources.items())), 'variant': args.branch, 'epochs': args.epochs,
                   'initialization': 'Frozen TinyCLIP embeddings and identity residual', 'rank': args.rank,
                   'learningRate': args.lr, 'anchor': args.anchor, 'temperature': args.temperature,
                   'seed': args.seed, 'batch': args.batch, 'manifest': metadata['manifest'], 'selected': best}
        save_json(args.output, selected.package(best['strength'], details, metadata['encoder']))
        save_json(args.metrics, {'baseline': baseline, 'best': best, 'training': details, 'checkpoints': history})
        print(f'epoch {epoch}/{args.epochs} loss={mean:.4f} dev={max(x["score"] for x in variants):.4f} '
              f'best={best["score"]:.4f} (strength={best["strength"]:.2f})', flush=True)


def evaluation_command(args):
    images, texts, meta = read_features(args.features)
    images, texts = torch.from_numpy(images), torch.from_numpy(texts)
    private = meta['kind'] == 'private-evaluation'
    if private:
        if args.split != 'test':
            raise ValueError('Private evaluation fixtures are reserved for the locked adapter.')
        galleries = {'gamegraph': (list(range(len(images))), list(range(len(texts))), meta['relevant'])}
    else:
        galleries = partial_gallery(meta['images'], args.split, args.max_queries, args.seed)
    baseline, first = rank_galleries(images, texts, galleries, want_ranks=True)
    results = {'split': args.split, 'features': meta['manifest'], 'base': baseline}
    if args.adapters:
        variants = {}
        for path in args.adapters:
            artifact = read_json(path)
            if artifact.get('fingerprint') != meta['encoder']:
                raise ValueError('Do not cross-evaluate frozen encoder outputs on different weights.')
            model = unpack(artifact, images.shape[1])
            scores, ranks = rank_galleries(images, texts, galleries, model, want_ranks=True,
                                           scoring=artifact.get('scoring'))
            comparisons = {domain: {'improved': sum(new < old for new, old in zip(ranks[domain], first[domain])),
                                       'worse': sum(new > old for new, old in zip(ranks[domain], first[domain]))}
                           for domain in galleries}
            variants[path.name] = {'scores': scores, 'pairedRanks': comparisons}
        results['adapters'] = variants
    if args.output:
        save_json(args.output, results)
    print(json.dumps(results, indent=2), flush=True)


def calibrate_command(args):
    images, texts, meta = read_features(args.features)
    if meta['kind'] != 'public':
        raise ValueError('Reranking calibration accepts public development examples only.')
    images, texts = torch.from_numpy(images), torch.from_numpy(texts)
    galleries = partial_gallery(meta['images'], 'dev', args.max_queries, args.seed)
    baseline = rank_galleries(images, texts, galleries)
    weights = {'fantasy': .28, 'minecraft': .32, 'openimages': .28, 'fashion-mnist': .12}

    def score(rows):
        total = sum(weights.get(name, .25) for name in rows)
        return sum(weights.get(name, .25) * row['mrr'] for name, row in rows.items()) / total

    minimum_photo_score = baseline.get('openimages', {}).get('mrr', 0) - .01
    options = []
    for path in args.adapters:
        artifact = read_json(path)
        if artifact.get('fingerprint') != meta['encoder']:
            raise ValueError('Do not calibrate an adapter built for different encoder weights.')
        adapter = unpack(artifact, images.shape[1])
        for weight in (.10, .20, .30, .45):
            for limit in (.01, .02, .035):
                scoring = {'weight': weight, 'maxDelta': limit}
                development = rank_galleries(images, texts, galleries, adapter, scoring=scoring)
                if 'openimages' in development and development['openimages']['mrr'] < minimum_photo_score:
                    continue
                options.append((score(development), path, scoring, development))
    if not options:
        raise ValueError('No bounded reranker preserved photo ranking on public development data.')
    value, path, scoring, development = max(options, key=lambda row: (row[0], -row[2]['maxDelta'], -row[2]['weight']))
    report = {'source': path.name, 'baseScore': score(baseline), 'score': value, 'scoring': scoring,
              'base': baseline, 'development': development, 'sourceWeights': weights}
    if value <= report['baseScore']:
        raise ValueError('No bounded reranker improved on the base public development score.')
    save_json(args.output, {**read_json(path), 'scoring': scoring, 'rerankingCalibration': report})
    print(json.dumps(report, indent=2), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    extract = commands.add_parser('extract')
    group = extract.add_mutually_exclusive_group(required=True)
    group.add_argument('--manifest', type=Path, nargs='+')
    group.add_argument('--private', type=Path)
    extract.add_argument('--processor', type=Path, required=True)
    extract.add_argument('--text-model', type=Path, required=True)
    extract.add_argument('--image-model', type=Path, required=True)
    extract.add_argument('--splits', nargs='+', choices=['train', 'dev', 'test'], default=['train', 'dev', 'test'])
    extract.add_argument('--decode-workers', type=int, default=4)
    extract.add_argument('--batch', type=int, default=12)
    extract.add_argument('--threads', type=int, default=4)
    extract.add_argument('--reuse', type=Path, help='Reuse compatible public embeddings matched by ID and content hash.')
    extract.add_argument('--output', type=Path, required=True)
    train = commands.add_parser('train')
    train.add_argument('--features', type=Path, required=True)
    train.add_argument('--output', type=Path, required=True)
    train.add_argument('--metrics', type=Path, required=True)
    train.add_argument('--branch', choices=['image', 'dual'], default='dual')
    train.add_argument('--rank', type=int, default=32)
    train.add_argument('--epochs', type=int, default=12)
    train.add_argument('--lr', type=float, default=.002)
    train.add_argument('--anchor', type=float, default=.45)
    train.add_argument('--temperature', type=float, default=.075)
    train.add_argument('--batch', type=int, default=96)
    train.add_argument('--threads', type=int, default=3)
    train.add_argument('--seed', type=int, default=271828)
    train.add_argument('--max-queries', type=int, default=180)
    evaluate = commands.add_parser('evaluate')
    evaluate.add_argument('--features', type=Path, required=True)
    evaluate.add_argument('--adapters', type=Path, nargs='+')
    evaluate.add_argument('--split', choices=['dev', 'test'], default='test')
    evaluate.add_argument('--output', type=Path)
    evaluate.add_argument('--threads', type=int, default=3)
    evaluate.add_argument('--seed', type=int, default=271828)
    evaluate.add_argument('--max-queries', type=int, default=180)
    calibrate = commands.add_parser('calibrate')
    calibrate.add_argument('--features', type=Path, required=True)
    calibrate.add_argument('--adapters', type=Path, nargs='+', required=True)
    calibrate.add_argument('--output', type=Path, required=True)
    calibrate.add_argument('--threads', type=int, default=3)
    calibrate.add_argument('--seed', type=int, default=271828)
    calibrate.add_argument('--max-queries', type=int, default=180)
    args = parser.parse_args()
    if args.threads < 1 or (args.command in ('train', 'extract') and args.batch < 1):
        parser.error('Batch size and threads must be positive.')
    if args.command == 'train' and (args.epochs < 1 or args.rank < 1 or args.batch < 2
        or min(args.lr, args.temperature) <= 0 or args.anchor < 0):
        parser.error('Invalid adapter training configuration.')
    if args.command == 'extract':
        features_command(args)
    else:
        torch.set_num_threads(args.threads)
        if args.command == 'train':
            init_command(args)
        elif args.command == 'calibrate':
            calibrate_command(args)
        else:
            evaluation_command(args)


if __name__ == '__main__':
    main()
