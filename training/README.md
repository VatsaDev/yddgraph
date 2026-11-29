# Search model training

The browser search model uses a 48-dimensional token embedding, a single four-head self-attention block, and a 32-dimensional normalized embedding for each output token. It adds learned hashed bigram and trigram vectors to the input sequence. Retrieval ranks document tokens using cosine similarity and averages the strongest document-token match for each query token. Training directly optimizes these scores with in-batch contrastive negatives.

See [v7 vision search](VISION.md) for the image data, quantized TinyCLIP towers, and category reranker.

## Full-corpus training with game data

`train_epochs.py` starts from the v5 browser weights and builds a deterministically shuffled schedule for each epoch. All 285,043 base pairs appear at least once in each epoch. The 8,864 fantasy and game-documentation pairs appear three times each with `--domain-repeat 3`, bringing the total to 302,771 positive draws per epoch. The three-epoch plan uses 908,313 positive draws over 28,386 optimizer steps at a batch size of up to 32. Filtered hard negatives add to those positive draws.

The script promotes 1,536 frequent terms from the game sources to dedicated vocabulary rows. Each new row starts as an exact copy of the term's previous hash-bucket vector. The lookup for existing words and the remaining hash buckets also preserves their initial vectors. Training can then learn separate vectors for the newly promoted terms.

| Run | Attention | Model LR | Embedding LR | Parameters |
| --- | --- | ---: | ---: | ---: |
| `long-low-lr` | Baseline | 0.00011 | 0.000032 | 932,960 |
| `long-high-lr` | Baseline | 0.00022 | 0.000060 | 932,960 |
| `long-relative` | Relative position bias | 0.00011 | 0.000032 | 933,092 |
| `long-relative-skip` | Relative position bias and value skip | 0.00011 | 0.000032 | 933,096 |

The optional relative position bias learns a per-head adjustment to attention logits at signed offsets clipped to 16 tokens. The value skip learns one per-head scale for adding each token's own value to the attention output. Both additions start at zero. All four runs use the same source pools and shuffle seed, a 6% warmup followed by cosine decay to 10% of the peak rate, AdamW weight decay of 0.005, and token alignment weight of 0.55. [Relative position representations](https://aclanthology.org/N18-2074/) · [Scalar relative bias in T5](https://www.jmlr.org/papers/v21/20-074.html)

### v6 checkpoint

All four runs completed three full epochs. The released `long-relative` checkpoint is from step 28,386 and uses 933,092 parameters. It was selected on development scores with a 70% weight on a separate local graph and 30% on the public development aggregate. The local graph was held out of training. The reserved evaluations below were run after selection.

| Public held-out evaluation | v5 | v6 |
| --- | ---: | ---: |
| Weighted public MRR | 0.6071 | 0.6308 |
| D&D SRD MRR | 0.5669 | 0.6116 |
| Luanti MRR | 0.5729 | 0.6123 |
| Godot MRR | 0.6586 | 0.6857 |
| Everyday notes nDCG@10 | 0.7820 | 0.8111 |
| SciFact nDCG@10 | 0.7740 | 0.7908 |

### Run training

Use Python 3.12, PyTorch 2.9.1 with CPU support, NumPy, PyArrow, and PyMuPDF 1.25.1. Run from the project root. This command extracts the v5 weights from Git and reproduces the low-rate baseline configuration.

```powershell
$run = Join-Path $env:TEMP 'yddgraph-full-epochs'
New-Item -ItemType Directory -Path $run -Force | Out-Null
$initial = Join-Path $run 'v5.js'
python -c "from pathlib import Path; import subprocess, sys; Path(sys.argv[1]).write_bytes(subprocess.check_output(['git', 'show', 'dcee610ec6b177e25c255adcfcaf372f3c4facfb:search-model.js']))" $initial
python -B -u training/train_epochs.py --incumbent $initial --run-directory $run --name long-low-lr --architecture baseline --epochs 3 --lr 0.00011 --embedding-lr 0.000032 --domain-repeat 3 --threads 3 --eval-limit 96 --report-every 300
```

