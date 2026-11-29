"""Run shuffled, full-corpus passes for yddgraph semantic-search experiments."""

import argparse
import hashlib
import json
import math
import random
import time
from collections import Counter, deque
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace

import torch
from torch.nn import functional as F

from game_data import GAME_LOADERS
from retrieval_data import LOADERS, samples
from train_search import (DOC_LIMIT, HASH_BUCKETS, QUERY_LIMIT, Encoder, Tokenizer,
                          alignment, hash_word, lexical_scores, ranking)
from train_tuned import (CACHE, DEV_WEIGHTS, atomic_text, evaluate_gallery,
                         hard_docs, multiplier, package, replace_checkpoint, unpack_artifact)


ATTENTION = {'baseline': (0, False), 'relative': (16, False), 'relative-skip': (16, True)}


class CachedTokenizer(Tokenizer):
    """Memoize n-gram hashes while keeping the browser's vocabulary and padding."""
    hash_token = staticmethod(lru_cache(maxsize=160_000)(hash_word))


def retrieval_scores(queries, documents):
    q, query_mask = queries
    d, doc_mask = documents
    query_count, query_length, width = q.shape
    doc_count, doc_length, _ = d.shape
    scores = (q.reshape(-1, width) @ d.reshape(-1, width).T)
    scores = scores.view(query_count, query_length, doc_count, doc_length)
    best = scores.masked_fill_(~doc_mask[None, None, :, :], -1e4).max(-1).values
    return (best * query_mask.unsqueeze(-1)).sum(1) / query_mask.sum(1, keepdim=True).clamp_min(1)


def load_sources(args):
    wants_train = not args.evaluate_artifact
    sources = {}
    for name, load in {**LOADERS, **GAME_LOADERS}.items():
        data = load(args.cache, wants_train, args.test)
        if wants_train and not data.train:
            raise ValueError(f'Missing requested training data for {name}.')
        sources[name] = data
        print(f'{name}: {len(data.train):,} train, {len(data.dev):,} development', flush=True)
    return sources


@torch.no_grad()
def with_domain_words(model, tokenizer, corpus, quota):
    if not quota:
        return model, CachedTokenizer(list(tokenizer.vocab))
    frequency = Counter()
    for name in GAME_LOADERS:
        for pair in corpus[name].train:
            frequency.update(word for word in set((*pair.query, *pair.doc)) if word not in tokenizer.vocab)
    # Count distinct labeled pairs and keep the tie-break independent of hash iteration order.
    additions = sorted(frequency, key=lambda word: (-frequency[word], word))[:quota]
    if not additions:
        return model, CachedTokenizer(list(tokenizer.vocab))
    extended = CachedTokenizer([*tokenizer.vocab, *additions])
    new_model = Encoder(extended.rows, model.relative_position_radius, model.value_skip is not None)
    previous = model.embedding.weight
    added_rows = [tokenizer.hash_start + hash_word(word) % HASH_BUCKETS for word in additions]
    state = model.state_dict()
    state['embedding.weight'] = torch.cat((previous[:tokenizer.hash_start], previous[added_rows],
                                           previous[tokenizer.hash_start:]))
    new_model.load_state_dict(state)
    return new_model, extended


def score(metrics):
    general = sum(weight * metrics[name]['model']['mrr'] for name, weight in DEV_WEIGHTS.items())
    games = [metrics[name]['model']['mrr'] for name in GAME_LOADERS if name in metrics]
    return .7 * general + .3 * sum(games) / len(games) if games else general


def schedule_epoch(sources, names, args, epoch):
    schedule = []
    for source_index, name in enumerate(names):
        repeat = args.domain_repeat if name in GAME_LOADERS else 1
        for _ in range(repeat):
            schedule.extend((source_index, index) for index in range(len(sources[name].train)))
    random.Random(args.seed + 15485863 * epoch).shuffle(schedule)
    return schedule


def save_state(path, state):
    pending = path.with_suffix('.partial')
    torch.save(state, pending)
    replace_checkpoint(pending, path)


