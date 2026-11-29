"""Train yddgraph's small late-interaction encoder using public and generated pairs."""

import argparse
import base64
import gzip
import hashlib
import json
import math
import random
import re
import tempfile
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F


ROOT = Path(__file__).resolve().parents[1]
SOURCE = 'https://en-word.net/static/english-wordnet-2025.xml.gz'
GLOVE = ('https://github.com/RaRe-Technologies/gensim-data/releases/download/'
         'glove-wiki-gigaword-50/glove-wiki-gigaword-50.gz')
MODEL_DIM, HEADS, FF_DIM, TOKEN_DIM = 48, 4, 96, 32
POSITIONS, QUERY_LIMIT, DOC_LIMIT = 64, 24, 64
VOCAB_BUDGET, HASH_BUCKETS, NGRAM_BUCKETS, NGRAM_SCALE = 16384, 512, 1024, .35
STOPWORDS = set('a an the i me my we our you your he she it they their its us this these those that '
                'of to in on into at by as for with from over is am are was were be been being '
                'if then and or but what where when who which why how can could would should '
                'do does did have has had about might must each any there here some someone somebody'.split())
WORDS = re.compile('[a-z0-9]+')


def terms(text):
    plain = ''.join(char for char in unicodedata.normalize('NFKD', text)
                    if not unicodedata.category(char).startswith('M')).lower()
    result = []
    for word in WORDS.findall(plain):
        if word in STOPWORDS:
            continue
        if len(word) > 4 and word.endswith('ies'):
            word = word[:-3] + 'y'
        elif len(word) > 4 and word.endswith(('ches', 'shes', 'sses', 'xes', 'zes')):
            word = word[:-2]
        elif len(word) > 3 and word.endswith('s') and not word.endswith(('ss', 'us', 'is')):
            word = word[:-1]
        result.append(word)
    return result


def hash_word(text):
    value = 2166136261
    for byte in text.encode('ascii'):
        value = ((value ^ byte) * 16777619) & 0xffffffff
    return value


def training_topics(path):
    groups, eval_pairs = [], []
    for line in path.read_text(encoding='utf-8').splitlines():
        if not line or line.startswith('#'):
            continue
        _, query_a, query_b, query_eval, doc_a, doc_b, doc_eval = line.split('\t')
        groups.append([(terms(query), terms(doc)) for query in [query_a, query_b] for doc in [doc_a, doc_b]])
        eval_pairs.append((terms(query_eval), terms(doc_eval)))
    return groups, eval_pairs


def public_file(cache, url):
    cache.mkdir(parents=True, exist_ok=True)
    source = cache / url.rsplit('/', 1)[-1]
    if not source.exists():
        pending = source.with_suffix('.part')
        urllib.request.urlretrieve(url, pending)
        pending.replace(source)
    with source.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    return source, digest


def wordnet_entries(cache):
    source, digest = public_file(cache, SOURCE)
    if digest != '9ca6d1dcb75f822fdd66617f7d9da48142ace38dd544d6ad5e2feca1674ad3fe':
        raise ValueError('The cached WordNet release does not have the expected checksum.')
    lemmas = defaultdict(list)
    glosses = {}
    with gzip.open(source, 'rb') as xml:
        for _, element in ET.iterparse(xml, events=('end',)):
            if element.tag == 'LexicalEntry':
                lemma = element.find('Lemma')
                if lemma is not None:
                    word = terms(lemma.get('writtenForm', ''))
                    if 0 < len(word) <= 5:
                        for sense in element.findall('Sense'):
                            lemmas[sense.get('synset')].append(word)
                element.clear()
            elif element.tag == 'Synset':
                definition = element.find('Definition')
                if definition is not None:
                    text = terms(''.join(definition.itertext()))
                    if len(text) >= 3:
                        glosses[element.get('id')] = text
                element.clear()
    return lemmas, glosses, digest


