"""Sample actual Minecraft frames from the publisher's MIT BASALT dataset."""

import io
import json
import math
import re
import threading
import urllib.request
import zipfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

import cv2

from vision_data import Example, USER_AGENT, atomic_bytes, get, order_key, sha256, split_for


RECORD = 'https://zenodo.org/records/8021960'
VIDEOS = RECORD + '/files/agent_videos.zip?download=1'
VIDEO_ARCHIVE_SIZE = 12066462062
VIDEO_ARCHIVE_MD5 = 'ba9b35c71f33fdd761d075dfc640e6b0'
ANSWERS = RECORD + '/files/code_data_images.zip?download=1'
ANSWERS_SHA256 = 'febb8908d6e4f936f2d6744ca450339fdc309ecdcdce5b9d052637e49c01e557'
LICENSE = 'https://opensource.org/license/mit/'
TASKS = {'BuildVillageHouse': 'build a village house', 'CreateVillageAnimalPen': 'create a village animal pen',
         'FindCave': 'find a cave', 'MakeWaterfall': 'make a waterfall'}
XBOX_LICENSE = 'https://creativecommons.org/licenses/by/3.0/'
VISUAL_LABELS = Path(__file__).with_name('vision_basalt_labels.json')
XBOX_SCREENS = (
    ('minecraft-nether.png', 'c/cd/Screenshot_from_the_Minecraft_Nether.png',
     '2f9f032c64d8814de91fea2556ca471d1cef1459d36b8b522db6bca83f7ad167', 'Nether'),
    ('minecraft-end.png', '0/0f/Screenshot_from_the_Minecraft_End.png',
     '5b9e75e6c19803b8b70250f3c4b1686d3a7d56e0b58ccce476843a50e97b8ffa', 'End'),
)


def collect_xbox(cache, consume):
    """Only frames with individually reviewed Commons licenses from the rights-holder video."""
    files = []
    for filename, location, digest, label in XBOX_SCREENS:
        url = 'https://upload.wikimedia.org/wikipedia/commons/' + location
        attribution = 'https://commons.wikimedia.org/wiki/File:' + location.split('/')[-1]
        path = cache / filename
        image = path.read_bytes() if path.exists() else get(url, timeout=30)
        if sha256(image) != digest:
            raise ValueError(f'Unexpected image digest for {filename}.')
        if not path.exists():
            atomic_bytes(path, image)
        consume(Example('minecraft', 'xbox-' + label.lower(), 'minecraft:xbox:T1Ua2SVUhYw',
                        ['Minecraft gameplay', label, 'Minecraft dimension'],
                        [f'A gameplay screenshot from the {label} dimension in Minecraft'],
                        'CC BY 3.0', XBOX_LICENSE, 'Xbox México', attribution, image, url,
                        {'videoId': 'T1Ua2SVUhYw', 'licenseReview': 'Wikimedia Commons reviewed source license'}))
        files.append({'url': attribution, 'sha256': digest, 'license': XBOX_LICENSE, 'author': 'Xbox México'})
    return files


class RemoteZip:
    """Expose a release ZIP to zipfile by fetching only bounded HTTP ranges."""

    def __init__(self):
        self.position = 0
        self.window_start = 0
        self.window = b''

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        start = {0: 0, 1: self.position, 2: VIDEO_ARCHIVE_SIZE}[whence]
        self.position = start + offset
        if self.position < 0:
            raise ValueError('Negative ZIP offset.')
        return self.position

    def read(self, count=-1):
        low = self.position
        high = VIDEO_ARCHIVE_SIZE if count < 0 else min(low + count, VIDEO_ARCHIVE_SIZE)
        if high <= low:
            return b''
        if low >= self.window_start and high <= self.window_start + len(self.window):
            self.position = high
            return self.window[low - self.window_start:high - self.window_start]
        if high - low > 64 * 1024 * 1024:
            raise ValueError('Refusing an unbounded read of the video archive.')
        fetch_high = min(max(high, low + 65_536), VIDEO_ARCHIVE_SIZE)
        request = urllib.request.Request(VIDEOS, headers={'User-Agent': USER_AGENT,
                                                          'Range': f'bytes={low}-{fetch_high - 1}'})
        expected = f'bytes {low}-{fetch_high - 1}/{VIDEO_ARCHIVE_SIZE}'
        with urllib.request.urlopen(request, timeout=45) as response:
            if response.status != 206 or response.headers.get('Content-Range') != expected:
                raise ValueError('The server did not honor the exact archive byte range.')
            window = response.read()
        if len(window) != fetch_high - low:
            raise ValueError('Incomplete video archive byte range.')
        self.window_start, self.window = low, window
        self.position = high
        return window[:high - low]

    def seekable(self):
        return True


def voted_episodes(cache):
    path = cache / 'basalt-code-data-images.zip'
    payload = path.read_bytes() if path.exists() else get(ANSWERS, timeout=60)
    if sha256(payload) != ANSWERS_SHA256:
        raise ValueError('Unexpected BASALT annotation archive digest.')
    if not path.exists():
        atomic_bytes(path, payload)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        rows = json.loads(archive.read('code_data_images/human_answers.json'))
    scores = defaultdict(list)
    for row in rows:
        for episode in row['episodes']:
            winning = row['result']['ranks'][0] == episode['hash']
            value = .5 if row['result']['is_draw'] else float(winning)
            scores[(episode['agent_name'].lower(), episode['task'], int(episode['seed']))].append(value)
    return scores


