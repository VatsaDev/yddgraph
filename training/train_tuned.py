"""Train and compare larger-corpus yddgraph retrieval candidates on development data."""

import argparse
import base64
import copy
import hashlib
import json
import math
import random
import tempfile
import time
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F

from retrieval_data import LOADERS, samples
from train_search import (DOC_LIMIT, FF_DIM, HASH_BUCKETS, HEADS, MODEL_DIM, NGRAM_BUCKETS, NGRAM_SCALE,
                          POSITIONS, QUERY_LIMIT, ROOT, STOPWORDS, TOKEN_DIM, Encoder, Tokenizer, alignment,
                          evaluation, frequent_terms, glove_vectors, initialize_glove, lexical_scores, maxsim,
                          quantize, ranking)


DEFAULT_MIX = 'wordnet=.35,squad=.28,paws=.18,qasc=.12,topics=.07'
DEV_WEIGHTS = {'topics': .35, 'squad': .20, 'qasc': .18, 'wordnet': .17, 'paws': .10}
CACHE = Path(tempfile.gettempdir()) / 'yddgraph-training-cache'


def parse_mix(value):
    try:
        mix = {name: float(weight) for name, weight in [pair.split('=', 1) for pair in value.split(',')]}
    except ValueError as exc:
        raise argparse.ArgumentTypeError('Use source=weight entries separated by commas.') from exc
    if not mix or any(name not in LOADERS or not math.isfinite(weight) or weight <= 0 for name, weight in mix.items()):
        raise argparse.ArgumentTypeError('Choose known corpus names with positive finite weights.')
    total = sum(mix.values())
    return {name: weight / total for name, weight in mix.items()}


def unpack_artifact(path, *, relative_position_radius=None, value_skip=None):
    wrapper = 'globalThis.LGFSearchModel = '
    text = path.read_text(encoding='utf-8').strip()
    if not text.startswith(wrapper) or not text.endswith(';'):
        raise ValueError('Expected a generated yddgraph search-model.js artifact.')
    artifact = json.loads(text[len(wrapper):-1])
    if artifact['schema'] != 'yddgraph-colbert-1' or artifact['modelDim'] != MODEL_DIM or artifact['ngramBuckets'] != NGRAM_BUCKETS:
        raise ValueError('The model must use the yddgraph encoder architecture.')
    tokenizer = Tokenizer(sorted(artifact['vocab'], key=artifact['vocab'].get))
    source = artifact['weights']
    saved_radius = artifact.get('attention', {}).get('relativePositionRadius', 0)
    if (type(saved_radius) is not int or not 0 <= saved_radius < POSITIONS or
        bool(saved_radius) != ('relativePositionBias' in source)):
        raise ValueError('Relative attention radius and weights do not match.')
    enabled_skip = 'valueSkip' in source
    radius = saved_radius if relative_position_radius is None else relative_position_radius
    skip = enabled_skip if value_skip is None else value_skip
    if not 0 <= radius < POSITIONS or (saved_radius and radius != saved_radius) or (enabled_skip and not skip):
        raise ValueError('Cannot remove or resize trained attention parameters during initialization.')
    model = Encoder(tokenizer.rows, radius, skip)
    with torch.no_grad():
        for name in 'embedding position ngram q k v o ff1 ff2 projection'.split():
            packed = source[name]
            tensor = torch.frombuffer(bytearray(base64.b64decode(packed['data'])), dtype=torch.int8)
            layer = getattr(model, name)
            layer.weight.copy_(tensor.reshape(packed['shape']).float() * packed['scale'])
            if isinstance(layer, nn.Linear):
                layer.bias.copy_(torch.tensor(source[name + 'Bias']))
        for name in ('norm1', 'norm2'):
            layer = getattr(model, name)
            layer.weight.copy_(torch.tensor(source[name + 'Weight']))
            layer.bias.copy_(torch.tensor(source[name + 'Bias']))
        if saved_radius:
            bias = torch.tensor(source['relativePositionBias'])
            if bias.shape != (HEADS * (2 * saved_radius + 1),) or not bias.isfinite().all():
                raise ValueError('Invalid relative attention weights.')
            model.relative_position_bias.copy_(bias.reshape(HEADS, -1))
        if enabled_skip:
            skip_weights = torch.tensor(source['valueSkip'])
            if skip_weights.shape != (HEADS,) or not skip_weights.isfinite().all():
                raise ValueError('Invalid value skip weights.')
            model.value_skip.copy_(skip_weights)
    return model, tokenizer, artifact


