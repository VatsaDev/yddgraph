"""Render a single yddgraph training and performance comparison PNG."""
import argparse
import json
import math
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
from matplotlib.ticker import FuncFormatter, MaxNLocator


VERSIONS = {
    'v4': ('v4 baseline', '#646b7c', 'o'),
    'reference': ('Reference', '#3974a6', 'o'),
    'low-lr': ('Low LR', '#178678', 's'),
    'high-lr': ('High LR', '#bb6129', '^'),
    'strong-anchor': ('Strong anchor', '#8551a3', 'D'),
    'topic-blend': ('Topic blend', '#9d405c', 'v'),
    'high-decay': ('High decay', '#838132', 'P'),
    'warm-balanced': ('Warm balanced', '#193a85', 'h'),
    'warm-domain': ('Warm domain', '#d13c27', 'X'),
}

# The prior v4 trainer emitted these measured 50-step means to its console.
HISTORIC_V4 = [(250, 1.9275), (500, 1.9227), (750, 1.8163), (1000, 1.7815), (1100, 1.8300)]
FINALISTS = {'warm-balanced', 'warm-domain'}
INK = '#17233a'
MUTED = '#505d72'
GRID = '#dfe5ed'
BACKGROUND = '#f9fafc'


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def load_loss(directory):
    curves = {'v4': HISTORIC_V4}
    for key in tuple(VERSIONS)[1:]:
        path = directory / f'{key}.metrics.json'
        if not path.exists():
            continue
        rows = load_json(path).get('checkpoints', [])
        if not rows:
            continue
        points = [(int(row['step']), float(row['loss'])) for row in rows]
        if not points or any(not math.isfinite(loss) for _, loss in points):
            raise ValueError(f'No finite actual training checkpoints for {key}')
        if any(a[0] >= b[0] for a, b in zip(points, points[1:])):
            raise ValueError(f'Checkpoint steps are not strictly ordered for {key}')
        curves[key] = points
    return curves


def timing_value(row):
    value = float(row['medianMs'])
    if not math.isfinite(value) or value < 0:
        raise ValueError(f'Invalid timing value {value}')
    return value


def load_timings(path):
    data = load_json(path) if path and path.exists() else {}
    ranked, embedded = {}, {}
    for model in data.get('models', []):
        key = model['id']
        if key not in VERSIONS:
            continue
        if key in ranked or key in embedded:
            raise ValueError(f'Duplicate times for {key}')
        rank = sorted((int(row['nodes']), timing_value(row)) for row in model.get('ranking', []))
        if any(count <= 0 for count, _ in rank):
            raise ValueError(f'Invalid node count for {key}')
        if rank:
            ranked[key] = rank
        embedding = model.get('singleEmbedding')
        if embedding:
            nodes = int(embedding['nodes'])
            if nodes != 1:
                raise ValueError(f'Invalid single-embedding node count for {key}')
            embedded[key] = (nodes, timing_value(embedding))
    if len({nodes for nodes, _ in embedded.values()}) > 1:
        raise ValueError('The embedding benchmark used different node counts across model versions')
    return data, ranked, embedded

def style_axes(axis, grid_axis='y'):
    axis.set_axisbelow(True)
    axis.grid(axis=grid_axis, color=GRID, linewidth=.8)
    axis.tick_params(axis='both', colors=MUTED, labelsize=9, length=0, pad=7)
    for name in ('top', 'right'):
        axis.spines[name].set_visible(False)
    for name in ('bottom', 'left'):
        axis.spines[name].set_color(GRID)
    axis.xaxis.label.set_color(MUTED)
    axis.yaxis.label.set_color(MUTED)


def curve(axis, values, key, compact=False):
    _, color, marker = VERSIONS[key]
    x, y = zip(*values)
    width = 2.4 if key in FINALISTS else 1.65
    axis.plot(x, y, color=color, linewidth=width, marker=marker,
              markersize=(3.1 if compact else 4.4) if key not in FINALISTS else (4.3 if compact else 5.6),
              linestyle='--' if key == 'v4' else '-',
              alpha=1 if key in FINALISTS or key == 'v4' else .83,
              zorder=4 if key in FINALISTS else 3)


