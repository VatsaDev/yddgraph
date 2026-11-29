"""Pinned public fantasy and game-documentation retrieval pairs."""

import gzip
import hashlib
import json
import re
import shutil
import tarfile
import urllib.request
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from tempfile import NamedTemporaryFile

from retrieval_data import Corpus, Pair, tokens


CC_BY_4 = 'https://creativecommons.org/licenses/by/4.0/'
CC_BY_3 = 'https://creativecommons.org/licenses/by/3.0/'
CC_BY_SA_3 = 'https://creativecommons.org/licenses/by-sa/3.0/'
LOCAL_FORMAT = 'sections-v1'


@dataclass(frozen=True, slots=True)
class PublicSource:
    key: str
    name: str
    homepage: str
    license: str
    credit: str
    filename: str
    download: str
    sha256: str


SRD = PublicSource(
    'srd', 'System Reference Document 5.2.1', 'https://www.dndbeyond.com/srd', CC_BY_4,
    'This work includes material from the System Reference Document 5.2.1 (“SRD 5.2.1”) by Wizards of the Coast LLC, '
    'available at https://www.dndbeyond.com/srd.',
    'dnd-srd-5.2.1.pdf', 'https://media.dndbeyond.com/compendium-images/srd/5.2/SRD_CC_v5.2.1.pdf',
    '8974902d109d6e63672d7c490bde9ccf052410503d9cfa768237154fbc5e3d87',
)
LUANTI = PublicSource(
    'luanti', 'Luanti Documentation', 'https://docs.luanti.org/', CC_BY_SA_3,
    'Minetest and Luanti authors and contributors',
    'luanti-docs-db0305a.tar.gz',
    'https://codeload.github.com/luanti-org/docs.luanti.org/tar.gz/db0305a529a93d0e1b5cbbc4626b44090257ffec',
    '48a4eed55a7e655b3963df2b34b7696f27e9ce49e1a92a15f3b636f921f38521',
)
GODOT = PublicSource(
    'godot', 'Godot Engine 4.5 Documentation', 'https://docs.godotengine.org/en/4.5/', CC_BY_3,
    'Juan Linietsky, Ariel Manzur and the Godot Engine community',
    'godot-docs-33e08e1.tar.gz',
    'https://codeload.github.com/godotengine/godot-docs/tar.gz/33e08e14c517541fac3d9069e82fb3ee2fc99a10',
    '52d4559d6aec4e36fe89a780f203a753df44d91703674d818d06775d4a6e1078',
)


def checksum(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def fetch(cache, source):
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / source.filename
    if not path.exists():
        with NamedTemporaryFile(dir=cache, suffix='.part', delete=False) as pending:
            partial = Path(pending.name)
        try:
            with urllib.request.urlopen(source.download, timeout=90) as response, partial.open('wb') as stream:
                shutil.copyfileobj(response, stream)
            if checksum(partial) != source.sha256:
                raise ValueError(f'Downloaded source digest mismatch for {source.name}')
            partial.replace(path)
        finally:
            partial.unlink(missing_ok=True)
    if checksum(path) != source.sha256:
        raise ValueError(f'Cached source digest mismatch for {source.name}')
    return path


def sections(cache, source, parse):
    archive = fetch(cache, source)
    target = cache / f'{source.key}-{source.sha256[:12]}-{LOCAL_FORMAT}.json.gz'
    if target.is_file():
        with gzip.open(target, 'rt', encoding='utf-8') as stream:
            return json.load(stream)
    result = list(parse(archive))
    if not result:
        raise ValueError(f'No usable headings extracted from {source.name}')
    with NamedTemporaryFile(dir=cache, suffix='.part', delete=False) as pending:
        partial = Path(pending.name)
    try:
        with gzip.open(partial, 'wt', encoding='utf-8') as stream:
            json.dump(result, stream, ensure_ascii=False, separators=(',', ':'))
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)
    return result