Loss reports update `<name>.metrics.json` every 300 steps and at validation checkpoints. The default validation schedule writes an int8 browser artifact and training state halfway through and at the end of each epoch. The best eligible checkpoint is selected after at least one full epoch. Selection uses 70% weighted general development MRR and 30% mean game-source development MRR. Repeat the same training command with `--resume` to restore the last saved training state.

### Evaluate fixed checkpoints

Read `bestStep` from the development log after training and evaluate that artifact and the v5 starting point on the same fixed galleries. The `--test` mode evaluates a saved artifact with no optimizer steps.

```powershell
$report = Get-Content -Raw -LiteralPath (Join-Path $run 'long-low-lr.metrics.json') | ConvertFrom-Json
if (-not $report.bestStep) { throw 'Wait for a development checkpoint after the first full epoch.' }
$selected = Join-Path $run "long-low-lr-step-$($report.bestStep).js"
python -B training/train_epochs.py --evaluate-artifact $initial --test --eval-limit 96 --scores (Join-Path $run 'v5-test.json')
python -B training/train_epochs.py --evaluate-artifact $selected --test --eval-limit 96 --scores (Join-Path $run 'candidate-test.json')
```

### Refresh the benchmark figure

With Matplotlib installed, rerun the plot command as new checkpoints arrive. Repeat `--history-dir` for other directories of earlier `*.metrics.json` histories. If browser timing JSON files are available, add `--timings` once per snapshot in chronological order. The same output PNG updates with any newly available curves or measurements.

```powershell
$screening = Join-Path $env:TEMP 'yddgraph-screening'
$older = Join-Path $env:TEMP 'yddgraph-earlier-training'
python -B training/plot_search_benchmarks.py --history-dir $older --history-dir $screening --training-directory $run --output (Join-Path $run 'search-benchmarks.png')
```

### Public fantasy and game sources

| Source | Training pairs | Development pairs | Test pairs | Split unit |
| --- | ---: | ---: | ---: | --- |
| System Reference Document 5.2.1 | 1,519 | 52 | 38 | Bookmarked rules section or game item |
| Luanti Documentation | 1,782 | 47 | 69 | Documentation page |
| Godot Engine 4.5 Documentation | 5,563 | 222 | 276 | Tutorial page |

Queries use the publisher's headings and local descriptions. Every source item stays in one split, and the loaders check for matching normalized passages when assigning pairs. Dataset archives and extracted sections are cached under the system temporary directory. The loader pins the source versions and verifies their SHA-256 digests. Only public documents and original topic examples are used for fitting.

- This work includes material from the System Reference Document 5.2.1 (“SRD 5.2.1”) by Wizards of the Coast LLC, available at https://www.dndbeyond.com/srd. The rules document is available under Creative Commons Attribution 4.0 International. [Publisher download](https://www.dndbeyond.com/srd) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode)
- Luanti's player and creator guidance comes from the Minetest and Luanti authors and contributors. It covers voxel worlds, inventory, map generation, mobs, and modding. [Documentation](https://docs.luanti.org/) · [Pinned content license](https://github.com/luanti-org/docs.luanti.org/blob/db0305a529a93d0e1b5cbbc4626b44090257ffec/license) · [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)
- Godot's tutorials and getting-started pages are by Juan Linietsky, Ariel Manzur, and the Godot Engine community. They cover game systems such as scenes, input, physics, navigation, and UI. [Godot 4.5 documentation](https://docs.godotengine.org/en/4.5/) · [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)

## Expanded corpus and tuning

Use Python 3.12, PyTorch 2.9.1 with CPU support, NumPy, and PyArrow. A candidate path and a separate metrics file let trials run alongside the browser. Run from the project root.