class Pool:
    def __init__(self, data, rng):
        self.data = data
        self.rng = rng
        self.indices = list(range(len(data)))
        self.position = 0
        self.seen = set()
        self.drawn = 0
        rng.shuffle(self.indices)

    def next(self):
        if self.position == len(self.indices):
            self.rng.shuffle(self.indices)
            self.position = 0
        index = self.indices[self.position]
        self.position += 1
        return index, self.data[index]

    def record(self, index):
        self.seen.add(index)
        self.drawn += 1

    def counts(self):
        return {'available': len(self.data), 'uniqueSeen': len(self.seen), 'draws': self.drawn,
                'effectiveEpochs': round(self.drawn / len(self.data), 4)}


def next_batch(pools, mix, batch_size, rng):
    names = list(pools)
    requested = rng.choices(names, weights=[mix[name] for name in names], k=batch_size)
    batch, known_queries = [], set()
    for source in requested:
        pool = pools[source]
        for _ in range(20):
            index, pair = pool.next()
            if pair.query not in known_queries:
                break
        pool.record(index)
        known_queries.add(pair.query)
        batch.append((source, pair))
    return batch


def hard_docs(batch, pools, count, rng):
    if not count:
        return []
    occupied = {example.doc for _, example in batch}
    negatives = []
    for source, pair in batch:
        if pair.negative and pair.negative != pair.query and pair.negative not in occupied:
            occupied.add(pair.negative)
            negatives.append(pair.negative)
            remaining = count - 1
        else:
            remaining = count
        if not remaining:
            continue
        query_terms = set(pair.query)
        positive_terms = set(pair.doc)
        pool = pools[source].data
        mined = []
        for sample in rng.sample(pool, min(16, len(pool))):
            if sample.query == pair.query or sample.doc in occupied:
                continue
            terms = set(sample.doc)
            overlap = len(terms & query_terms)
            if overlap and len(terms & positive_terms) < .65 * min(len(terms), len(positive_terms)):
                mined.append((overlap / math.sqrt(len(terms)), sample.doc))
        mined.sort(reverse=True)
        for _, document in mined[:remaining]:
            if document not in occupied:
                occupied.add(document)
                negatives.append(document)
    return negatives


def ignored_positives(batch):
    query_to_docs = {}
    for _, pair in batch:
        query_to_docs.setdefault(pair.query, set()).add(pair.doc)
    return torch.tensor([[index != other and alternative.doc in query_to_docs[pair.query]
                          for other, (_, alternative) in enumerate(batch)] for index, (_, pair) in enumerate(batch)])


def multiplier(step, steps, warmup, schedule, floor):
    warm = min(steps - 1, round(steps * warmup))
    if step < warm:
        return (step + 1) / warm
    progress = (step - warm) / max(1, steps - warm - 1)
    if schedule == 'constant':
        return 1
    fraction = 1 - progress if schedule == 'linear' else .5 + .5 * math.cos(math.pi * progress)
    return floor + (1 - floor) * fraction


def replace_checkpoint(pending, path):
    for attempt in range(50):
        try:
            pending.replace(path)
            return
        except PermissionError:
            if attempt == 49:
                raise
            # A Windows reader can briefly hold the previous snapshot open.
            time.sleep(.05)


def atomic_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(path.suffix + '.partial')
    pending.write_text(text, encoding='utf-8', newline='\n')
    replace_checkpoint(pending, path)