def ordered_videos(scores, seed):
    world = defaultdict(list)
    with zipfile.ZipFile(RemoteZip()) as archive:
        for member in archive.infolist():
            parts = PurePosixPath(member.filename).parts
            if len(parts) != 4 or parts[2] not in TASKS or not 0 < member.file_size <= 42_000_000:
                continue
            match = re.fullmatch(r'seed_(\d+)\.mp4', parts[3])
            if not match:
                continue
            agent, task, world_seed = parts[1], parts[2], int(match[1])
            votes = scores[agent.lower(), task, world_seed]
            if not votes:
                continue
            win_score = (sum(votes) + 1) / (len(votes) + 2)
            world[(task, world_seed)].append((win_score, member.filename, agent, task, world_seed))
    by_task = {task: sorted([key for key in world if key[0] == task], key=lambda key: order_key(repr(key), seed))
               for task in TASKS}
    for choices in world.values():
        choices.sort(key=lambda row: (-row[0], order_key(row[1], seed)))
    for rank in range(max(map(len, world.values()), default=0)):
        for world_index in range(max(map(len, by_task.values()), default=0)):
            for task in TASKS:
                keys = by_task[task]
                if world_index < len(keys) and rank < len(world[keys[world_index]]):
                    yield world[keys[world_index]][rank]


def capture(path, video, task, world_seed, agent):
    frames = []
    stream = cv2.VideoCapture(str(path))
    try:
        count = int(stream.get(cv2.CAP_PROP_FRAME_COUNT))
        if count < 30:
            return frames
        video_digest = sha256(path.read_bytes())
        clip_id = sha256(video.encode())[:14]
        # Sample multiple instants from independently partitioned task/world groups.
        for fraction in (.30, .52, .74, .91):
            index = min(count - 1, math.floor(count * fraction))
            stream.set(cv2.CAP_PROP_POS_FRAMES, index)
            found, frame = stream.read()
            if not found or frame.std() < 11:
                continue
            good, image = cv2.imencode('.png', frame)
            if not good:
                continue
            label = TASKS[task]
            frames.append(Example('minecraft', f'basalt-{clip_id}-{index}', f'minecraft:basalt:{world_seed}',
                                  ['Minecraft gameplay', label], [f'Minecraft gameplay from the task to {label}'],
                                  'MIT (BASALT dataset release)', LICENSE, 'MineRL BASALT team', RECORD,
                                  image.tobytes(), VIDEOS,
                                  {'task': task, 'worldSeed': world_seed, 'publishedAgent': agent,
                                   'archiveMember': video, 'videoSha256': video_digest, 'frameIndex': index,
                                   'labelScope': 'episode task, not an assertion that the goal is visible'}))
    finally:
        stream.release()
    return frames


def collect_basalt(cache, count, workers, seed, consume):
    annotation_bytes = VISUAL_LABELS.read_bytes()
    annotations = json.loads(annotation_bytes)
    scores = voted_episodes(cache)
    videos = ordered_videos(scores, seed)
    thread = threading.local()

    def get_frames(row):
        _, video, agent, task, world_seed = row
        path = cache / 'raw' / 'basalt' / (sha256(video.encode()) + '.mp4')
        try:
            if not path.exists():
                if not hasattr(thread, 'archive'):
                    thread.archive = zipfile.ZipFile(RemoteZip())
                atomic_bytes(path, thread.archive.read(video))
            return capture(path, video, task, world_seed, agent)
        except (OSError, ValueError, zipfile.BadZipFile) as error:
            return error

    accepted = failures = annotated = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        while accepted < count:
            batch = [item for _, item in zip(range(workers), videos)]
            if not batch:
                break
            for result in pool.map(get_frames, batch):
                if isinstance(result, Exception):
                    failures += 1
                    print(f'BASALT episode skipped: {result}', flush=True)
                    continue
                for example in result:
                    annotation = annotations.get(example.source_id)
                    visual = annotation is not None and split_for(example.group, seed) == 'train'
                    if visual:
                        example.metadata.update({
                            'originalEpisodeLabels': example.labels,
                            'originalEpisodeCaptions': example.captions,
                            'visualAnnotation': 'Visually reviewed scene; labels describe visible content.',
                        })
                        example.labels = ['Minecraft gameplay', *annotation['labels']]
                        example.captions = [annotation['caption']]
                    if consume(example):
                        accepted += 1
                        annotated += visual
                    if accepted == count:
                        break
                if accepted == count:
                    break
            print(f'Minecraft BASALT {accepted}/{count}', flush=True)
    return {'dataset': RECORD, 'license': LICENSE, 'author': 'MineRL BASALT team', 'accepted': accepted,
            'downloadFailures': failures, 'labelScope': 'episode tasks and visually reviewed training frames',
            'splitUnit': 'world seed',
            'visualAnnotations': {'path': 'training/' + VISUAL_LABELS.name,
                                  'sha256': sha256(annotation_bytes), 'matchedTrainingFrames': annotated},
            'sourceArchive': {'url': VIDEOS, 'publishedMd5': VIDEO_ARCHIVE_MD5, 'bytes': VIDEO_ARCHIVE_SIZE},
            'humanJudgments': {'url': ANSWERS, 'sha256': ANSWERS_SHA256},
            'upstreamGameTerms': 'https://www.minecraft.net/en-us/usage-guidelines'}