```powershell
$candidate = Join-Path $env:TEMP 'yddgraph-candidate.js'
$metrics = Join-Path $env:TEMP 'yddgraph-candidate-dev.json'
python -B -u training/train_tuned.py --steps 500 --batch 24 --threads 4 --lr 0.00065 --embedding-lr 0.00018 --warmup 0.05 --weight-decay 0.006 --schedule cosine --hard-negatives 1 --alignment 0.4 --eval-every 100 --output $candidate --metrics $metrics
```

The trial reports a quantized development result for every checkpoint. It writes the eligible candidate with the highest weighted development MRR. Topics receive 35% of the selection score, SQuAD 20%, QASC 18%, WordNet 17%, and PAWS 10%. `--select-from` can require a minimum number of optimizer steps for checkpoint selection. `--initialization incumbent` fine-tunes the prior browser weights with the same vocabulary. Use `--incumbent` to specify the exact earlier artifact for repeat runs. The default starts from GloVe and builds a vocabulary from the expanded training inputs.

`--mix` gives positive sampling weights as comma-separated `source=weight` entries. `--epochs` converts a fraction or multiple of the available corpus size into a number of draws. Each source is shuffled independently and repeated according to its sampling weight. The metrics record unique positives used, total positive draws, per-source effective epochs, and the number of harder negatives used. `--hard-negatives` adds human-labeled PAWS negatives where available and mines same-source alternatives with lexical overlap. The in-batch objective masks duplicate known positives.

Evaluate a fixed candidate on the reserved benchmark after development selection.

```powershell
python -B training/train_tuned.py --evaluate-artifact $candidate --test --metrics (Join-Path $env:TEMP 'yddgraph-candidate-test.json')
```

### v5 checkpoint

Six 500-step trials screened learning rates, weight decay, token alignment, and source weights from GloVe initialization. Two longer trials then fine-tuned the previous model. The selected 1,600-step checkpoint reached a weighted development MRR of 0.5820, compared with 0.5778 for the previous release. It used 38,400 positive draws, including 31,186 distinct pairs, from the pool of 276,179 available pairs. The encoder still has 859,232 parameters and ships with int8 weight matrices.

```powershell
$previous = Join-Path $env:TEMP 'yddgraph-v4.js'
git show 474a01f3965a85a6f4823d542939e94bb374e26f:search-model.js | Set-Content -LiteralPath $previous -Encoding utf8NoBOM
python -B -u training/train_tuned.py --initialization incumbent --incumbent $previous --epochs 0.16 --batch 24 --threads 4 --seed 271828 --warmup 0.05 --schedule cosine --weight-decay 0.006 --lr 0.00022 --embedding-lr 0.00007 --alignment 0.75 --mix 'wordnet=.30,squad=.23,qasc=.14,paws=.13,topics=.20' --hard-negatives 1 --eval-every 200 --select-from 1200 --output $candidate --metrics $metrics
node training/evaluate_search.js $previous $candidate
```

| Reserved evaluation | Previous MRR | Tuned MRR |
| --- | ---: | ---: |
| Weighted score, 820 queries | 0.5774 | 0.5861 |
| Topic paraphrases, 52 queries | 0.3399 | 0.3656 |
| SQuAD | 0.8227 | 0.8407 |
| QASC | 0.8221 | 0.8244 |
| WordNet | 0.2837 | 0.2598 |
| PAWS-Wiki | 0.9766 | 0.9740 |