def evaluate_gallery(model, tokenizer, galleries, baselines=None):
    results = {}
    for name, examples in galleries.items():
        pairs = [(item.query, item.doc) for item in examples]
        results[name] = {'model': evaluation(model, tokenizer, pairs),
                         'bm25': baselines[name] if baselines else ranking(lexical_scores(pairs))}
        negatives = [item for item in examples if item.negative and item.negative != item.doc]
        if negatives:
            gold, tied = 0, 0
            with torch.no_grad():
                for start in range(0, len(negatives), 32):
                    batch = negatives[start:start+32]
                    query = model(tokenizer.pack([pair.query for pair in batch], QUERY_LIMIT))
                    good = model(tokenizer.pack([pair.doc for pair in batch], DOC_LIMIT))
                    bad = model(tokenizer.pack([pair.negative for pair in batch], DOC_LIMIT))
                    margin = maxsim(query, good).diag() - maxsim(query, bad).diag()
                    gold += margin.gt(1e-6).sum().item()
                    tied += margin.abs().le(1e-6).sum().item()
            results[name]['pairedHardNegative'] = {'examples': len(negatives),
                                                   'accuracy': round((gold + tied / 2) / len(negatives), 4)}
    return results


def development_score(metrics):
    weight = sum(DEV_WEIGHTS[name] for name in metrics)
    return sum(DEV_WEIGHTS[name] * value['model']['mrr'] for name, value in metrics.items()) / weight


def package(model, tokenizer, training, metrics):
    encoded = copy.deepcopy(model).eval()
    weights = dict(quantize(encoded))
    for name in 'q k v o ff1 ff2 projection'.split():
        weights[name + 'Bias'] = getattr(encoded, name).bias.detach().tolist()
    for name in ('norm1', 'norm2'):
        weights[name + 'Weight'] = getattr(encoded, name).weight.detach().tolist()
        weights[name + 'Bias'] = getattr(encoded, name).bias.detach().tolist()
    artifact = {'schema': 'yddgraph-colbert-1', 'modelDim': MODEL_DIM, 'heads': HEADS, 'ffDim': FF_DIM,
                'tokenDim': TOKEN_DIM, 'maxPositions': POSITIONS, 'maxQueryTokens': QUERY_LIMIT,
                'maxDocumentTokens': DOC_LIMIT, 'ngramBuckets': NGRAM_BUCKETS, 'ngramScale': NGRAM_SCALE,
                'vocab': tokenizer.vocab, 'hashStart': tokenizer.hash_start, 'hashBuckets': HASH_BUCKETS,
                'stopwords': sorted(STOPWORDS), 'training': training, 'metrics': metrics, 'weights': weights}
    if encoded.relative_position_bias is not None:
        artifact['attention'] = {'relativePositionRadius': encoded.relative_position_radius}
        weights['relativePositionBias'] = encoded.relative_position_bias.detach().flatten().tolist()
    if encoded.value_skip is not None:
        weights['valueSkip'] = encoded.value_skip.detach().tolist()
    return encoded, artifact


def read_args():
    parser = argparse.ArgumentParser(description=__doc__)
    duration = parser.add_mutually_exclusive_group()
    duration.add_argument('--steps', type=int)
    duration.add_argument('--epochs', type=float)
    parser.add_argument('--batch', type=int, default=24)
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--lr', type=float, default=.00065)
    parser.add_argument('--embedding-lr', type=float, default=.00018)
    parser.add_argument('--warmup', type=float, default=.05)
    parser.add_argument('--schedule', choices=['cosine', 'linear', 'constant'], default='cosine')
    parser.add_argument('--lr-floor', type=float, default=.20)
    parser.add_argument('--weight-decay', type=float, default=.006)
    parser.add_argument('--mix', type=parse_mix, default=DEFAULT_MIX)
    parser.add_argument('--hard-negatives', type=int, choices=[0, 1, 2], default=1)
    parser.add_argument('--alignment', type=float, default=.40)
    parser.add_argument('--temperature', type=float, default=.08)
    parser.add_argument('--query-length', type=int, default=24)
    parser.add_argument('--doc-length', type=int, default=40)
    parser.add_argument('--clip', type=float, default=1.5)
    parser.add_argument('--eval-every', type=int, default=250)
    parser.add_argument('--eval-limit', type=int, default=192)
    parser.add_argument('--select-from', type=int, default=0, help='Minimum optimizer step eligible for the exported candidate.')
    parser.add_argument('--seed', type=int, default=271828)
    parser.add_argument('--cache', type=Path, default=CACHE)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--metrics', type=Path)
    parser.add_argument('--initialization', choices=['glove', 'incumbent'], default='glove')
    parser.add_argument('--incumbent', type=Path, default=ROOT / 'search-model.js')
    parser.add_argument('--evaluate-artifact', type=Path)
    parser.add_argument('--test', action='store_true', help='Evaluate the fixed artifact on the reserved test sets.')
    args = parser.parse_args()
    if (args.test and not args.evaluate_artifact) or (not args.evaluate_artifact and not args.output):
        parser.error('Training needs --output. Reserved --test requires --evaluate-artifact and never trains.')
    if (args.batch < 4 or args.threads < 1 or args.eval_every < 1 or args.eval_limit < 2 or args.select_from < 0 or
        not 1 <= args.query_length <= QUERY_LIMIT or not 1 <= args.doc_length <= DOC_LIMIT or
        any(not math.isfinite(value) or value <= 0 for value in (args.lr, args.embedding_lr, args.temperature, args.clip)) or
        any(not math.isfinite(value) or not 0 <= value < 1 for value in (args.warmup, args.lr_floor)) or
        any(not math.isfinite(value) or value < 0 for value in (args.alignment, args.weight_decay)) or
        (args.steps is not None and args.steps < 1) or
        (args.epochs is not None and (not math.isfinite(args.epochs) or args.epochs <= 0))):
        parser.error('Training flags are outside their supported ranges.')
    return args