def wordnet_pairs(cache, seed):
    lemmas, glosses, digest = wordnet_entries(cache)
    rng = random.Random(seed)
    training, unused_eval = [], []
    for key, synonyms in lemmas.items():
        if key not in glosses:
            continue
        query = rng.choice(synonyms)
        doc = glosses[key]
        if int.from_bytes(hashlib.sha1(key.encode()).digest()[:2], 'little') % 16 == 0:
            unused_eval.append((query, doc))
        else:
            training.append((query, doc))
            alternatives = [word for word in synonyms if word != query]
            if alternatives:
                # Alternate surface forms teach synonymy directly as well as through glosses.
                synonym = rng.choice(alternatives)
                training.append((synonym, doc if rng.random() < .5 else query + doc))
                if rng.random() < .4:
                    training.append((query, synonym + doc))
    rng.shuffle(training)
    rng.shuffle(unused_eval)
    return training[:75000], unused_eval[:192], digest


def frequent_terms(dictionary, topics):
    counts = Counter()
    for query, doc in dictionary:
        counts.update(query)
        counts.update(doc)
    for group in topics:
        for query, doc in group:
            for word in query + doc:
                counts[word] += 70
    return sorted(counts, key=lambda word: (-counts[word], word))


def glove_vectors(cache, terms_from_training):
    source, digest = public_file(cache, GLOVE)
    with source.open('rb') as stream:
        verified = hashlib.file_digest(stream, 'md5').hexdigest()
    if verified != 'c289bc5d7f2f02c6dc9f2f9b67641813':
        raise ValueError('The cached GloVe package does not have the expected checksum.')
    wanted = set(terms_from_training[:10000])
    vectors = {}
    common = []
    with gzip.open(source, 'rt', encoding='utf-8') as stream:
        next(stream)  # Gensim's word2vec format begins with a row count and vector width.
        for row in stream:
            word, _, data = row.partition(' ')
            eligible = len(common) < 8000 and len(word) > 2 and WORDS.fullmatch(word) and terms(word) == [word]
            if not eligible and word not in wanted:
                continue
            vector = list(map(float, data.split()))[:MODEL_DIM]
            if len(vector) != MODEL_DIM:
                continue
            vectors[word] = vector
            if eligible and word not in wanted:
                common.append(word)
    ordered = list(dict.fromkeys([*terms_from_training[:10000], *common, *terms_from_training]))
    return ordered[:VOCAB_BUDGET - HASH_BUCKETS - 1], vectors, digest


class Tokenizer:
    hash_token = staticmethod(hash_word)

    def __init__(self, ordered):
        self.vocab = {word: index + 1 for index, word in enumerate(ordered)}
        self.hash_start = len(self.vocab) + 1
        self.rows = self.hash_start + HASH_BUCKETS

    def pack(self, batch, limit):
        lengths = [min(limit, len(words)) for words in batch]
        width = max(1, *lengths)
        ids, bigrams, trigrams = [], [], []
        for text, length in zip(batch, lengths):
            words = text[:length]
            padding = [0] * (width - length)
            ids.append([self.vocab[word] if word in self.vocab else self.hash_start + self.hash_token(word) % HASH_BUCKETS
                        for word in words] + padding)
            bigrams.append(([0] + [1 + self.hash_token(' '.join(words[i-1:i+1])) % NGRAM_BUCKETS
                                   for i in range(1, length)])[:length] + padding)
            trigrams.append(([0, 0] + [1 + self.hash_token(' '.join(words[i-2:i+1])) % NGRAM_BUCKETS
                                       for i in range(2, length)])[:length] + padding)
        return torch.tensor(ids), torch.tensor(bigrams), torch.tensor(trigrams)