def clean(text):
    text = re.sub(r':\w+:`([^`<>]+?)\s*<[^`]+>`', r'\1', text)
    text = re.sub(r':\w+:`([^`]+)`', r'\1', text)
    text = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', text)
    text = re.sub(r'`([^`<>]+?)\s*<[^`]+>`_', r'\1', text)
    text = re.sub(r'https?://\S+|{{[<%].*?[%>]}}|<[^>]+>|``?', ' ', text)
    return ' '.join(text.replace('\u00ad', '').split())


def archive_pages(path, include):
    with tarfile.open(path, mode='r|gz') as archive:
        for member in archive:
            if not member.isfile():
                continue
            relative = PurePosixPath(*PurePosixPath(member.name).parts[1:])
            if include(relative):
                yield relative, archive.extractfile(member).read().decode('utf-8-sig')


def emit_sections(page, title, pieces):
    for section, body in pieces:
        section_title = clean(section.strip(' \t#*'))
        section_body = clean(' '.join(body))
        if len(tokens(section_body)) >= 12:
            heading = (f'{title} {section_title}' if section_title != title and len(tokens(section_title)) <= 2
                       else section_title)
            yield page, heading, section_body


def luanti_sections(path):
    def include(path):
        return (len(path.parts) > 2 and path.parts[0] == 'content' and path.suffix == '.md' and
                path.parts[1] in {'for-players', 'for-creators', 'about'} and
                path.stem not in {'changelog', 'contributing', 'contributing-to-docs', 'licensing'})

    for page, markup in archive_pages(path, include):
        front = re.match(r'^---\s*\n(.*?)\n---\s*\n', markup, flags=re.S)
        title_match = re.search(r'^title:\s*(.+)$', front[1], flags=re.M) if front else None
        title = clean(title_match[1].strip('\"\'')) if title_match else page.stem.replace('-', ' ').title()
        body = markup[front.end():] if front else markup
        body = re.sub(r'```.*?```|<!--.*?-->', '\n', body, flags=re.S)
        parts = re.split(r'^#{1,5}\s+([^\n]+)\n', body, flags=re.M)
        pieces = [(title, [parts[0]])]
        pieces.extend((parts[index], [parts[index+1]]) for index in range(1, len(parts), 2))
        yield from emit_sections(page.as_posix(), title, pieces)


def godot_sections(path):
    def include(path):
        return (len(path.parts) > 1 and path.parts[0] in {'tutorials', 'getting_started'} and path.suffix == '.rst'
                and path.stem not in {'index', 'community', 'tutorials_and_resources'})

    for page, markup in archive_pages(path, include):
        lines = markup.splitlines()
        title = page.stem.replace('_', ' ').title()
        headings = []
        for index, line in enumerate(lines[1:], 1):
            previous = lines[index - 1].strip()
            if (re.fullmatch(r'([\-=~^"`])\1{2,}', line) and previous and not previous.startswith('..')
                and not re.fullmatch(r'[-=~^"`]+', previous) and not lines[index - 1].startswith((' ', '\t'))):
                headings.append((index - 1, clean(previous)))
        if headings:
            title = headings[0][1]
        else:
            headings = [(-2, title)]
        pieces = []
        for offset, (index, heading) in enumerate(headings):
            end = headings[offset+1][0] if offset + 1 < len(headings) else len(lines)
            body = [line.strip() for line in lines[index+2:end] if line and not line[0].isspace()
                    and not line.startswith(('..', ':', '|', '+---')) and not re.fullmatch(r'[-=~^"`]+', line)]
            pieces.append((heading, body))
        yield from emit_sections(page.as_posix(), title, pieces)