def main():
    args = read_args()
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    torch.manual_seed(args.seed)
    rng = random.Random(args.seed)
    corpus = {}
    for name in LOADERS:
        corpus[name] = LOADERS[name](args.cache, not args.evaluate_artifact and name in args.mix, args.test)
        print(f'{name}: {len(corpus[name].train):,} train, {len(corpus[name].dev):,} development', flush=True)
    split = 'test' if args.test else 'dev'
    galleries = {name: samples(getattr(source, split), args.eval_limit, 991429 + index)
                 for index, (name, source) in enumerate(corpus.items()) if getattr(source, split)}
    if args.evaluate_artifact:
        model, tokenizer, _ = unpack_artifact(args.evaluate_artifact)
        report = {'split': split, 'artifact': str(args.evaluate_artifact), 'metrics': evaluate_gallery(model, tokenizer, galleries)}
        if args.metrics:
            atomic_text(args.metrics, json.dumps(report, indent=2) + '\n')
        print(json.dumps(report, indent=2), flush=True)
        return

    if args.initialization == 'incumbent':
        model, tokenizer, artifact = unpack_artifact(args.incumbent)
        with args.incumbent.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        initial_meta = {'method': 'Prior yddgraph encoder checkpoint', 'sha256': digest,
                        'details': artifact['training'].get('initialization')}
        with torch.no_grad():
            ids = torch.arange(tokenizer.rows).unsqueeze(1)
            teacher = model((ids, torch.zeros_like(ids), torch.zeros_like(ids)))[0][:, 0]
    else:
        dictionary = ((pair.query, pair.doc) for name, source in corpus.items() if name != 'topics' for pair in source.train)
        topics = [[(pair.query, pair.doc) for pair in corpus['topics'].train]] if 'topics' in corpus else []
        ordered, vectors, digest = glove_vectors(args.cache, frequent_terms(dictionary, topics))
        tokenizer = Tokenizer(ordered)
        model = Encoder(tokenizer.rows)
        teacher, rows = initialize_glove(model, tokenizer, vectors)
        initial_meta = {'method': 'Stanford GloVe Wikipedia 2014 and Gigaword 5 (50d)', 'initializedVocabularyRows': rows,
                        'url': 'https://nlp.stanford.edu/projects/glove/', 'sha256': digest,
                        'license': 'https://opendatacommons.org/licenses/pddl/1-0/'}
    params = sum(weight.numel() for weight in model.parameters())
    if params >= 1_000_000:
        raise ValueError(f'The model must stay below one million parameters, got {params}.')
    pools = {name: Pool(source.train, rng) for name, source in corpus.items() if name in args.mix}
    total = sum(len(pool.data) for pool in pools.values())
    steps = args.steps or (math.ceil(args.epochs * total / args.batch) if args.epochs else 1800)
    if args.select_from > steps:
        raise ValueError('The minimum candidate step exceeds the planned run length.')
    config = {name: value for name, value in vars(args).items() if isinstance(value, (int, float, str, dict))}
    optimizer = torch.optim.AdamW([
        {'params': [model.embedding.weight], 'base_lr': args.embedding_lr},
        {'params': [param for name, param in model.named_parameters() if name != 'embedding.weight'], 'base_lr': args.lr},
    ], weight_decay=args.weight_decay)
    baselines = {name: ranking(lexical_scores([(pair.query, pair.doc) for pair in pairs])) for name, pairs in galleries.items()}
    checkpoints = []
    best = -math.inf
    best_step = None
    losses = []
    hard_count = 0
    print(f'{params:,} parameters, {total:,} available training pairs, {steps:,} optimization steps', flush=True)
    for step in range(steps):
        batch = next_batch(pools, args.mix, args.batch, rng)
        negatives = hard_docs(batch, pools, args.hard_negatives, rng)
        hard_count += len(negatives)
        q = tokenizer.pack([example.query for _, example in batch], args.query_length)
        d = tokenizer.pack([example.doc for _, example in batch] + negatives, args.doc_length)
        gold = torch.arange(args.batch)
        optimizer.zero_grad(set_to_none=True)
        queries = model(q)
        docs = model(d)
        raw = maxsim(queries, docs) / args.temperature
        positives = raw[:, :args.batch].masked_fill(ignored_positives(batch), -1e4)
        loss = .85 * F.cross_entropy(torch.cat((positives, raw[:, args.batch:]), dim=1), gold)
        loss += .15 * F.cross_entropy(positives.T, gold)
        if args.alignment:
            loss += args.alignment * (alignment(queries, q[0], teacher) + alignment(docs, d[0], teacher))
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), args.clip)
        scale = multiplier(step, steps, args.warmup, args.schedule, args.lr_floor)
        for group in optimizer.param_groups:
            group['lr'] = group['base_lr'] * scale
        optimizer.step()
        losses.append(loss.item())
        if (step + 1) % args.eval_every == 0 or step + 1 == steps:
            training = {'parameters': params, 'steps': step + 1, 'totalPlannedSteps': steps,
                        'availablePairs': total, 'uniquePairsSeen': sum(len(pool.seen) for pool in pools.values()),
                        'optimizerExamples': (step + 1) * args.batch,
                        'overallEffectiveEpochs': round((step + 1) * args.batch / total, 4),
                        'hardNegativesSeen': hard_count, 'perCorpus': {name: pool.counts() for name, pool in pools.items()},
                        'recentLoss': round(sum(losses[-50:]) / len(losses[-50:]), 5), 'hyperparameters': config,
                        'initialization': initial_meta, 'sources': {name: source.provenance for name, source in corpus.items()}}
            report = {}
            encoded, payload = package(model, tokenizer, training, report)
            report['development'] = evaluate_gallery(encoded, tokenizer, galleries, baselines)
            score = development_score(report['development'])
            report['selectionScore'] = round(score, 6)
            checkpoints.append({'step': step + 1, 'loss': training['recentLoss'], 'score': report['selectionScore'],
                                'train': training, **report})
            if step + 1 >= args.select_from and score > best:
                best, best_step = score, step + 1
                atomic_text(args.output, 'globalThis.LGFSearchModel = ' + json.dumps(payload, separators=(',', ':')) + ';\n')
            summary = ' '.join(f'{name}={value["model"]["mrr"]:.4f}' for name, value in report['development'].items())
            print(f'step {step + 1}/{steps} loss={training["recentLoss"]:.4f} dev={score:.4f} {summary}', flush=True)
            if args.metrics:
                atomic_text(args.metrics, json.dumps({'bestStep': best_step, 'bestScore': round(best, 6) if best_step else None,
                                                       'checkpoints': checkpoints}, indent=2) + '\n')
    print(f'Selected development checkpoint {best_step} at {best:.4f}. Wrote {args.output}', flush=True)


if __name__ == '__main__':
    main()