def save_artifact(path, artifact):
    atomic_text(path, 'globalThis.LGFSearchModel = ' + json.dumps(artifact, separators=(',', ':')) + ';\n')


def settings():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--epochs', type=int, default=3, help='Complete passes through every training source.')
    parser.add_argument('--lr', type=float, default=.00014)
    parser.add_argument('--embedding-lr', type=float, default=.00004)
    parser.add_argument('--warmup', type=float, default=.06)
    parser.add_argument('--lr-floor', type=float, default=.10)
    parser.add_argument('--weight-decay', type=float, default=.005)
    parser.add_argument('--alignment', type=float, default=.55)
    parser.add_argument('--domain-repeat', type=int, default=2)
    parser.add_argument('--domain-vocabulary', type=int, default=1536)
    parser.add_argument('--architecture', choices=ATTENTION, default='baseline')
    parser.add_argument('--batch', type=int, default=32)
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--query-length', type=int, default=20)
    parser.add_argument('--doc-length', type=int, default=36)
    parser.add_argument('--seed', type=int, default=271828)
    parser.add_argument('--name', default='long-baseline')
    parser.add_argument('--cache', type=Path, default=CACHE)
    parser.add_argument('--run-directory', type=Path)
    parser.add_argument('--incumbent', type=Path)
    parser.add_argument('--evaluate-artifact', type=Path)
    parser.add_argument('--scores', type=Path, help='Optional public gallery metrics output for --evaluate-artifact.')
    parser.add_argument('--test', action='store_true')
    parser.add_argument('--eval-limit', type=int, default=128)
    parser.add_argument('--report-every', type=int, default=400)
    parser.add_argument('--checkpoint-every', type=int, default=0,
                        help='Export a checkpoint every N steps. Zero saves halfway through and at each epoch end.')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--stop-after', type=int, default=0,
                        help='Pause after this many total optimizer steps and save state for later continuation.')
    args = parser.parse_args()
    if (args.test and not args.evaluate_artifact) or (not args.evaluate_artifact and
        (not args.run_directory or not args.incumbent)):
        parser.error('Supply --evaluate-artifact for a fixed evaluation, or --incumbent and --run-directory to train.')
    if (min(args.epochs, args.threads, args.domain_repeat, args.report_every) < 1
        or min(args.stop_after, args.checkpoint_every, args.domain_vocabulary) < 0
        or min(args.batch, args.eval_limit) < 4
        or not 2 <= args.query_length <= QUERY_LIMIT or not 2 <= args.doc_length <= DOC_LIMIT
        or not 0 <= args.warmup < 1 or not 0 <= args.lr_floor <= 1
        or any(not math.isfinite(x) or x < 0 for x in (args.lr, args.embedding_lr, args.weight_decay, args.alignment))
        or min(args.lr, args.embedding_lr) == 0
        or not args.name.replace('-', '').isalnum()):
        parser.error('Training flags are outside their supported ranges.')
    return args


