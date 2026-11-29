"""Public retrieval-pair adapters and deterministic corpus splits."""

import hashlib
import json
import random
import sys
import urllib.request
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import pyarrow.parquet as pq

from train_search import ROOT, SOURCE, terms, training_topics, wordnet_entries


CC_BY = 'https://creativecommons.org/licenses/by/4.0/'
CC_BY_SA = 'https://creativecommons.org/licenses/by-sa/4.0/'
SQUAD = 'https://rajpurkar.github.io/SQuAD-explorer/dataset/'
QASC_DATA = 'https://huggingface.co/datasets/allenai/qasc/resolve/a34ba204eb9a33b919c10cc08f4f1c8dae5ec070/data/'
PAWS_DATA = 'https://huggingface.co/datasets/google-research-datasets/paws/resolve/161ece9501cf0a11f3e48bd356eaa82de46d6a09/labeled_final/'
FILES = {
    'squad-train': ('squad-train-v1.1.json', SQUAD + 'train-v1.1.json',
                    '3527663986b8295af4f7fcdff1ba1ff3f72d07d61a20f487cb238a6ef92fd955'),
    'squad-dev': ('squad-dev-v1.1.json', SQUAD + 'dev-v1.1.json',
                  '95aa6a52d5d6a735563366753ca50492a658031da74f301ac5238b03966972c9'),
    'qasc-train': ('qasc-train.parquet', QASC_DATA + 'train-00000-of-00001.parquet?download=true',
                   'b9a297b5ab55f1605c7682ffbb7042c26d7ecb9ff1e1aa5a820d4e791c8302d1'),
    'qasc-dev': ('qasc-validation.parquet', QASC_DATA + 'validation-00000-of-00001.parquet?download=true',
                 'd1ae34ae13c5fce2c55305372c203c6cdb789728d0d7e5ea2956d55bc33f40ae'),
    'paws-train': ('paws-train.parquet', PAWS_DATA + 'train-00000-of-00001.parquet?download=true',
                   '8dc9ad3e5f30ad9a86b290fe236d528ef23a5751fec9a35d99cbacf68ba277cf'),
    'paws-dev': ('paws-validation.parquet', PAWS_DATA + 'validation-00000-of-00001.parquet?download=true',
                 '7760d829453764ba342a6f562809a8ed21c2c3eec3fd9ffa544089f145d42f6d'),
    'paws-test': ('paws-test.parquet', PAWS_DATA + 'test-00000-of-00001.parquet?download=true',
                  'ae342ff12bb84b84b95f468abf5db6cb7c7bd578271299fe9c99be75b8132f4d'),
}


@dataclass(frozen=True, slots=True)
class Pair:
    query: tuple
    doc: tuple
    negative: tuple = ()


@dataclass(slots=True)
class Corpus:
    train: list
    dev: list
    test: list
    provenance: dict


@lru_cache(maxsize=32768)
def tokens(text):
    return tuple(map(sys.intern, terms(text)))


def tokenized(words):
    return tuple(map(sys.intern, words))


def partition(key):
    return hashlib.sha256(key.encode('utf-8')).digest()[0] < 128


def samples(rows, limit, seed):
    candidates = list(rows)
    random.Random(seed).shuffle(candidates)
    seen_queries, seen_docs = set(), set()
    gallery = []
    for row in candidates:
        if row.query in seen_queries or row.doc in seen_docs:
            continue
        gallery.append(row)
        seen_queries.add(row.query)
        seen_docs.add(row.doc)
        if len(gallery) == limit:
            break
    return gallery


def source_file(cache, key):
    name, url, expected = FILES[key]
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / name
    if not path.exists():
        with urllib.request.urlopen(url, timeout=60) as response:
            content = response.read()
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(f'Downloaded {name} does not match its published digest.')
        path.write_bytes(content)
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    if digest != expected:
        raise ValueError(f'Cached {name} does not match its published digest.')
    return path


def credits(name, url, license_url, keys):
    return {'name': name, 'url': url, 'license': license_url,
            'files': [{'url': FILES[key][1], 'sha256': FILES[key][2]} for key in keys]}


def wordnet(cache, include_train, include_test):
    entries, glosses, digest = wordnet_entries(cache)
    rng = random.Random(271828)
    train, original_holdout = [], []
    for key, synonyms in entries.items():
        if key not in glosses:
            continue
        query = rng.choice(synonyms)
        doc = glosses[key]
        if int.from_bytes(hashlib.sha1(key.encode()).digest()[:2], 'little') % 16 == 0:
            original_holdout.append((key, query, doc))
        else:
            train.append((query, doc))
            alternatives = [word for word in synonyms if word != query]
            if alternatives:
                synonym = rng.choice(alternatives)
                train.append((synonym, doc if rng.random() < .5 else query + doc))
                if rng.random() < .4:
                    train.append((query, synonym + doc))
    rng.shuffle(train)
    rng.shuffle(original_holdout)
    # The shipped model's 192 previously inspected examples are discarded here.
    # The original synset exclusion also makes the new benchmark fair to that model.
    dev, test = [], []
    for key, query, doc in original_holdout[192:]:
        if partition(key):
            dev.append(Pair(tokenized(query), tokenized(doc)))
        elif include_test:
            test.append(Pair(tokenized(query), tokenized(doc)))
    training = list(dict.fromkeys(Pair(tokenized(query), tokenized(doc)) for query, doc in train)) if include_train else []
    provenance = {'name': 'Open English WordNet 2025', 'url': 'https://en-word.net/downloads', 'license': CC_BY,
                  'credit': 'Open English WordNet Community and Princeton WordNet contributors',
                  'files': [{'url': SOURCE, 'sha256': digest}]}
    return Corpus(training, dev, test, provenance)


