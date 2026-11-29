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
    'warm-domain': ('v5 · warm domain', '#d13c27', 'X'),
}
LONG_RUN_LABELS = {
    'long-high-lr': 'Long · high LR',
    'long-low-lr': 'Long · low LR',
    'long-relative': 'Long · relative bias',
    'long-relative-skip': 'Long · bias + value skip',
}
EXTRA_STYLES = (
    ('#087d99', '*'), ('#704747', 'p'), ('#546ab8', '<'), ('#04692b', '>'),
    ('#a53090', 's'), ('#9c4c00', 'd'), ('#355b16', 'P'), ('#154c71', 'v'),
)

# The prior v4 trainer emitted these measured 50-step means to its console.
HISTORIC_V4 = [(250, 1.9275), (500, 1.9227), (750, 1.8163), (1000, 1.7815), (1100, 1.8300)]
FINALISTS = {'warm-balanced', 'warm-domain'}
INK = '#17233a'
MUTED = '#505d72'
GRID = '#dfe5ed'
BACKGROUND = '#f9fafc'


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def version_id(value):
    return 'warm-domain' if value == 'v5' else value


def load_loss(directories):
    curves = {'v4': HISTORIC_V4}
    for directory in directories:
        for path in sorted(directory.glob('*.metrics.json')):
            key = version_id(path.name.removesuffix('.metrics.json'))
            rows = load_json(path).get('checkpoints', [])
            if not rows:
                continue
            points = [(int(row['step']), float(row['loss'])) for row in rows]
            if any(step <= 0 or not math.isfinite(loss) for step, loss in points):
                raise ValueError(f'Invalid training checkpoint in {path}')
            if any(a[0] >= b[0] for a, b in zip(points, points[1:])):
                raise ValueError(f'Checkpoint steps are not strictly ordered in {path}')
            curves[key] = points
    return curves


def timing_value(row):
    value = float(row['medianMs'])
    if not math.isfinite(value) or value < 0:
        raise ValueError(f'Invalid timing value {value}')
    return value


def load_timings(paths):
    data, records = {}, {}
    for path in paths:
        if not path.is_file():
            continue
        current = load_json(path)
        data.update({key: value for key, value in current.items() if key != 'models' and value})
        seen = set()
        for model in current.get('models', []):
            key = version_id(model.get('id') or model['name'])
            if key in seen:
                raise ValueError(f'Duplicate timings for {key} in {path}')
            seen.add(key)
            entry = records.setdefault(key, {'id': key, 'ranking': {}})
            if model.get('name'):
                entry['name'] = model['name']
            rank = model.get('ranking', [])
            for row in rank:
                count = int(row['nodes'])
                if count <= 0:
                    raise ValueError(f'Invalid node count for {key}')
                timing_value(row)
                entry['ranking'][count] = {**row, 'backend': row.get('backend') or model.get('backend')}
            embedding = model.get('singleEmbedding')
            if embedding:
                if int(embedding['nodes']) != 1:
                    raise ValueError(f'Invalid single-embedding node count for {key}')
                timing_value(embedding)
                entry['singleEmbedding'] = embedding
    data['models'] = [
        {**model, 'ranking': [rows[count] for count in sorted(rows)]}
        for model in records.values()
        if (rows := model['ranking']) or model.get('singleEmbedding')
    ]
    ranked = {
        model['id']: [(int(row['nodes']), timing_value(row)) for row in model['ranking']]
        for model in data['models'] if model['ranking']
    }
    embedded = {
        model['id']: timing_value(embedding) for model in data['models']
        if (embedding := model.get('singleEmbedding'))
    }
    return data, ranked, embedded


def plot_versions(loss, timing, ranking, embedding):
    keys = dict.fromkeys((*loss, *ranking, *embedding))
    versions = {key: style for key, style in VERSIONS.items() if key in keys}
    names = {model['id']: model.get('name') for model in timing.get('models', [])}
    for index, key in enumerate(key for key in keys if key not in VERSIONS):
        name = LONG_RUN_LABELS.get(key) or names.get(key)
        if not name or name == key:
            name = key.replace('-', ' ').replace('_', ' ')
        color, marker = EXTRA_STYLES[index % len(EXTRA_STYLES)]
        versions[key] = (name, color, marker)
    return versions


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


def curve(axis, values, key, versions, compact=False):
    _, color, marker = versions[key]
    x, y = zip(*values)
    width = 2.4 if key in FINALISTS else 1.65
    axis.plot(x, y, color=color, linewidth=width, marker=marker,
              markersize=(3.1 if compact else 4.4) if key not in FINALISTS else (4.3 if compact else 5.6),
              markevery=max(1, len(x) // 13),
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
    versions = plot_versions(loss, timing, ranking, embedding)
    plt.rcParams.update({
        'font.family': ['DejaVu Sans'],
        'text.color': INK,
        'axes.labelsize': 10,
        'axes.facecolor': BACKGROUND,
        'figure.facecolor': BACKGROUND,
        'savefig.facecolor': BACKGROUND,
        'figure.dpi': 170,
    })
    figure = plt.figure(figsize=(15.2, 9.2 + .29 * max(0, len(versions) - 9)))
    loss_ax = figure.add_axes([.070, .124, .413, .615])
    rank_ax = figure.add_axes([.594, .567, .365, .260])
    embed_ax = figure.add_axes([.655, .124, .303, .346])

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
              for key, (label, color, marker) in versions.items()]
    figure.legend(handles=legend, ncol=3, frameon=False, loc='upper left', bbox_to_anchor=(.068, .838),
                  columnspacing=1.25, fontsize=9, labelcolor=INK, handlelength=2.1, borderpad=.1, labelspacing=.65)
    for key in versions:
        if key in loss:
            curve(loss_ax, loss[key], key, versions)
        if key in ranking:
            curve(rank_ax, ranking[key], key, versions, compact=True)

    style_axes(loss_ax)
    all_steps = [step for points in loss.values() for step, _ in points]
    last_step = max(all_steps)
    earlier_last = max(step for key, points in loss.items() if key in VERSIONS for step, _ in points)
    if last_step >= earlier_last * 4:
        loss_ax.set_xscale('log')
        low, high = min(all_steps) / 1.24, last_step * 1.12
        ticks = [factor * 10 ** exponent for exponent in range(9) for factor in (1, 3)]
        loss_ax.set_xticks([number for number in ticks if low <= number <= high])
        loss_ax.set_xlim(low, high)
        loss_ax.set_xlabel('Optimizer step (log scale)', labelpad=10)
        loss_ax.tick_params(axis='x', which='minor', length=0)
    else:
        loss_ax.set_xlim(0, last_step * 1.035)
        loss_ax.xaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
        loss_ax.set_xlabel('Optimizer step', labelpad=10)
    loss_ax.set_ylabel('Reported loss', labelpad=10)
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

    labels = [style[0] for style in versions.values()]
    colors = [style[1] for style in versions.values()]
    bars = embed_ax.barh(range(len(labels)), [embedding.get(key, 0) for key in versions],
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
    for key, bar in zip(versions, bars):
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
    parser.add_argument('--history-dir', action='append', default=[], type=Path,
                        help='Earlier directory of training checkpoints. Repeat for multiple runs.')
    parser.add_argument('--timings', action='append', default=[], type=Path,
                        help='Browser timings in chronological order. Repeat to keep history.')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    loss = load_loss([*args.history_dir, args.training_directory])
    data, ranking, embedding = load_timings(args.timings)
    render(loss, data, ranking, embedding, args.output)
    print(f'Wrote {args.output} ({args.output.stat().st_size:,} bytes)')


if __name__ == '__main__':
    main()
