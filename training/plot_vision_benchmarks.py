"""Add the v7 image-search trials and real browser timings to the benchmark figure."""

import argparse
from io import BytesIO
import json
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.ticker import FixedLocator, FuncFormatter
from PIL import Image


PALETTE = ('#087d99', '#04692b', '#9d405c')
BACKGROUND = '#f9fafc'
INK = '#17233a'
MUTED = '#505d72'


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def style(axis, ticks):
    axis.set_axisbelow(True)
    axis.grid(axis='y', color='#dfe5ed', linewidth=.8)
    axis.set_facecolor(BACKGROUND)
    axis.tick_params(colors=MUTED, labelsize=9, length=0, pad=6)
    for name in ('top', 'right'):
        axis.spines[name].set_visible(False)
    for name in ('bottom', 'left'):
        axis.spines[name].set_color('#dfe5ed')
    if ticks:
        axis.set_xscale('log', base=2)
        axis.xaxis.set_major_locator(FixedLocator(ticks))
        axis.xaxis.set_major_formatter(FuncFormatter(lambda x, _p: f'{x:,.0f}'))
    axis.title.set_color(INK)


def render(runs, timing):
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'text.color': INK, 'axes.labelcolor': MUTED})
    fig = plt.figure(figsize=(15.2, 8.5), facecolor=BACKGROUND)
    left = fig.add_axes([.070, .135, .415, .66])
    index = fig.add_axes([.594, .538, .365, .252])
    warm = fig.add_axes([.594, .135, .365, .248])
    fig.text(.070, .950, 'v7 visual search', fontsize=27, fontweight='bold', va='top')
    adapter = timing.get('adapter') or timing.get('gpu') or {}
    machine = (' · ' + adapter['architecture']) if adapter.get('architecture') else ''
    fig.text(.072, .893, 'TinyCLIP image and text towers  /  Chromium' + machine,
             fontsize=11, color=MUTED, va='top')
    fig.text(.070, .840, 'Visual adapter training loss', fontsize=15, fontweight='bold')
    fig.text(.594, .840, 'Indexing new images', fontsize=15, fontweight='bold')
    fig.text(.594, .430, 'Searching an indexed catalog', fontsize=15, fontweight='bold')
    separator = plt.Line2D([.534, .534], [.112, .845], transform=fig.transFigure, color='#dfe5ed')
    fig.add_artist(separator)
    for run, color in zip(runs, PALETTE):
        rows = read(run)
        model = rows['training']
        dims = 'Image + text' if model['variant'] == 'dual' else 'Image'
        label = f'{dims} · rank {model["rank"]} · LR {model["learningRate"]:g}'
        left.plot([row['step'] for row in rows['checkpoints']], [row['loss'] for row in rows['checkpoints']],
                  color=color, marker='o', markersize=4, linewidth=1.9, label=label)
    style(left, None)
    left.set_xlabel('Optimizer step', labelpad=9)
    left.set_ylabel('Mean contrastive loss', labelpad=9)
    left.legend(frameon=False, loc='upper right', fontsize=9)

    successful = [row for row in timing['backends'] if not row.get('error') and row['sizes']]
    if not successful:
        raise ValueError('No completed browser measurements to plot.')
    ticks = sorted({sample['candidates'] for row in successful for sample in row['sizes']})
    for row in successful:
        samples = row['sizes']
        label = 'WebGPU images' if row['actual']['image'] == 'webgpu' else 'CPU images'
        color = PALETTE[1] if row['actual']['image'] == 'webgpu' else PALETTE[2]
        positions = [point['candidates'] for point in samples]
        index.plot(positions, [point['cold']['indexPhaseMs'] for point in samples], color=color,
                   marker='o', linewidth=1.9, label=label)
        warm.plot(positions, [point['warmText']['medianMs'] for point in samples], color=color,
                  marker='o', linewidth=1.9, label=f'{label} · new query')
        warm.plot(positions, [point['repeatText']['medianMs'] for point in samples], color=color,
                  marker='s', linestyle='--', linewidth=1.5, label=f'{label} · repeat')
    for axis in (index, warm):
        style(axis, ticks)
        axis.set_xlabel('Images in catalog (powers of four)', labelpad=6)
        axis.set_ylabel('Elapsed ms', labelpad=7)
        axis.legend(frameon=False, loc='upper left', fontsize=8)
        axis.set_ylim(bottom=0)
    warm.set_ylabel('Median ms', labelpad=7)
    warm.set_ylim(top=max(point['warmText']['medianMs'] for row in successful for point in row['sizes']) * 1.65)
    fig.text(.070, .051, 'Loss uses frozen public training embeddings. Image and text adapter objectives share the same training pairs.',
             color=MUTED, fontsize=8.2)
    fig.text(.594, .051, 'Indexing includes decode, embedding, and first-use setup. Warm timing includes the worker round-trip.',
             color=MUTED, fontsize=8.2)

    with BytesIO() as buffer:
        fig.savefig(buffer, format='png', dpi=170)
        buffer.seek(0)
        with Image.open(buffer) as rendered:
            panel = rendered.convert('RGB')
    plt.close(fig)
    return panel


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=Path, nargs=3, required=True)
    parser.add_argument('--timings', type=Path, required=True)
    parser.add_argument('--text-history', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    image = render(args.runs, read(args.timings))
    if args.text_history:
        with Image.open(args.text_history) as text:
            if text.width != image.width:
                raise ValueError('Use the original full-width text benchmark figure.')
            combined = Image.new('RGB', (text.width, text.height + image.height), BACKGROUND)
            combined.paste(text.convert('RGB'), (0, 0))
            combined.paste(image, (0, text.height))
        image = combined
    args.output.parent.mkdir(parents=True, exist_ok=True)
    pending = args.output.with_name(args.output.stem + '.pending.png')
    image.save(pending)
    pending.replace(args.output)
    print(f'Wrote {args.output} ({image.width}×{image.height})', flush=True)


if __name__ == '__main__':
    main()