def squad(cache, include_train, include_test):
    def articles(key):
        return json.loads(source_file(cache, key).read_text(encoding='utf-8'))['data']

    def pairs(article):
        for paragraph in article['paragraphs']:
            context = paragraph['context']
            for qa in paragraph['qas']:
                if not qa['answers']:
                    continue
                answer = qa['answers'][0]
                # Keep the answer and surrounding sentences within the browser's context limit.
                start = answer['answer_start']
                lower = max(0, start - 105)
                while lower and not context[lower-1].isspace() and lower < start:
                    lower += 1
                end = start + len(answer['text']) + 235
                query, doc = tokens(qa['question']), tokens(context[lower:end])
                if query and doc:
                    yield Pair(query, doc)

    train = [pair for article in articles('squad-train') for pair in pairs(article)] if include_train else []
    dev, test = [], []
    for article in articles('squad-dev'):
        if partition(article['title']):
            dev.extend(pairs(article))
        elif include_test:
            test.extend(pairs(article))
    provenance = credits('SQuAD 1.1 by Pranav Rajpurkar et al.', 'https://rajpurkar.github.io/SQuAD-explorer/',
                         CC_BY_SA, ('squad-train', 'squad-dev'))
    return Corpus(train, dev, test, provenance)


def qasc(cache, include_train, include_test):
    def read(key):
        return pq.read_table(source_file(cache, key), columns=['id', 'question', 'fact1', 'fact2', 'combinedfact']).to_pylist()

    def pair(row):
        query = tokens(row['question'])
        combined = tokens(row['combinedfact'] or '')
        facts = tokens(row['fact1'] or '') + tokens(row['fact2'] or '')
        doc = (facts + combined)[:64]
        return Pair(query, doc) if query and doc else None

    train = [candidate for row in read('qasc-train') if (candidate := pair(row))] if include_train else []
    dev, test = [], []
    for row in read('qasc-dev'):
        candidate = pair(row)
        evidence = ' '.join(tokens(row['fact1'] or '') or tokens(row['fact2'] or '')) or row['id']
        if candidate and partition(evidence):
            dev.append(candidate)
        elif candidate and include_test:
            test.append(candidate)
    provenance = credits('QASC by Khot, Clark, Guerquin, Jansen, and Sabharwal', 'https://github.com/allenai/qasc',
                         CC_BY, ('qasc-train', 'qasc-dev'))
    return Corpus(train, dev, test, provenance)


def paws(cache, include_train, include_test):
    def pairs(key, bidirectional=False):
        rows = pq.read_table(source_file(cache, key), columns=['sentence1', 'sentence2', 'label']).to_pylist()
        negatives = defaultdict(list)
        for row in rows:
            if row['label'] == 0:
                left, right = tokens(row['sentence1']), tokens(row['sentence2'])
                negatives[left].append(right)
                negatives[right].append(left)
        result = []
        for row in rows:
            if row['label'] != 1:
                continue
            left, right = tokens(row['sentence1']), tokens(row['sentence2'])
            if left and right:
                result.append(Pair(left, right, next((alt for alt in negatives[left] if alt != right), ())))
                if bidirectional and left != right:
                    result.append(Pair(right, left, next((alt for alt in negatives[right] if alt != left), ())))
        return list(dict.fromkeys(result))

    train = pairs('paws-train', bidirectional=True) if include_train else []
    dev = pairs('paws-dev')
    test = pairs('paws-test') if include_test else []
    provenance = credits('Google PAWS-Wiki Labeled Final', 'https://github.com/google-research-datasets/paws',
                         'https://huggingface.co/datasets/google-research-datasets/paws#licensing-information',
                         ('paws-train', 'paws-dev', 'paws-test'))
    return Corpus(train, dev, test, provenance)


def topics(_cache, include_train, include_test):
    groups, fixed_benchmark = training_topics(ROOT / 'training' / 'topics.tsv')
    train, dev = [], []
    if include_train:
        for group in groups:
            for query, doc in group:
                q, d = tokenized(query), tokenized(doc)
                train.append(Pair(q, d))
                train.append(Pair(q, d + tuple(reversed(q))))
                train.append(Pair(q[:max(1, (len(q)+1)//2)], d))
    for line in (ROOT / 'training' / 'topics_dev.tsv').read_text(encoding='utf-8').splitlines():
        if line.strip() and not line.startswith('#'):
            query, passage = line.split('\t', 1)
            dev.append(Pair(tokens(query), tokens(passage)))
    test = [Pair(tokenized(query), tokenized(doc)) for query, doc in fixed_benchmark] if include_test else []
    return Corpus(list(dict.fromkeys(train)), dev, test,
                  {'name': 'Original yddgraph topic examples', 'files': ['training/topics.tsv', 'training/topics_dev.tsv']})


LOADERS = {'wordnet': wordnet, 'squad': squad, 'qasc': qasc, 'paws': paws, 'topics': topics}