def srd_sections(path):
    import fitz

    with fitz.open(path) as pdf:
        pages, physical = {}, []
        for index, page in enumerate(pdf):
            page_no = index + 1
            if page_no < 5:
                continue
            rows = []
            for block in page.get_text('dict', flags=fitz.TEXTFLAGS_DICT & ~fitz.TEXT_PRESERVE_IMAGES)['blocks']:
                for line in block.get('lines', []):
                    x, y, _, _ = line['bbox']
                    plain = clean(''.join(span['text'] for span in line['spans']))
                    if plain and y < page.rect.height - 28 and not plain.startswith('System Reference Document 5.2.1'):
                        col = x >= page.rect.width / 2
                        rows.append((col, round(y, 1), x, plain))
            start = len(physical)
            physical.extend(line for _, _, _, line in sorted(rows))
            pages[page_no] = (start, len(physical))

        entries, cursor, ancestors = [], 0, {}
        for level, title, page_no in pdf.get_toc():
            if page_no not in pages:
                continue
            start, end = pages[page_no]
            head = tokens(title)
            ancestors[level] = title
            for child in range(level+1, 8):
                ancestors.pop(child, None)
            match = next((index for index in range(max(start, cursor), end)
                          if tokens(physical[index]) == head or
                          (index + 1 < end and tokens(f'{physical[index]} {physical[index+1]}') == head)), None)
            if match is None:
                continue
            after = match + (1 if tokens(physical[match]) == head else 2)
            parent = ancestors.get(level - 1, '')
            group = ' / '.join(filter(None, (ancestors.get(2), parent, title)))
            heading = f'{parent} {title}' if parent and len(head) <= 1 and len(tokens(parent)) <= 12 else title
            entries.append((group, heading, match, after))
            cursor = after

        for index, (group, heading, _, after) in enumerate(entries):
            end = entries[index+1][2] if index + 1 < len(entries) else len(physical)
            body = clean(' '.join(physical[after:end]))
            if len(tokens(body)) >= 12:
                yield group, heading, body


def assign(group, source_key):
    digest = hashlib.sha256(f'{source_key}\x1f{group}'.encode('utf-8')).digest()
    bucket = int.from_bytes(digest[:4], 'little') % 10
    return 'dev' if bucket == 8 else 'test' if bucket == 9 else 'train'


def pairs_from_sections(rows, key, include_train, include_test):
    subsets = {'train': [], 'dev': [], 'test': []}
    groups = defaultdict(set)
    owners = {}
    seen = set()

    def add(split, group, query, document):
        # Identical documents cannot appear in training and held-out galleries.
        pair_id = (query, document)
        if len(query) < 1 or len(document) < 9 or pair_id in seen or owners.setdefault(document, split) != split:
            return
        seen.add(pair_id)
        groups[split].add(group)
        if split == 'dev' or (split == 'train' and include_train) or (split == 'test' and include_test):
            subsets[split].append(Pair(query, document))

    for group, title, text in rows:
        split = assign(group, key)
        query = tokens(title)[:20]
        passage = tokens(text)
        add(split, group, query, passage[:56])
        if split == 'train':
            for start in range(48, min(len(passage), 192), 48):
                add(split, group, query, passage[start:start+56])
            sentences = re.split(r'(?<=[.!?])\s+', text, maxsplit=1)
            if len(sentences) == 2:
                description = tokens(sentences[0])[:18]
                remainder = tokens(sentences[1])[:52]
                if len(description) >= 5 and len(remainder) >= 9:
                    add(split, group, description, (query + remainder)[:56])

    return subsets, {split: len(group_ids) for split, group_ids in groups.items()}


def load(cache, source, parser, include_train, include_test):
    rows = sections(cache, source, parser)
    pairs, groups = pairs_from_sections(rows, source.key, include_train, include_test)
    provenance = {'name': source.name, 'url': source.homepage, 'license': source.license, 'credit': source.credit,
                  'files': [{'url': source.download, 'sha256': source.sha256}], 'sourceSections': len(rows),
                  'splitGroups': groups}
    return Corpus(pairs['train'], pairs['dev'], pairs['test'], provenance)


def srd(cache, include_train, include_test):
    return load(cache, SRD, srd_sections, include_train, include_test)


def luanti(cache, include_train, include_test):
    return load(cache, LUANTI, luanti_sections, include_train, include_test)


def godot(cache, include_train, include_test):
    return load(cache, GODOT, godot_sections, include_train, include_test)


GAME_LOADERS = {'srd': srd, 'luanti': luanti, 'godot': godot}