def fmt_ms(value, _position=None):
    if value != 0 and abs(value) < 1:
        return f'{value:.2f}'.rstrip('0').rstrip('.')
    if value < 10 and not value.is_integer():
        return f'{value:.1f}'
    return f'{value:,.0f}'


def bar_number(value):
    if value < 10:
        return f'{value:.2f}'
    if value < 100:
        return f'{value:.1f}'
    return f'{value:,.0f}'


def render(loss, timing, ranking, embedding, output):
    plt.rcParams.update({
        'font.family': ['DejaVu Sans'],
        'text.color': INK,
        'axes.labelsize': 10,
        'axes.facecolor': BACKGROUND,
        'figure.facecolor': BACKGROUND,
        'savefig.facecolor': BACKGROUND,
        'figure.dpi': 170,
    })
    figure = plt.figure(figsize=(15.2, 9.2))
    loss_ax = figure.add_axes([.070, .124, .413, .615])
    rank_ax = figure.add_axes([.594, .567, .365, .260])
    embed_ax = figure.add_axes([.642, .124, .316, .346])

    figure.text(.070, .952, 'Search model benchmarks', fontsize=27, fontweight='bold', va='top')
    adapter = timing.get('adapter') or {}
    subtitle = 'yddgraph  /  training traces and browser timings'
    if timing.get('backend') == 'webgpu':
        subtitle = 'yddgraph  /  Chromium WebGPU'
        if adapter.get('vendor') == 'intel' and adapter.get('architecture') == 'gen-12lp':
            subtitle += '  ·  Intel Gen12LP'
        elif adapter.get('description'):
            subtitle += f'  ·  {adapter["description"]}'
    figure.text(.072, .901, subtitle, fontsize=11, color=MUTED, va='top')
    figure.add_artist(Line2D([.533, .533], [.076, .860], color=GRID, linewidth=1, transform=figure.transFigure))
    figure.text(.070, .853, 'Training loss', fontsize=16, fontweight='bold', va='bottom')
    figure.text(.594, .853, 'Inference latency', fontsize=16, fontweight='bold', va='bottom')
    figure.text(.594, .490, 'Embedding time', fontsize=16, fontweight='bold', va='bottom')

    legend = [Line2D([0], [0], color=color, marker=marker, markersize=4.4,
                     linewidth=2.1 if key in FINALISTS else 1.5, linestyle='--' if key == 'v4' else '-', label=label)
              for key, (label, color, marker) in VERSIONS.items()]
    figure.legend(handles=legend, ncol=3, frameon=False, loc='upper left', bbox_to_anchor=(.068, .838),
                  columnspacing=1.25, fontsize=9, labelcolor=INK, handlelength=2.1, borderpad=.1, labelspacing=.65)
    for key in VERSIONS:
        if key in loss:
            curve(loss_ax, loss[key], key)
        if key in ranking:
            curve(rank_ax, ranking[key], key, compact=True)

    style_axes(loss_ax)
    loss_ax.set_xlabel('Optimizer step', labelpad=10)
    loss_ax.set_ylabel('Reported loss', labelpad=10)
    loss_ax.set_xlim(0, max(step for points in loss.values() for step, _ in points) * 1.035)
    loss_ax.xaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    loss_ax.xaxis.set_major_formatter(FuncFormatter(lambda x, _p: f'{x:,.0f}'))
    loss_ax.yaxis.set_major_locator(MaxNLocator(nbins=6))
    loss_ax.margins(y=.12)

    style_axes(rank_ax)
    if ranking:
        nodes = sorted({count for series in ranking.values() for count, _ in series})
        rank_ax.set_xscale('log', base=2)
        rank_ax.set_xticks(nodes)
        rank_ax.xaxis.set_major_formatter(FuncFormatter(lambda x, _p: f'{x:,.0f}'))
        rank_ax.tick_params(axis='x', labelsize=8)
        rank_ax.set_xlim(nodes[0] / 1.18, nodes[-1] * 1.18)
        rank_ax.set_xlabel('Nodes searched (log₂ scale)', labelpad=6)
        rank_ax.set_ylabel('Median ms', labelpad=7)
        times = [ms for series in ranking.values() for _, ms in series]
        if min(times) > 0 and max(times) / min(times) > 85:
            rank_ax.set_yscale('log')
            rank_ax.yaxis.set_major_formatter(FuncFormatter(lambda value, pos: fmt_ms(float(value), pos)))
            rank_ax.set_ylabel('Median ms (log scale)', labelpad=7)
        else:
            rank_ax.set_ylim(0, max(times) * 1.13 or 1)
            rank_ax.yaxis.set_major_locator(MaxNLocator(nbins=5))
            rank_ax.yaxis.set_major_formatter(FuncFormatter(lambda value, pos: fmt_ms(float(value), pos)))
    else:
        rank_ax.set_xticks([])
        rank_ax.set_yticks([])
        rank_ax.text(.5, .55, 'Browser measurements pending', va='center', ha='center', color=MUTED,
                     transform=rank_ax.transAxes, fontsize=11)

    labels = [VERSIONS[key][0] for key in VERSIONS]
    colors = [VERSIONS[key][1] for key in VERSIONS]
    bars = embed_ax.barh(range(len(labels)), [embedding.get(key, (0, 0))[1] for key in VERSIONS],
                         height=.64, color=colors)
    embed_ax.invert_yaxis()
    style_axes(embed_ax, 'x')
    embed_ax.set_yticks(range(len(labels)), labels=labels)
    embed_ax.tick_params(axis='y', labelsize=8.5)
    embed_ax.spines['left'].set_visible(False)
    embed_ax.xaxis.set_major_locator(MaxNLocator(nbins=5))
    embed_ax.xaxis.set_major_formatter(FuncFormatter(lambda value, pos: fmt_ms(float(value), pos)))
    max_embed = max(bar.get_width() for bar in bars)
    embed_ax.set_xlim(0, max_embed * 1.25 or 1)
    if not embedding:
        embed_ax.set_xticks([])
    for key, bar in zip(VERSIONS, bars):
        label = bar_number(bar.get_width()) if key in embedding else 'pending'
        embed_ax.text(bar.get_width() + (max_embed * .018 or .018), bar.get_y() + bar.get_height() / 2,
                      label, color=INK if key in embedding else MUTED, va='center', fontsize=9)
    if embedding:
        embed_ax.set_xlabel('Median ms per embedding (1 node)', labelpad=8)

    figure.text(.070, .051, 'Loss uses logged 50-step means. Training objectives and data mixes vary by run.',
                color=MUTED, fontsize=8.2, va='center')
    conditions = timing.get('conditions') or {}
    note = timing.get('caption') or timing.get('notes')
    if isinstance(note, list):
        note = '  '.join(note)
    if not note and ranking:
        observed = {row.get('backend') or model.get('backend')
                    for model in timing.get('models', []) for row in model.get('ranking', [])}
        observed.discard(None)
        if len(observed) > 1:
            backend = 'Mixed-backend'
        elif next(iter(observed), timing.get('backend')) == 'webgpu':
            backend = 'WebGPU'
        else:
            backend = 'CPU'
        rank_reps = conditions.get('rankingReps')
        embed_reps = conditions.get('embeddingReps')
        note = f'{backend} cached ranking'
        if rank_reps:
            note += f' · {rank_reps} runs'
        if embedding:
            note += '. Fresh single-node embedding'
            if embed_reps:
                note += f' · {embed_reps} runs'
        note += '. Includes worker round-trip.'
    if note:
        figure.text(.594, .051, note, color=MUTED, fontsize=8.2, va='center', wrap=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    pending = output.with_name(output.stem + '.pending.png')
    figure.savefig(pending, dpi=170)
    pending.replace(output)
    plt.close(figure)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--training-directory', required=True, type=Path)
    parser.add_argument('--timings', type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    loss = load_loss(args.training_directory)
    data, ranking, embedding = load_timings(args.timings)
    render(loss, data, ranking, embedding, args.output)
    print(f'Wrote {args.output} ({args.output.stat().st_size:,} bytes)')


if __name__ == '__main__':
    main()