The independent everyday-notes suite improved from 11 to 13 correct first results out of 20. SciFact first results improved from 30 to 32 out of 48, while recall@10 fell from 0.9167 to 0.8958. No vault content was used for training or these evaluations. [SciFact dataset and license](https://github.com/allenai/scifact)

The Matplotlib comparison takes a training directory with named `*.metrics.json` files and an optional browser timing JSON. Rerun this command as new results arrive to replace the PNG.

```powershell
python -B training/plot_search_benchmarks.py --training-directory $trialDirectory --timings $browserResults --output $figure
```

### Corpus and splits

- **Open English WordNet 2025** contributes 141,006 unique pairs built from terms, synonyms, and glosses. The expanded experiments share the earlier model's synset holdout exclusion, discard the 192 previously inspected synsets, and partition the remaining synsets into development and test. Open English WordNet Community and Princeton WordNet contributors. [Release downloads](https://en-word.net/downloads) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- **SQuAD 1.1** contributes 87,597 question and context pairs from the official training split. The browser-length context includes the annotated answer and surrounding text. The official development articles are partitioned by article for development and test. Pranav Rajpurkar and coauthors. [SQuAD](https://rajpurkar.github.io/SQuAD-explorer/) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)
- **PAWS-Wiki Labeled Final** contributes 38,818 directed positive paraphrase pairs from the official train split. Annotated non-paraphrases that share an anchor provide harder negatives. Development and test use the publisher's corresponding splits. Google LLC. [Google PAWS data](https://github.com/google-research-datasets/paws) · [Dataset terms](https://huggingface.co/datasets/google-research-datasets/paws#licensing-information)
- **QASC** contributes 8,134 question and evidence pairs from the official train split. The official annotated validation data is partitioned by normalized primary support fact for development and test. Tushar Khot, Peter Clark, Michal Guerquin, Peter Alexander Jansen, and Ashish Sabharwal. [QASC](https://github.com/allenai/qasc) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- **Original yddgraph topics** contribute 624 generated training pairs from the 52 original topic groups. `topics_dev.tsv` supplies 48 separately written development pairs. The original release's 52 held-out paraphrases remain a fixed comparison in `--test`. Public dataset downloads and their SHA-256 values are recorded in the output metadata.

## Reproduce the previous weights

Use Python 3.12, PyTorch 2.9.1 with CPU support, and NumPy. Run this command from the project root.

```sh
python training/train_search.py --steps 1100 --batch 24 --threads 4 --seed 271828
```

The script caches public training data in the system temporary directory. It writes `search-model.js` with the 859,232-parameter encoder, int8 matrices, a vocabulary, training details, and evaluation metrics. All training inputs come from the sources below.

## Training data and evaluation

- Open English WordNet 2025 provides English terms, synonyms, and definitions for 75,000 retrieval pairs. The Open English WordNet Community and Princeton WordNet contributors made this resource available under CC BY 4.0. The output identifies the dataset and the checksum of the downloaded release. [Release downloads](https://en-word.net/downloads) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- The token table starts from Stanford GloVe's 50-dimensional Wikipedia 2014 and Gigaword 5 vectors. The script extracts the needed vocabulary rows from the Gensim data distribution, verifies the archive checksum, and projects the vectors to the model width. The contrastive objective includes a token-alignment term to preserve useful lexical semantics during training. [Stanford GloVe](https://nlp.stanford.edu/projects/glove/) · [Gensim data catalog](https://github.com/piskvorky/gensim-data/blob/master/list.json) · [PDDL](https://opendatacommons.org/licenses/pddl/1-0/)
- `topics.tsv` provides 52 original topic groups covering worldbuilding, game design, and general notes. Each group reserves a query paraphrase and a note for evaluation. These complete texts stay out of training. The topic names and general concepts are shared across the training and evaluation variants.
- The separate WordNet evaluation reserves synsets from training. Each evaluation retrieves one labeled match among held-out documents. The model artifact reports the shipped quantized weights alongside BM25, random initialization, and GloVe initialization. These measurements cover the two evaluation domains described here.

| Held-out evaluation | Queries and candidates | BM25 MRR | GloVe initialization MRR | Trained int8 MRR | Trained int8 recall@1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| WordNet synsets | 192 | 0.2683 | 0.3270 | 0.3427 | 29.69% |
| Topic paraphrases | 52 | 0.1977 | 0.2752 | 0.3399 | 25.00% |

Late-interaction scoring follows ColBERT. Learned lookup for adjacent hashed n-grams draws on the conditional memory approach in Engram. [ColBERT](https://arxiv.org/abs/2004.12832) · [Engram](https://github.com/deepseek-ai/Engram)