def checkpoint_train(args, sources, galleries, model, tokenizer, initialization):
    model, tokenizer = with_domain_words(model, tokenizer, sources, args.domain_vocabulary)
    params = sum(p.numel() for p in model.parameters())
    if params >= 1_000_000:
        raise ValueError(f'The model exceeds the sub-million parameter budget: {params}.')
    names = tuple(sources)
    count = sum(len(source.train) for source in sources.values())
    epoch_size = sum(len(source.train) * (args.domain_repeat if name in GAME_LOADERS else 1)
                     for name, source in sources.items())
    per_epoch = math.ceil(epoch_size / args.batch)
    total_steps = args.epochs * per_epoch
    stop_after = min(args.stop_after or total_steps, total_steps)
    path = args.run_directory
    path.mkdir(parents=True, exist_ok=True)
    resume_path = path / f'{args.name}.state.pt'
    metrics_path = path / f'{args.name}.metrics.json'
    config = {key: value for key, value in vars(args).items() if key not in {
        'resume', 'stop_after', 'run_directory', 'cache', 'scores', 'incumbent', 'evaluate_artifact'}}
    source_metadata = {name: source.provenance for name, source in sources.items()}
    signature = {'config': config, 'initial': initialization, 'sources': source_metadata, 'epochSize': epoch_size}
    optimizer = torch.optim.AdamW([
        {'params': [model.embedding.weight], 'base_lr': args.embedding_lr},
        {'params': [p for name, p in model.named_parameters() if name != 'embedding.weight'], 'base_lr': args.lr}
    ], weight_decay=args.weight_decay, foreach=True)
    with torch.no_grad():
        ids = torch.arange(tokenizer.rows).unsqueeze(1)
        teacher = model((ids, torch.zeros_like(ids), torch.zeros_like(ids)))[0][:, 0]
    baselines = {name: ranking(lexical_scores([(pair.query, pair.doc) for pair in examples]))
                 for name, examples in galleries.items()}
    pools = {name: SimpleNamespace(data=source.train) for name, source in sources.items()}
    recent = deque(maxlen=50)
    rows, best_score, best_step, step, seen = [], -math.inf, None, 0, 0
    if args.resume:
        saved = torch.load(resume_path, weights_only=True)
        if saved['signature'] != signature:
            raise ValueError('The training configuration or input corpus differs from the saved state.')
        model.load_state_dict(saved['model'])
        optimizer.load_state_dict(saved['optimizer'])
        step, seen, rows = saved['step'], saved['seen'], saved['rows']
        best_score, best_step = saved['bestScore'], saved['bestStep']
        recent.extend(saved['recent'])
    elif resume_path.exists():
        raise FileExistsError(f'Use --resume to continue {args.name}.')
    started = time.perf_counter()
    print(f'{args.name}: {params:,} parameters · {count:,} unique training pair slots · '
          f'{epoch_size:,} draws per pass · {total_steps:,} planned steps · start {step:,}', flush=True)

    def status(loss, row):
        result = {'name': args.name, 'architecture': args.architecture, 'bestScore': best_score if best_step else None,
                  'bestStep': best_step, 'completedSteps': step, 'plannedSteps': total_steps,
                  'completedEpochs': step // per_epoch, 'plannedEpochs': args.epochs,
                  'trainingPairs': count, 'seenPositiveDraws': seen, 'checkpoints': rows}
        atomic_text(metrics_path, json.dumps(result, indent=2) + '\n')
        extra = f' public-dev={row["score"]:.4f}' if 'score' in row else ''
        elapsed = time.perf_counter() - started
        print(f'{args.name} step {step}/{total_steps} draws={seen} loss={loss:.5f}{extra} elapsed={elapsed:.1f}s',
              flush=True)

    for epoch in range(step // per_epoch, args.epochs):
        indices = schedule_epoch(sources, names, args, epoch)
        for offset in range(step % per_epoch, per_epoch):
            if step >= stop_after:
                return
            begin, end = offset * epoch_size // per_epoch, (offset + 1) * epoch_size // per_epoch
            batch = [(names[source], sources[names[source]].train[index]) for source, index in indices[begin:end]]
            pairs = [pair for _, pair in batch]
            rng = random.Random(args.seed + 32452843 * (step + 1))
            subset = rng.sample(batch, max(1, len(batch) // 3))
            positives = {pair.doc for pair in pairs}
            negatives = [document for document in hard_docs(subset, pools, 1, rng) if document not in positives]
            # Identical known queries or target texts can legitimately share a positive.
            ignored = torch.tensor([[i != j and (a.query == b.query or a.doc == b.doc)
                                     for j, b in enumerate(pairs)] for i, a in enumerate(pairs)])
            q = tokenizer.pack([pair.query for pair in pairs], args.query_length)
            d = tokenizer.pack([pair.doc for pair in pairs] + negatives, args.doc_length)
            gold = torch.arange(len(pairs))
            optimizer.zero_grad(set_to_none=True)
            queries, documents = model(q), model(d)
            raw = retrieval_scores(queries, documents) / .08
            qp = raw[:, :len(pairs)].masked_fill(ignored, -1e4)
            loss = .85 * F.cross_entropy(torch.cat((qp, raw[:, len(pairs):]), dim=1), gold)
            loss += .15 * F.cross_entropy(qp.T, gold)
            loss += args.alignment * (alignment(queries, q[0], teacher) + alignment(documents, d[0], teacher))
            value = loss.item()
            if not math.isfinite(value):
                raise FloatingPointError(f'Nonfinite loss after {step} completed steps.')
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5, foreach=True)
            scale = multiplier(step, total_steps, args.warmup, 'cosine', args.lr_floor)
            for group in optimizer.param_groups:
                group['lr'] = group['base_lr'] * scale
            optimizer.step()
            recent.append(value)
            step += 1
            seen += len(batch)
            checkpoint = step % args.checkpoint_every == 0 if args.checkpoint_every else offset + 1 == per_epoch // 2
            scheduled = checkpoint or offset + 1 == per_epoch
            validation = scheduled or step == stop_after
            if step % args.report_every != 0 and not validation:
                continue
            mean = round(sum(recent) / len(recent), 5)
            row = {'step': step, 'loss': mean, 'epoch': round(step / per_epoch, 4)}
            if validation:
                meta = {'parameters': params, 'steps': step, 'totalPlannedSteps': total_steps,
                        'completedEpochs': step // per_epoch, 'plannedEpochs': args.epochs,
                        'availablePairs': count, 'optimizerExamples': seen, 'drawsPerFullEpoch': epoch_size,
                        'pairsPerSource': {name: len(source.train) for name, source in sources.items()},
                        'recentLoss': mean, 'hyperparameters': config, 'initialization': initialization,
                        'sources': source_metadata}
                report = {}
                encoded, artifact = package(model, tokenizer, meta, report)
                report['development'] = evaluate_gallery(encoded, tokenizer, galleries, baselines)
                value = score(report['development'])
                row.update({'score': round(value, 6), 'development': report['development']})
                report['selectionScore'] = row['score']
                name = f'{args.name}-step-{step}.js'
                row['artifact'] = name
                save_artifact(path / name, artifact)
                if scheduled and step >= per_epoch and value > best_score:
                    best_score, best_step = value, step
                rows.append(row)
                save_state(resume_path, {'signature': signature, 'step': step, 'seen': seen,
                                        'rows': rows, 'bestScore': best_score, 'bestStep': best_step,
                                        'recent': list(recent), 'model': model.state_dict(),
                                        'optimizer': optimizer.state_dict()})
            else:
                rows.append(row)
            status(mean, row)


def main():
    args = settings()
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    torch.manual_seed(args.seed)
    sources = load_sources(args)
    split = 'test' if args.test else 'dev'
    galleries = {name: samples(getattr(source, split), args.eval_limit, 991429 + i)
                 for i, (name, source) in enumerate(sources.items()) if getattr(source, split)}
    if args.evaluate_artifact:
        model, tokenizer, _ = unpack_artifact(args.evaluate_artifact)
        metrics = evaluate_gallery(model, tokenizer, galleries)
        contents = json.dumps({'split': split, 'metrics': metrics, 'score': round(score(metrics), 6)}, indent=2)
        if args.scores:
            atomic_text(args.scores, contents + '\n')
        print(contents, flush=True)
        return
    radius, skip = ATTENTION[args.architecture]
    model, tokenizer, _ = unpack_artifact(args.incumbent, relative_position_radius=radius, value_skip=skip)
    with args.incumbent.open('rb') as file:
        initialization = {'method': 'v5 warm start', 'sha256': hashlib.file_digest(file, 'sha256').hexdigest()}
    checkpoint_train(args, sources, galleries, model, tokenizer, initialization)


if __name__ == '__main__':
    main()