class Encoder(nn.Module):
    def __init__(self, rows, relative_position_radius=0, value_skip=False):
        super().__init__()
        self.embedding = nn.Embedding(rows, MODEL_DIM, padding_idx=0)
        self.position = nn.Embedding(POSITIONS, MODEL_DIM)
        self.ngram = nn.Embedding(NGRAM_BUCKETS + 1, MODEL_DIM, padding_idx=0)
        self.q = nn.Linear(MODEL_DIM, MODEL_DIM)
        self.k = nn.Linear(MODEL_DIM, MODEL_DIM)
        self.v = nn.Linear(MODEL_DIM, MODEL_DIM)
        self.o = nn.Linear(MODEL_DIM, MODEL_DIM)
        self.ff1 = nn.Linear(MODEL_DIM, FF_DIM)
        self.ff2 = nn.Linear(FF_DIM, MODEL_DIM)
        self.projection = nn.Linear(MODEL_DIM, TOKEN_DIM)
        self.norm1 = nn.LayerNorm(MODEL_DIM, eps=1e-5)
        self.norm2 = nn.LayerNorm(MODEL_DIM, eps=1e-5)
        self.relative_position_radius = relative_position_radius
        self.relative_position_bias = None
        if relative_position_radius:
            radius = relative_position_radius
            positions = torch.arange(POSITIONS)
            offsets = (positions[None, :] - positions[:, None]).clamp(-radius, radius) + radius
            self.register_buffer('relative_position_offsets', offsets, persistent=False)
            self.relative_position_bias = nn.Parameter(torch.zeros(HEADS, 2 * radius + 1))
        self.value_skip = nn.Parameter(torch.zeros(HEADS)) if value_skip else None
        with torch.no_grad():
            for embedding, scale in [(self.embedding, .20), (self.position, .006), (self.ngram, .018)]:
                embedding.weight.normal_(0, scale)
                if embedding.padding_idx is not None:
                    embedding.weight[embedding.padding_idx].zero_()

    def forward(self, packed):
        ids, bigrams, trigrams = packed
        batch, length = ids.shape
        keep = ids.ne(0)
        x = self.embedding(ids) + self.position(torch.arange(length))
        x = x + NGRAM_SCALE * (self.ngram(bigrams) + self.ngram(trigrams))

        def heads(project):
            return project(x).reshape(batch, length, HEADS, MODEL_DIM // HEADS).transpose(1, 2)

        values = heads(self.v)
        mask = keep[:, None, None, :]
        if self.relative_position_bias is not None:
            bias = self.relative_position_bias[:, self.relative_position_offsets[:length, :length]]
            mask = bias[None].masked_fill(~mask, float('-inf'))
        attention = F.scaled_dot_product_attention(heads(self.q), heads(self.k), values, attn_mask=mask)
        if self.value_skip is not None:
            attention = attention + values * self.value_skip[None, :, None, None]
        h = self.norm1(x + self.o(attention.transpose(1, 2).reshape(batch, length, MODEL_DIM)))
        z = self.norm2(h + self.ff2(self.ff1(h).relu()))
        return F.normalize(self.projection(z), p=2, dim=-1, eps=1e-12), keep


def maxsim(queries, docs):
    q, query_mask = queries
    d, doc_mask = docs
    score = torch.einsum('aqe,bde->abqd', q, d).masked_fill(~doc_mask[None, :, None, :], -1e4).amax(-1)
    return (score * query_mask[:, None, :]).sum(-1) / query_mask.sum(-1, keepdim=True).clamp_min(1)


@torch.no_grad()
def initialize_glove(model, tokenizer, glove):
    known = [(row, glove[word]) for word, row in tokenizer.vocab.items() if word in glove]
    rows, vectors = zip(*known)
    values = torch.tensor(vectors)
    values = F.normalize(values - values.mean(0), dim=-1) * (math.sqrt(MODEL_DIM) * .20)
    model.embedding.weight[torch.tensor(rows)] = values
    model.o.weight.zero_()
    model.o.bias.zero_()
    model.ff2.weight.zero_()
    model.ff2.bias.zero_()
    _, _, basis = torch.linalg.svd(values, full_matrices=False)
    model.projection.weight.copy_(basis[:TOKEN_DIM])
    model.projection.bias.zero_()
    return F.normalize(model.projection(model.embedding.weight), dim=-1), len(known)


def alignment(encoded, ids, teacher):
    vectors, keep = encoded
    deviation = 1 - (vectors * teacher[ids]).sum(-1)
    return (deviation * keep).sum() / keep.sum().clamp_min(1)


def ranking(scores):
    order = scores.argsort(descending=True, stable=True)
    gold = torch.arange(scores.shape[0])[:, None]
    ranks = (order == gold).int().argmax(-1).float() + 1
    return {'queries': len(ranks), 'candidates': scores.shape[1],
            'mrr': round(ranks.reciprocal().mean().item(), 4),
            'recallAt1': round(ranks.le(1).float().mean().item(), 4),
            'recallAt5': round(ranks.le(5).float().mean().item(), 4),
            'ndcgAt10': round((ranks.le(10) / (ranks + 1).log2()).mean().item(), 4)}


def lexical_scores(pairs):
    counts = [Counter(document) for _, document in pairs]
    document_lens = [sum(count.values()) for count in counts]
    average_length = sum(document_lens) / len(document_lens)
    frequency = Counter(word for count in counts for word in count)
    idf = {word: math.log1p((len(counts) - df + .5) / (df + .5)) for word, df in frequency.items()}
    return torch.tensor([[sum(idf.get(word, 0) * count[word] * 2.2 /
                              (count[word] + 1.2 * (.25 + .75 * length / average_length)) for word in set(query))
                          for count, length in zip(counts, document_lens)] for query, _ in pairs])


@torch.no_grad()
def evaluation(model, tokenizer, pairs):
    docs = model(tokenizer.pack([document for _, document in pairs], DOC_LIMIT))
    scores = []
    for start in range(0, len(pairs), 16):
        queries = [query for query, _ in pairs[start:start + 16]]
        scores.append(maxsim(model(tokenizer.pack(queries, QUERY_LIMIT)), docs))
    return ranking(torch.cat(scores))


def matrices(model):
    return {name: getattr(model, name).weight for name in 'embedding position ngram q k v o ff1 ff2 projection'.split()}


@torch.no_grad()
def quantize(model):
    for name, weight in matrices(model).items():
        scale = weight.abs().max().item() / 127 or 1
        packed = (weight / scale).round().clamp(-127, 127).to(torch.int8)
        weight.copy_(packed.float() * scale)
        yield name, {'shape': list(weight.shape), 'scale': scale,
                     'data': base64.b64encode(packed.numpy().tobytes()).decode('ascii')}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--steps', type=int, default=1100)
    parser.add_argument('--batch', type=int, default=24)
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--seed', type=int, default=271828)
    parser.add_argument('--cache', type=Path, default=Path(tempfile.gettempdir()) / 'yddgraph-training-cache')
    parser.add_argument('--output', type=Path, default=ROOT / 'search-model.js')
    args = parser.parse_args()
    if args.steps < 1 or args.batch < 4 or args.threads < 1:
        parser.error('steps and threads must be positive and batch must be at least four')
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    rng = random.Random(args.seed)
    dictionary, heldout, digest = wordnet_pairs(args.cache, args.seed)
    topics, topic_heldout = training_topics(ROOT / 'training' / 'topics.tsv')
    ordered, glove, glove_digest = glove_vectors(args.cache, frequent_terms(dictionary, topics))
    tokenizer = Tokenizer(ordered)
    model = Encoder(tokenizer.rows)
    params = sum(weight.numel() for weight in model.parameters())
    print(f'{params:,} parameters • {len(dictionary):,} WordNet pairs • {len(topics)} topic groups', flush=True)
    sets = {'wordnetHeldout': heldout, 'topicParaphraseHeldout': topic_heldout}
    metrics = {name: {'bm25': ranking(lexical_scores(pairs)), 'untrained': evaluation(model, tokenizer, pairs)}
               for name, pairs in sets.items()}
    teacher, glove_rows = initialize_glove(model, tokenizer, glove)
    for name, pairs in sets.items():
        metrics[name]['initializedGlove'] = evaluation(model, tokenizer, pairs)
    optimizer = torch.optim.AdamW([
        {'params': [model.embedding.weight], 'base_lr': .00018},
        {'params': [parameter for name, parameter in model.named_parameters() if name != 'embedding.weight'], 'base_lr': .00065},
    ], weight_decay=.006)
    losses = []
    model.train()
    topic_count = min(len(topics), max(2, round(args.batch * .25)))
    for step in range(args.steps):
        examples = rng.sample(dictionary, args.batch - topic_count)
        examples += [rng.choice(group) for group in rng.sample(topics, topic_count)]
        rng.shuffle(examples)
        query, doc = zip(*examples)
        gold = torch.arange(args.batch)
        optimizer.zero_grad(set_to_none=True)
        query_ids = tokenizer.pack(query, QUERY_LIMIT)
        doc_ids = tokenizer.pack(doc, DOC_LIMIT)
        queries = model(query_ids)
        docs = model(doc_ids)
        scores = maxsim(queries, docs) / .08
        loss = .85 * F.cross_entropy(scores, gold) + .15 * F.cross_entropy(scores.T, gold)
        loss += .40 * (alignment(queries, query_ids[0], teacher) + alignment(docs, doc_ids[0], teacher))
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.5)
        progression = step / args.steps
        for group in optimizer.param_groups:
            group['lr'] = group['base_lr'] * min(1, (step + 1) / 25) * (.35 + .65 * (.5 + .5 * math.cos(math.pi * progression)))
        optimizer.step()
        losses.append(loss.item())
        if (step + 1) % 250 == 0 or step + 1 == args.steps:
            print(f'step {step + 1}/{args.steps} mean recent loss {sum(losses[-50:]) / len(losses[-50:]):.4f}', flush=True)

    model.eval()
    weights = dict(quantize(model))
    for name in 'q k v o ff1 ff2 projection'.split():
        weights[name + 'Bias'] = getattr(model, name).bias.detach().tolist()
    for name in ['norm1', 'norm2']:
        weights[name + 'Weight'] = getattr(model, name).weight.detach().tolist()
        weights[name + 'Bias'] = getattr(model, name).bias.detach().tolist()
    for name, pairs in sets.items():
        metrics[name]['trainedInt8'] = evaluation(model, tokenizer, pairs)
    payload = {
        'schema': 'yddgraph-colbert-1', 'modelDim': MODEL_DIM, 'heads': HEADS, 'ffDim': FF_DIM, 'tokenDim': TOKEN_DIM,
        'maxPositions': POSITIONS, 'maxQueryTokens': QUERY_LIMIT, 'maxDocumentTokens': DOC_LIMIT,
        'vocab': tokenizer.vocab, 'hashStart': tokenizer.hash_start, 'hashBuckets': HASH_BUCKETS,
        'stopwords': sorted(STOPWORDS), 'ngramBuckets': NGRAM_BUCKETS, 'ngramScale': NGRAM_SCALE, 'weights': weights,
        'training': {'parameters': params, 'steps': args.steps, 'batchSize': args.batch, 'seed': args.seed,
                     'objective': 'In-batch contrastive mean cosine MaxSim with pretrained-token alignment',
                     'recentLoss': round(sum(losses[-50:]) / len(losses[-50:]), 5),
                     'wordnetPairs': len(dictionary), 'generatedTopicGroups': len(topics),
                     'source': {'name': 'Open English WordNet 2025', 'url': SOURCE, 'sha256': digest,
                                'credit': 'Open English WordNet Community and Princeton WordNet contributors',
                                'license': 'https://creativecommons.org/licenses/by/4.0/'},
                     'initialization': {'name': 'Stanford GloVe Wikipedia 2014 and Gigaword 5 (50d)',
                                        'url': 'https://nlp.stanford.edu/projects/glove/', 'download': GLOVE,
                                        'sha256': glove_digest, 'initializedVocabularyRows': glove_rows,
                                        'license': 'https://opendatacommons.org/licenses/pddl/1-0/'}},
        'metrics': metrics,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text('globalThis.LGFSearchModel = ' + json.dumps(payload, separators=(',', ':')) + ';\n', encoding='utf-8')
    print(json.dumps(metrics, indent=2), flush=True)
    print(f'Wrote {args.output} ({args.output.stat().st_size:,} bytes)', flush=True)


if __name__ == '__main__':
    main()
